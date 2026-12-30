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

  const clear = (...threadIds: readonly string[]): boolean => {
    let changes = 0;
    for (const threadId of threadIds) changes += deleteMark.run(threadId).changes;
    if (changes > 0) onChange();
    return changes > 0;
  };

  /** Whether a turn of the thread's own began after event `seq`. A provider's subagents start turns too. */
  async function turnStartedAfter(threadId: string, seq: number): Promise<boolean> {
    for (let afterSeq = seq; ;) {
      const page = await bb.sdk.threads.events.list({
        threadId,
        types: ["turn/started"],
        afterSeq,
        limit: EVENTS_PAGE,
      });
      if (page.some(({ type, data }) => type === "turn/started" && !data.parentToolCallId))
        return true;
      if (page.length < EVENTS_PAGE) return false;
      afterSeq = page.at(-1)!.seq;
    }
  }

  /** Drops the thread's mark when a later turn has begun. A failed read keeps it for the next check. */
  async function dropSpent(threadId: string): Promise<void> {
    const mark = selectSeq.get(threadId) as { seq: number } | undefined;
    if (mark === undefined) return;
    try {
      if (!(await turnStartedAfter(threadId, mark.seq))) return;
      // Only the mark that was checked: the new turn may have made its own.
      if (deleteMarkAt.run(threadId, mark.seq).changes > 0) onChange();
    } catch (error) {
      bb.log.warn(`could not check the blocked mark of ${threadId}: ${String(error)}`);
    }
  }

  /** Catches up on what happened while the plugin was not running. */
  async function reconcile(): Promise<void> {
    const ids = list().map(({ threadId }) => threadId);
    for (let start = 0; start < ids.length; start += THREADS_PAGE) {
      const threadIds = ids.slice(start, start + THREADS_PAGE);
      const open = await bb.sdk.threads.list({
        threadIds,
        archived: false,
        includeHidden: true,
        limit: THREADS_PAGE,
      });
      const openIds = new Set(open.map(({ id }) => id));
      clear(...threadIds.filter((id) => !openIds.has(id)));
      for (const threadId of openIds) await dropSpent(threadId);
    }
  }

  for (const event of ["thread.active", "thread.idle", "thread.failed"] as const)
    bb.events.on(event, ({ thread }) => dropSpent(thread.id));
  bb.events.on("thread.archived", ({ thread }) => void clear(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => void clear(thread.id));
  bb.background.service("blocked-marks", {
    async start(signal) {
      while (!signal.aborted) {
        try {
          return await reconcile();
        } catch (error) {
          bb.log.warn(`could not check the blocked marks: ${String(error)}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, RECONCILE_RETRY_MS);
          signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
        });
      }
    },
  });

  return {
    list,
    clear,
    /** Marks the thread in the turn it is running, over any mark it has. */
    async mark(threadId: string, reason: string, signal: AbortSignal): Promise<void> {
      // bb stores a turn's start before it runs that turn's tool calls.
      const [newest] = await bb.sdk.threads.events.list({
        threadId,
        order: "desc",
        limit: 1,
        signal,
      });
      signal.throwIfAborted();
      upsert.run(threadId, reason, Date.now(), newest?.seq ?? 0);
      onChange();
    },
  };
}
