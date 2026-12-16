import { Refusal } from "../output.ts";
import { isDeepStrictEqual } from "node:util";
import type { CommandDeps } from "./deps.ts";

type Row = Awaited<
  ReturnType<CommandDeps["bb"]["sdk"]["threads"]["queuedMessages"]["list"]>
>[number];

export async function requireIdle(
  { bb }: CommandDeps,
  threadId: string,
  role: "source" | "successor" = "source",
  quiet = false,
) {
  const thread = await bb.sdk.threads.get({ threadId });
  const queued = quiet
    ? (await bb.sdk.threads.queuedMessages.list({ threadId })).length
    : undefined;
  const blockers = idleBlockers(thread, role, queued);
  if (blockers.length) throw new Refusal(blockers);
  return thread;
}

export function idleBlockers(
  thread: Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>,
  role: "source" | "successor",
  queued?: number,
) {
  const conditions = [];
  if (thread.archivedAt !== null) conditions.push(`archivedAt=${thread.archivedAt}`);
  if (thread.status !== "idle" && !(role === "successor" && thread.status === "pending"))
    conditions.push(`status=${thread.status}`);
  if (thread.activeBackgroundAgentCount > 0)
    conditions.push(`activeBackgroundAgentCount=${thread.activeBackgroundAgentCount}`);
  if (queued !== undefined && (queued || thread.queuedMessageCount))
    conditions.push(`queuedMessageCount=${thread.queuedMessageCount} (listed=${queued})`);
  return conditions.map((condition) => ({
    reason: `${role} ${thread.id} ${condition}`,
    fix: `Wait for an unarchived, idle Captain${queued === undefined ? "" : " with no queued messages"}. Inspect with bb thread show ${thread.id} --json`,
  }));
}

function sameMessage(a: Row, b: Row) {
  return (
    isDeepStrictEqual(a.content, b.content) &&
    (a.senderThreadId ?? null) === (b.senderThreadId ?? null) &&
    (a.sendAt ?? null) === (b.sendAt ?? null)
  );
}

// Both threads are held. One in-flight copy is enough because transfers are
// serialized under the source lock. Remember existing matches before sending
// so a lost response never causes us to consume an earlier identical message.
async function copyMessage(
  { bb, store }: CommandDeps,
  source: string,
  from: string,
  to: string,
  row: Row,
) {
  const threads = bb.sdk.threads;
  const matches = (await threads.queuedMessages.list({ threadId: to })).filter((other) =>
    sameMessage(row, other),
  );
  let entry = store.forwarding(source);
  if (!entry) {
    entry = { from, id: row.id, before: matches.map((r) => r.id) };
    store.recordForward(source, entry);
  }
  const added = matches.filter((r) => !entry.before.includes(r.id));
  if (entry.copy) {
    if (!added.some((r) => r.id === entry.copy)) throw new Error("Forwarded message changed");
    return;
  }
  if (added.length > 1) throw new Error("Ambiguous forwarded messages");
  let copy = added[0];
  if (!copy) {
    const sent = await threads.send({
      threadId: to,
      mode: "queue-if-active",
      input: row.content,
      ...(row.senderThreadId ? { senderThreadId: row.senderThreadId } : {}),
      ...(row.sendAt != null ? { sendAt: row.sendAt } : {}),
    });
    if (sent.delivery !== "queued")
      throw new Error("Expected held message on the receiving Captain");
    copy = sent.queuedMessage;
  }
  store.recordForward(source, { ...entry, copy: copy.id });
}

export function unmovableQueueBlockers(threadId: string, rows: readonly Row[]) {
  return rows
    .filter((row) => row.state === "claimed" || row.payload?.kind === "retry")
    .map((row) => ({
      reason: `Thread ${threadId} queued message ${row.id} state=${row.state}${row.payload?.kind === "retry" ? " payload.kind=retry" : ""}`,
      fix: "Wait for claimed messages and retries to finish",
    }));
}

export async function drainQueue(
  deps: CommandDeps,
  source: string,
  from: string,
  to: string,
  { heldId, archived = false }: { heldId?: string | undefined; archived?: boolean } = {},
) {
  const { bb, store } = deps;
  const queue = bb.sdk.threads.queuedMessages;
  if (!archived) await requireIdle(deps, from, from === source ? "source" : "successor");
  const rows = [...(await queue.list({ threadId: from }))];
  const blockers = unmovableQueueBlockers(from, rows);
  if (blockers.length) throw new Refusal(blockers);
  await resumeForward(deps, source, from, to, rows);
  for (const row of rows) {
    if (row.id !== heldId && !row.systemNotice?.kind.startsWith("ownership-"))
      await copyMessage(deps, source, from, to, row);
    await queue.delete({ threadId: from, queuedMessageId: row.id });
    store.recordForward(source, null);
  }
}

async function resumeForward(
  { bb, store }: CommandDeps,
  source: string,
  from: string,
  to: string,
  rows: Row[],
) {
  const entry = store.forwarding(source);
  if (!entry) return;
  if (entry.from === from) {
    const index = rows.findIndex((row) => row.id === entry.id);
    if (index >= 0) {
      rows.unshift(...rows.splice(index, 1));
      return;
    }
  } else {
    // Abort reversed direction. Keep the original if deletion failed, otherwise
    // forward the surviving copy back like any other successor message.
    const queue = bb.sdk.threads.queuedMessages;
    const original = (await queue.list({ threadId: to })).find((row) => row.id === entry.id);
    if (original) {
      const added = rows.filter(
        (row) => !entry.before.includes(row.id) && sameMessage(row, original),
      );
      if (added.length > 1) throw new Error("Ambiguous forwarded messages");
      const duplicate = added[0];
      if (duplicate && (!entry.copy || entry.copy === duplicate.id)) {
        await queue.delete({ threadId: from, queuedMessageId: duplicate.id });
        rows.splice(rows.indexOf(duplicate), 1);
      }
    }
  }
  store.recordForward(source, null);
}
