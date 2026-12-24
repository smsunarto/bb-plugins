import { localEvidence, mimeFor, raster } from "./evidence-store.ts";
import { imageInfo, reportImage } from "./item-images.ts";
import { z } from "zod";
import { createHash } from "node:crypto";
import { tasksFor, type TasksAttachment } from "./tasks-client.ts";
import type { CommandDeps } from "./commands/deps.ts";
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

export async function readReport(deps: ReportDeps, captainId: string, token: string) {
  const row = deps.store.reportByToken(captainId, token);
  if (!row)
    refuseWith(
      "Missing or unknown report token. A legacy wake without a token is ambiguous.",
      "check reports[] by thread and comment ID with bb captain task show <key> --json",
    );
  const failed = (error: unknown): never => {
    const reason = error instanceof Error ? error.message : "Report evidence unavailable";
    deps.store.evidenceError(row.id, reason);
    refuseWith(reason, "restore the attachment and retry bb captain report show " + token);
  };
  const { body, ids, files, commentId } = await verifyReport(deps, captainId, row).catch(failed);
  const attachments = [];
  for (const id of ids) {
    const local = await localEvidence(deps.bb, token, id);
    const file =
      local && !deps.store.native
        ? {
            ...describe({
              id,
              fileName: local.fileName,
              mime: local.mime,
              sizeBytes: local.size,
              isImage: local.isImage,
            }),
            fetch: evidenceUrl(captainId, token, id),
          }
        : attempt(() => resolveAttachment(row, files, id), failed);
    // Only a file Captain still holds can go into an item's text.
    const markdown =
      local && imageInfo(local.bytes) ? { markdown: reportImage(token, id, local.fileName) } : {};
    attachments.push({ ...file, ...markdown });
  }
  deps.store.evidenceError(row.id, null);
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

function attempt<T>(run: () => T, failed: (error: unknown) => never) {
  try {
    return run();
  } catch (error) {
    return failed(error);
  }
}

const evidenceUrl = (captainId: string, token: string, id: string) =>
  "/api/v1/plugins/captain/http/evidence?" + new URLSearchParams({ captainId, token, id });
