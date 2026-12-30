import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { BlockedMark } from "./blocked-line.ts";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

/** Appended to the plugin's one migration list. */
export const BLOCKED_MIGRATIONS = [
  `CREATE TABLE IF NOT EXISTS thread_blocked (
     thread_id  TEXT PRIMARY KEY,
     reason     TEXT NOT NULL,
     marked_at  INTEGER NOT NULL,
     event_seq  INTEGER NOT NULL
   )`,
];

const EVENTS_PAGE = 100;
const THREADS_PAGE = 200;
const RECONCILE_RETRY_MS = 30_000;

export type BlockedMarks = ReturnType<typeof createBlockedMarks>;

/**
 * The threads that marked themselves blocked. A mark belongs to the turn that
 * made it: it keeps the thread's newest event at that time, and is spent once
 * bb records the start of a later turn. Comparing what bb stored, rather than
 * trusting "the thread went active", keeps a mark through a dropped connection
 * and catches turns that ran while the plugin was down. A message steered into
 * the running turn starts none. `onChange` hears of every change.
 */
export function createBlockedMarks(bb: BbPluginApi, db: Database, onChange: () => void) {
  const selectAll = db.prepare(
    `SELECT thread_id AS threadId, reason, marked_at AS markedAt
       FROM thread_blocked ORDER BY marked_at DESC, thread_id ASC`,
  );
  const selectSeq = db.prepare(`SELECT event_seq AS seq FROM thread_blocked WHERE thread_id = ?`);
  const upsert = db.prepare(
    `INSERT INTO thread_blocked (thread_id, reason, marked_at, event_seq)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(thread_id) DO UPDATE SET
         reason = excluded.reason,
         marked_at = excluded.marked_at,
         event_seq = excluded.event_seq`,
  );
  const deleteMark = db.prepare(`DELETE FROM thread_blocked WHERE thread_id = ?`);
  const deleteMarkAt = db.prepare(
    `DELETE FROM thread_blocked WHERE thread_id = ? AND event_seq = ?`,
  );

  const list = () => selectAll.all() as BlockedMark[];

  /** Marks still reading their place in the thread's events, oldest first. */
  const pending = new Set<{ threadId: string; superseded: boolean }>();

  const removeAll = db.transaction((threadIds: readonly string[], alongside?: () => void) => {
    alongside?.();
    let changes = 0;
    for (const threadId of threadIds) changes += deleteMark.run(threadId).changes;
    return changes > 0;
  });
  const remove = (threadIds: readonly string[], alongside?: () => void): boolean => {
    // Every archive and delete comes through here, and few of those threads have a mark.
    const marked = threadIds.filter((threadId) => selectSeq.get(threadId) !== undefined);
    const removed = (marked.length > 0 || alongside !== undefined) && removeAll(marked, alongside);
    // Only now: a removal that failed must not stop a mark still on its way.
    for (const write of pending) if (threadIds.includes(write.threadId)) write.superseded = true;
    return removed;
  };
  /** Takes the threads' marks back, in one transaction with the caller's own writes. */
  const clear = (threadIds: readonly string[], alongside?: () => void): boolean => {
    const removed = remove(threadIds, alongside);
    if (removed) onChange();
    return removed;
  };

  /** Whether a turn of the thread's own began after event `seq`. A provider's subagents start turns too. */
  async function turnStartedAfter(
    threadId: string,
    seq: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    for (let afterSeq = seq; ;) {
      const page = await bb.sdk.threads.events.list({
        threadId,
        types: ["turn/started"],
        afterSeq,
        limit: EVENTS_PAGE,
        ...(signal && { signal }),
      });
      signal?.throwIfAborted();
      if (page.some(({ type, data }) => type === "turn/started" && !data.parentToolCallId))
        return true;
      if (page.length < EVENTS_PAGE) return false;
      afterSeq = page.at(-1)!.seq;
    }
  }

  /** Drops the thread's mark when a later turn has begun. The caller tells of it. */
  async function dropSpent(threadId: string, signal?: AbortSignal): Promise<boolean> {
    const mark = selectSeq.get(threadId) as { seq: number } | undefined;
    if (mark === undefined || !(await turnStartedAfter(threadId, mark.seq, signal))) return false;
    // Only the mark that was checked: the new turn may have made its own.
    return deleteMarkAt.run(threadId, mark.seq).changes > 0;
  }

  /** Checks every mark against what bb has now. One that can't be checked stays, and fails the run. */
  async function reconcile(signal: AbortSignal): Promise<void> {
    const failures: unknown[] = [];
    let changed = false;
    const ids = list().map(({ threadId }) => threadId);
    try {
      for (let start = 0; start < ids.length; start += THREADS_PAGE) {
        const threadIds = ids.slice(start, start + THREADS_PAGE);
        const open = await bb.sdk.threads.list({
          threadIds,
          archived: false,
          includeHidden: true,
          limit: THREADS_PAGE,
          signal,
        });
        signal.throwIfAborted();
        const openIds = new Set(open.map(({ id }) => id));
        const gone = threadIds.filter((id) => !openIds.has(id));
        if (remove(gone)) changed = true;
        for (const threadId of openIds) {
          try {
            if (await dropSpent(threadId, signal)) changed = true;
          } catch (error) {
            signal.throwIfAborted();
            failures.push(error);
          }
        }
      }
    } finally {
      if (changed) onChange();
    }
    if (failures.length > 0) throw failures[0];
  }

  // True from the start, to catch up on what happened while the plugin was not running.
  let unchecked = true;
  let wake = () => {};
  const failed = (error: unknown) => {
    unchecked = true;
    bb.log.warn(`could not check the blocked marks: ${String(error)}`);
  };

  for (const event of ["thread.active", "thread.idle", "thread.failed"] as const)
    bb.events.on(event, async ({ thread }) => {
      try {
        if (await dropSpent(thread.id)) onChange();
      } catch (error) {
        failed(error);
        wake();
      }
    });
  bb.events.on("thread.archived", ({ thread }) => void clear([thread.id]));
  bb.events.on("thread.deleted", ({ thread }) => void clear([thread.id]));
  bb.background.service("blocked-marks", {
    async start(signal) {
      const pause = (ms?: number) =>
        new Promise<void>((resolve) => {
          const end = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", end);
            resolve();
          };
          const timer = ms === undefined ? undefined : setTimeout(end, ms);
          if (ms === undefined) wake = end;
          signal.addEventListener("abort", end);
          if (signal.aborted) end();
        });
      while (!signal.aborted) {
        if (!unchecked) {
          await pause();
          continue;
        }
        unchecked = false;
        await reconcile(signal).catch((error: unknown) => {
          if (signal.aborted) unchecked = true;
          else failed(error);
        });
        if (unchecked) await pause(RECONCILE_RETRY_MS);
      }
    },
  });

  return {
    list,
    clear,
    /**
     * Marks the thread in the turn it is running, over any mark it has. False
     * when a later mark or removal got there first, which then stands.
     */
    async mark(threadId: string, reason: string, signal: AbortSignal): Promise<boolean> {
      const write = { threadId, superseded: false };
      pending.add(write);
      try {
        // bb stores a turn's start before it runs that turn's tool calls.
        const [newest] = await bb.sdk.threads.events.list({
          threadId,
          order: "desc",
          limit: 1,
          signal,
        });
        signal.throwIfAborted();
        if (write.superseded) return false;
        upsert.run(threadId, reason, Date.now(), newest?.seq ?? 0);
        for (const earlier of pending) {
          if (earlier === write) break;
          if (earlier.threadId === threadId) earlier.superseded = true;
        }
      } finally {
        pending.delete(write);
      }
      onChange();
      return true;
    },
  };
}
