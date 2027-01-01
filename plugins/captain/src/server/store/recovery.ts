import { activeThread, sqlOps, type Database } from "./sql.ts";

/**
 * What `bb captain maintenance recover` has sent, and the scheduled routines
 * maintenance made it miss.
 */
export function recoveryTables(db: Database) {
  const { run, get, all } = sqlOps(db);
  let busy = false;
  return {
    pending: () =>
      get<{ reports: number; answers: number; recoveries: number }>(`SELECT
    (SELECT count(*) FROM crew_reports WHERE linear_issue_id IS NOT NULL AND delivery_state='pending') reports,
    (SELECT count(*) FROM asks WHERE answer IS NOT NULL AND (answer_delivered_at IS NULL OR id IN (SELECT id FROM held_answer_comments))) answers,
    (SELECT count(*) FROM cutover_recoveries WHERE ack_at IS NULL) recoveries`)!,
    busy: () => busy,
    /** Run one recovery at a time, so two cannot send the same notice. */
    async exclusive<T>(fn: () => Promise<T>) {
      if (busy) throw new Error("recovery in progress");
      busy = true;
      try {
        return await fn();
      } finally {
        busy = false;
      }
    },
    /** Each thread's newest notifying report's time, whichever tracker it went to. */
    lastReportAt: (threadId: string): number =>
      get<{ at: number | null }>(
        "SELECT MAX(created_at) AS at FROM crew_reports WHERE thread_id=? AND notify=1",
        [threadId],
      )?.at ?? -1,
    hasPendingReport: (threadId: string): boolean =>
      get(
        "SELECT 1 FROM crew_reports WHERE thread_id=? AND linear_issue_id IS NOT NULL AND delivery_state='pending' LIMIT 1",
        [threadId],
      ) !== undefined,
    // The latest skipped schedule represents one catch-up, however many ticks were missed.
    // A successful later run (including a normal scheduled fire) consumes it.
    // `freeze_at` is set only on an install that moved: skips from before the move are not owed.
    missedSchedules: () =>
      all<{ id: string; automationId: string; captainId: string; missedRunId: number }>(`
        WITH missed AS (
          SELECT routine_id,MAX(id) AS missedRunId FROM routine_runs
          WHERE trigger='schedule' AND reason='Captain maintenance'
            AND at >= COALESCE((SELECT freeze_at FROM cutover_state),0) GROUP BY routine_id
        )
        SELECT r.id,r.automation_id automationId,c.active_thread_id captainId,missedRunId
        FROM routines r JOIN missed ON missed.routine_id=r.id
        JOIN captains c ON c.captain_id=r.captain_id
        WHERE c.archived_at IS NULL AND r.automation_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM routine_runs later WHERE later.routine_id=r.id
            AND later.id>missedRunId AND later.status IN ('sent','queued'))
        AND NOT EXISTS (SELECT 1 FROM cutover_recoveries
            WHERE thread_id=c.active_thread_id AND kind='routine:'||r.id||':'||missedRunId AND ack_at IS NOT NULL)`),
    // A sent or queued run consumes a missed tick even if the process died before ack.
    ackConsumedSchedules: () =>
      run(
        `UPDATE cutover_recoveries SET ack_at=?
      WHERE ack_at IS NULL AND kind GLOB 'routine:*' AND EXISTS (
        SELECT 1 FROM routines r JOIN routine_runs missed ON missed.routine_id=r.id
        WHERE ${activeThread("r")}=cutover_recoveries.thread_id
          AND cutover_recoveries.kind='routine:'||r.id||':'||missed.id
          AND EXISTS (SELECT 1 FROM routine_runs later WHERE later.routine_id=r.id
            AND later.id>missed.id AND later.status IN ('sent','queued'))
      )`,
        [Date.now()],
      ),
    notice: (id: string, kind: string) =>
      get<{ message: string; ack_at: number | null; after_seq: number; prior_queued: string }>(
        "SELECT message,ack_at,after_seq,prior_queued FROM cutover_recoveries WHERE thread_id=? AND kind=?",
        [id, kind],
      ),
    remember: (
      id: string,
      kind: string,
      message: string,
      afterSeq: number,
      priorQueued: string[],
    ) =>
      run(
        "INSERT INTO cutover_recoveries(thread_id,kind,message,after_seq,prior_queued) VALUES(?,?,?,?,?)",
        [id, kind, message, afterSeq, JSON.stringify(priorQueued)],
      ),
    forget: (id: string, kind: string) =>
      run("DELETE FROM cutover_recoveries WHERE thread_id=? AND kind=? AND ack_at IS NULL", [
        id,
        kind,
      ]),
    ack: (id: string, kind: string) =>
      run("UPDATE cutover_recoveries SET ack_at=? WHERE thread_id=? AND kind=?", [
        Date.now(),
        id,
        kind,
      ]),
  };
}
