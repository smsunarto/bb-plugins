import { z } from "zod";
import { createHash } from "node:crypto";
import { PREVIEW_LIMIT } from "../contract/preview.ts";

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
const types: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  mp4: "video/mp4",
  mov: "video/quicktime",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
};
function describe(a: TasksAttachment) {
  const mime =
    a.mime ?? types[a.fileName.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";
  return {
    id: a.id,
    fileName: a.fileName,
    mime,
    sizeBytes: a.sizeBytes ?? null,
    isImage: a.isImage ?? mime.startsWith("image/"),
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

type ReportDeps = Pick<CommandDeps, "tasks" | "store">;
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
  const attachments = selected.map((id) => {
    try {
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

const raster = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
export async function previewFile(
  deps: Pick<CommandDeps, "tasks" | "store" | "bb">,
  input: { captainId: string; token: string; id: string },
  evidenceError = deps.store.evidenceError,
) {
  const { captainId, token, id } = input;
  const report = await loadReport(deps, captainId, token, evidenceError, id);
  const file = report.attachments[0]!;
  if (!file.isImage || !raster.has(file.mime))
    throw new Error("Preview supports PNG, JPEG, GIF and WebP");
  if (file.sizeBytes !== null && file.sizeBytes > PREVIEW_LIMIT)
    throw new Error("Preview exceeds 2 MiB");
  if (!deps.store.native) {
    // Local Tasks serves bytes only over its same-origin HTTP route.
    if (file.sizeBytes === null) throw new Error("Missing attachment size");
    return { mime: file.mime, size: file.sizeBytes, base64: null };
  }
  const row = deps.store.reportByToken(captainId, token)!;
  try {
    const image = await nativeImage(deps, report, id, captainId, file.mime);
    evidenceError(row.id, null, "download:" + id);
    return image;
  } catch {
    evidenceError(
      row.id,
      "Could not verify image. Retry the attachment preview.",
      "download:" + id,
    );
    throw new Error("Missing, expired or invalid image");
  }
}
async function nativeImage(
  deps: Pick<CommandDeps, "tasks" | "bb">,
  report: Awaited<ReturnType<typeof readReport>>,
  id: string,
  captainId: string,
  mime: string,
) {
  const signal = AbortSignal.timeout(15000);
  const task = await tasksFor(deps.tasks, captainId).getTask(report.taskId);
  if (!task?.organizationId || !task.teamId) throw new Error("Missing task scope");
  const { organizationId, teamId } = task;
  const data = async (method: string, args: Record<string, string>) => {
    const result = await deps.bb.sdk.plugins.callRpc({
      pluginId: "linear-agent",
      method,
      input: { organizationId, ...args },
      signal,
      outputSchema: z.object({ ok: z.literal(true), value: z.unknown() }),
    });
    return result.value;
  };
  const a = z
    .object({
      id: z.literal(id),
      issue: z.object({ id: z.literal(report.taskId), team: z.object({ id: z.literal(teamId) }) }),
      url: z.url(),
      metadata: z.object({
        size: z.number().int().positive().max(PREVIEW_LIMIT),
        sha256: z.string(),
        bbCommentId: z.literal(report.commentId).optional(),
        bbKind: z.string().optional(),
      }),
    })
    .parse(await data("dataAttachment", { id }));
  if (a.metadata.bbKind === "thread" || new URL(a.url).origin !== "https://uploads.linear.app")
    throw new Error("Invalid attachment");
  const base64 = z
    .string()
    .max(4 * Math.ceil(PREVIEW_LIMIT / 3))
    .parse(await data("dataDownload", { teamId, assetUrl: a.url }));
  const bytes = Buffer.from(base64, "base64");
  if (
    bytes.length !== a.metadata.size ||
    createHash("sha256").update(bytes).digest("hex") !== a.metadata.sha256
  )
    throw new Error("Attachment verification failed");
  const signatures: Record<string, string> = {
    "image/png": "89504e470d0a1a0a",
    "image/gif": "47494638",
    "image/jpeg": "ffd8ff",
    "image/webp": "52494646",
  };
  if (
    !bytes.subarray(0, 8).toString("hex").startsWith(signatures[mime]!) ||
    (mime === "image/webp" && bytes.toString("ascii", 8, 12) !== "WEBP")
  )
    throw new Error("Image type mismatch");
  return { mime, size: bytes.length, base64 };
}
