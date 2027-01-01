import { localEvidence, mimeFor, raster } from "./evidence-store.ts";
import { imageInfo, reportImage } from "./item-images.ts";
import { createHash } from "node:crypto";
import { tasksFor, type TasksAttachment, type TasksComment } from "./tasks-client.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { Effect } from "effect";
import { attempt, call, readOnce } from "./effects.ts";
import { refuseWith } from "./output.ts";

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
    fetch: `bb linear issue attachment get ${a.id} --out <path>`,
  };
}

function verifiedBody(body: string, hash: string | null | undefined) {
  if (!hash || createHash("sha256").update(body).digest("hex") === hash) return body;
  throw new Error("Report body changed since submission");
}

type ReportDeps = Pick<CommandDeps, "tasks" | "store" | "bb">;
type ReportRow = NonNullable<ReturnType<ReportDeps["store"]["reportByToken"]>>;

type Posted = Pick<ReportRow, "commentId" | "threadId" | "bodyHash">;

/** The report's own comment and its text, unchanged since the crew posted it. */
function postedText(comments: readonly TasksComment[], row: Posted) {
  const comment = comments.find((c) => c.id === row.commentId);
  if (!comment || comment.threadId !== row.threadId || comment.kind !== "agent")
    throw new Error("Report comment missing or ownership changed");
  return { comment, body: verifiedBody(comment.body, row.bodyHash) };
}

/** Read the texts of a task's reports. Its comments are read once, attached files not at all. */
export function reportTexts(deps: ReportDeps, captainId: string, taskId: string) {
  const comments = readOnce(
    call(() => tasksFor(deps.tasks, captainId).listComments(taskId, undefined, [])),
  );
  return (row: Posted) =>
    Effect.flatMap(comments, (read) => attempt(() => postedText(read, row).body));
}

async function verifyReport(deps: ReportDeps, captainId: string, row: ReportRow) {
  const tasks = tasksFor(deps.tasks, captainId);
  const files = await tasks.allAttachments(row.taskId);
  const comments = await tasks.listComments(row.taskId, undefined, files);
  const { comment, body } = postedText(comments, row);
  const ids = declarations(body);
  if (row.declared != null && row.declared !== JSON.stringify(ids))
    throw new Error("Report attachments changed");
  const taskFiles = ids.length === 0 ? [] : files.filter((a) => a.commentId === null);
  return { body, ids, commentId: comment.id, files: [...taskFiles, ...comment.attachments] };
}

function resolveAttachment(row: ReportRow, files: TasksAttachment[], id: string) {
  const matches = files.filter(
    (a) => a.id === id && (a.commentId == null || a.commentId === row.commentId),
  );
  if (!/^[a-zA-Z0-9_-]+$/u.test(id) || matches.length !== 1)
    throw new Error("Missing, expired or foreign attachment: " + id);
  return describe(matches[0]!);
}

export async function readReport(deps: ReportDeps, captainId: string, token: string) {
  const row = deps.store.reportByToken(captainId, token);
  if (!row)
    refuseWith(
      "Missing or unknown report token",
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
    const file = orFailed(() => resolveAttachment(row, files, id), failed);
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

function orFailed<T>(run: () => T, failed: (error: unknown) => never) {
  try {
    return run();
  } catch (error) {
    return failed(error);
  }
}
