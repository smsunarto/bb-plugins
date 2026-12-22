import {
  captainFile,
  authorized,
  evidenceRecord,
  localEvidence,
  mimeFor,
  raster,
  readEvidence,
} from "./evidence-store.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import { PREVIEW_LIMIT } from "../contract/preview.ts";
import type { Evidence, EvidenceRef } from "../contract/queue.ts";

import { tasksFor, type TasksAttachment } from "./tasks-client.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { parseColumn } from "./store/references.ts";
import { refuseWith } from "./output.ts";

// Local Tasks adds dimensions only at unsized inline attachment destinations.
// Record their end offsets, never the body. This preserves already-sized URLs
// in mixed Markdown and leaves all other edits visible to the hash check.
const inlineImage =
  /!\[[^\]\n]*\]\(\s*<?\/api\/v1\/plugins\/scott-tasks\/http\/attachments\/download\?attachmentId=[0-9A-Za-z]+/gu;
export function imageOffsets(body: string) {
  return [...body.matchAll(inlineImage)].flatMap((m) => {
    const end = m.index + m[0].length;
    return /[\s)>]/u.test(body[end] ?? "") ? [end] : [];
  });
}
export function originalMarkdown(display: string, offsets?: number[]) {
  const positions = offsets && new Set(offsets);
  let removed = 0;
  return display.replace(
    new RegExp("(" + inlineImage.source + String.raw`)(&w=\d+&h=\d+)(?=[\s)>])`, "gu"),
    (whole: string, url: string, size: string, index: number) => {
      if (positions && !positions.has(index + url.length - removed)) return whole;
      removed += size.length;
      return url;
    },
  );
}

export function declarations(body: string) {
  return [...body.matchAll(/^[ \t]*Attachments:[ \t]*([^\s]*)/gmu)].map((m) => m[1] ?? "");
}
function describe(a: TasksAttachment) {
  const mime = a.mime ?? mimeFor(a.fileName);
  return {
    id: a.id,
    fileName: a.fileName,
    mime,
    sizeBytes: a.sizeBytes ?? null,
    isImage: a.isImage ?? raster(mime),
    fetch: `bb tasks attachment get ${a.id} --out <path>`,
  };
}

function verifiedBody(
  display: string,
  hash: string | null | undefined,
  native: boolean,
  offsets: string | null,
) {
  const matches = (body: string) => createHash("sha256").update(body).digest("hex") === hash;
  if (!hash || matches(display)) return display;
  if (!native) {
    const body = originalMarkdown(
      display,
      offsets ? z.array(z.number()).parse(JSON.parse(offsets)) : undefined,
    );
    if (matches(body)) return body;
  }
  throw new Error("Report body changed since submission");
}

type ReportDeps = Pick<CommandDeps, "tasks" | "store" | "bb">;
type ReportRow = NonNullable<ReturnType<ReportDeps["store"]["reportByToken"]>>;

async function verifyReport(deps: ReportDeps, captainId: string, row: ReportRow) {
  const tasks = tasksFor(deps.tasks, captainId);
  const files = await tasks.allAttachments?.(row.taskId);
  const comments = await tasks.listComments(row.taskId, undefined, files);
  const comment = comments.find((c) => c.id === row.commentId);
  if (!comment || comment.threadId !== row.threadId || comment.kind !== "agent")
    throw new Error("Report comment missing or ownership changed");
  const body = verifiedBody(comment.body, row.bodyHash, deps.store.native, row.imageOffsets);
  const ids = declarations(body);
  if (row.declared != null && row.declared !== JSON.stringify(ids))
    throw new Error("Report attachments changed");
  const taskFiles =
    ids.length === 0
      ? []
      : (files?.filter((a) => a.commentId === null) ?? (await tasks.listAttachments(row.taskId)));
  return { body, ids, commentId: comment.id, files: [...taskFiles, ...comment.attachments] };
}

function resolveAttachment(row: ReportRow, files: TasksAttachment[], id: string) {
  const matches = files.filter((a) => {
    if (a.id !== id) return false;
    if (a.owner?.kind === "task") return a.owner.taskId === row.taskId;
    if (a.owner?.kind === "comment") return a.owner.commentId === row.commentId;
    return a.commentId == null || a.commentId === row.commentId;
  });
  if (!/^[a-zA-Z0-9_-]+$/u.test(id) || matches.length !== 1)
    throw new Error("Missing, expired or foreign attachment: " + id);
  return describe(matches[0]!);
}

export function readReport(deps: ReportDeps, captainId: string, token: string) {
  return loadReport(deps, captainId, token, deps.store.evidenceError);
}

async function loadReport(
  deps: ReportDeps,
  captainId: string,
  token: string,
  evidenceError: ReportDeps["store"]["evidenceError"],
  requestedId?: string,
) {
  const row = deps.store.reportByToken(captainId, token);
  if (!row)
    refuseWith(
      "Missing or unknown report token. A legacy wake without a token is ambiguous.",
      "check reports[] by thread and comment ID with bb captain task show <key> --json",
    );

  // A preview owns only its metadata check, including transient reads of the report.
  const check = requestedId === undefined ? "metadata" : "metadata:" + requestedId;
  const failed = (error: unknown): never => {
    const reason = error instanceof Error ? error.message : "Report evidence unavailable";
    // Never persist a caller-supplied key unless the submission declared it.
    if (
      requestedId === undefined ||
      (row.declared && parseColumn(row.declared, z.array(z.string()))?.includes(requestedId))
    )
      evidenceError(row.id, reason, check);
    refuseWith(reason, "restore the attachment and retry bb captain report show " + token);
  };
  const { body, ids, files, commentId } = await verifyReport(deps, captainId, row).catch(failed);
  if (requestedId !== undefined && !ids.includes(requestedId))
    throw new Error("Attachment not in this report");
  const selected = requestedId === undefined ? ids : [requestedId];
  const mirrored = new Map<string, ReturnType<typeof describe>>();
  if (!deps.store.native && requestedId === undefined) {
    for (const id of selected) {
      const local = await localEvidence(deps.bb, token, id);
      if (local) {
        const file = describe({
          id,
          fileName: local.fileName,
          mime: local.mime,
          sizeBytes: local.size,
          isImage: local.isImage,
        });
        file.fetch = evidenceUrl(captainId, token, id);
        mirrored.set(id, file);
      }
    }
  }
  const attachments = selected.map((id) => {
    try {
      const local = mirrored.get(id);
      if (local) return local;
      return resolveAttachment(row, files, id);
    } catch (error) {
      return failed(error);
    }
  });
  if (row.evidenceError) evidenceError(row.id, null, check);
  return {
    token,
    taskId: row.taskId,
    taskKey: row.taskKey,
    threadId: row.threadId,
    commentId,
    body,
    attachments,
  };
}

function evidenceUrl(captainId: string, token: string, id: string) {
  return "/api/v1/plugins/captain/http/evidence?" + new URLSearchParams({ captainId, token, id });
}
async function unavailableFile(deps: ReportDeps, captainId: string, row: ReportRow, id: string) {
  const body = deps.store.native
    ? row.commentId
      ? deps.store.reportPayload(row.commentId)
      : null
    : await verifyReport(deps, captainId, row).then(
        (r) => r.body,
        () => null,
      );
  const fileName =
    body?.match(new RegExp("^[ \t]*Attachments:[ \t]*" + id + "[ \t]+([^\r\n]+)", "mu"))?.[1] ?? id;
  return {
    kind: "file",
    fileName,
    mime: mimeFor(fileName),
    size: null,
    url: null,
    reason: "unavailable",
  } as const;
}
/**
 * A note's or an ask's files. It describes those that show as chips, so the banner can lay
 * out before it reads any. It drops the files of a report whose declared list does not
 * parse: none of them could load.
 */
export async function evidenceFiles(
  deps: ReportDeps,
  captainId: string,
  refs: EvidenceRef[] | undefined,
): Promise<Evidence> {
  if (!refs) return {};
  const files = refs.flatMap(({ token, id }) => {
    const row = authorized(deps.store, captainId, token, id);
    return row ? [{ row, token, id }] : [];
  });
  const chips = files.map(async ({ row, token, id }) => {
    const file =
      (await evidenceRecord(deps.bb, token, id)) ??
      // Only a native report keeps its files' names here once they are gone.
      (deps.store.native ? await unavailableFile(deps, captainId, row, id) : null);
    if (!file || ("previewable" in file && file.previewable)) return null;
    const { fileName, mime, size } = file;
    return { fileName, mime, size };
  });
  return {
    evidence: files.map(({ token, id }) => ({ token, id })),
    evidenceChips: await Promise.all(chips),
  };
}
/** A damaged image is still an image to the banner, so it keeps its saved failure and a Retry. */
function shownFile(stored: Awaited<ReturnType<typeof readEvidence>>, owned: boolean) {
  return stored?.state === "intact" || (owned && stored?.previewable) ? stored : undefined;
}
export async function previewFile(
  deps: ReportDeps,
  input: { captainId: string; token: string; id: string },
  evidenceError = deps.store.evidenceError,
) {
  const { captainId, token, id } = input;
  const row = authorized(deps.store, captainId, token, id);
  if (!row) throw new Error("Attachment not in this report");
  const owned = captainFile(deps.store.native, id);
  const stored = await readEvidence(deps.bb, token, id);
  const local = shownFile(stored, owned);
  const clear = (key: string) => {
    if (row.evidenceError) evidenceError(row.id, null, key + ":" + id);
  };
  if (local || owned) {
    clear("metadata");
    clear("download");
  }
  if (!local && owned) {
    clear("preview");
    return unavailableFile(deps, captainId, row, id);
  }
  const file =
    local ?? (await loadReport(deps, captainId, token, evidenceError, id)).attachments[0]!;
  const { fileName, mime, isImage } = file;
  const size = "size" in file ? file.size : file.sizeBytes;
  const url = local
    ? evidenceUrl(captainId, token, id)
    : "/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=" +
      encodeURIComponent(id);
  if (isImage && raster(mime) && size && size <= PREVIEW_LIMIT)
    return { kind: "image", fileName, mime, size, url, base64: null } as const;
  clear("preview");
  return {
    kind: "file",
    fileName,
    mime,
    size,
    url,
    reason: !isImage || !raster(mime) ? "not-image" : size === null ? "unavailable" : "too-large",
  } as const;
}
