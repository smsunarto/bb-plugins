import { toCrewReport, type CrewReport, type CrewReportRecord } from "./issues.ts";
import type { Database } from "./migrations.ts";

/** A report posted with `bb captain report` or `bb captain milestone`. */
export type PostedReportInput = {
  threadId: string;
  taskId: string;
  taskKey: string;
  commentId: string;
  firstLine: string;
  createdAt: number;
  /** For a notifying report: the Captain it wakes and the line it sends. Null for a milestone. */
  wake: { captainId: string; text: string } | null;
};

/** A notifying report whose wake Captain sends, with its send count so far. */
export type OwnedReport = CrewReport & {
  captainId: string;
  wakeText: string;
  attempts: number;
  nextAttemptAt: number | null;
};

/** A report row as an owned report when Captain sends its wake, else null. */
function toOwnedReport(row: CrewReportRecord): OwnedReport | null {
  if (row.wake_text === null || row.captain_id === null) return null;
  return {
    ...toCrewReport(row),
    captainId: row.captain_id,
    wakeText: row.wake_text,
    attempts: row.delivery_attempts,
    nextAttemptAt: row.next_attempt_at,
  };
}

const asReport = (row: CrewReportRecord): OwnedReport | CrewReport =>
  toOwnedReport(row) ?? toCrewReport(row);

/** Statements for reports posted with `bb captain report` and `milestone`. */
function prepareReportStatements(db: Database) {
  return {
    post: db.prepare<
      [
        string,
        string,
        string,
        string,
        string,
        number,
        number,
        string | null,
        number | null,
        string | null,
        string | null,
        number | null,
      ],
      CrewReportRecord
    >(
      `INSERT INTO crew_reports (thread_id, task_id, task_key, comment_id, first_line, notify,
         created_at, delivery_state, delivery_updated_at, captain_id, wake_text, next_attempt_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    ),
    byId: db.prepare<[number], CrewReportRecord>("SELECT * FROM crew_reports WHERE id = ?"),
    ofTask: db.prepare<[string], CrewReportRecord>(
      "SELECT * FROM crew_reports WHERE task_id = ? ORDER BY created_at, id",
    ),
    due: db.prepare<[number, number], CrewReportRecord>(
      `SELECT * FROM crew_reports
       WHERE next_attempt_at <= ? AND wake_text IS NOT NULL AND delivery_state = 'pending'
       ORDER BY next_attempt_at, id LIMIT ?`,
    ),
    owed: db.prepare<[], { id: number }>(
      `SELECT id FROM crew_reports
       WHERE next_attempt_at >= 0 AND wake_text IS NOT NULL AND delivery_state = 'pending'
       ORDER BY next_attempt_at LIMIT 1`,
    ),
    claim: db.prepare(
      `UPDATE crew_reports SET next_attempt_at = ?
       WHERE id = ? AND delivery_attempts = ? AND next_attempt_at IS ?
         AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
    ),
    settle: db.prepare(
      `UPDATE crew_reports SET delivery_state = ?, delivery_reason = ?, delivery_updated_at = ?,
         delivery_attempts = delivery_attempts + ?,
         next_attempt_at = CASE WHEN ? = 'pending' THEN next_attempt_at END
       WHERE id = ? AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
    ),
  };
}

/** The store's methods for reports posted with `bb captain report` and `milestone`. */
export function reportsTables(db: Database) {
  const report = prepareReportStatements(db);
  return {
    /**
     * Record a report Captain posted to the tracker. A notifying one starts
     * `pending`, its first send due at once; a milestone has no delivery.
     */
    postReport(input: PostedReportInput): OwnedReport | CrewReport {
      const { wake } = input;
      const row = report.post.get(
        input.threadId,
        input.taskId,
        input.taskKey,
        input.commentId,
        input.firstLine,
        wake === null ? 0 : 1,
        input.createdAt,
        wake === null ? null : "pending",
        wake === null ? null : input.createdAt,
        wake?.captainId ?? null,
        wake?.text ?? null,
        wake === null ? null : input.createdAt,
      );
      if (row === undefined) throw new Error("crew report not stored");
      return asReport(row);
    },
    /** One report by its row id, with its wake when Captain sends it. */
    crewReport(id: number): OwnedReport | CrewReport | null {
      const row = report.byId.get(id);
      return row === undefined ? null : asReport(row);
    },
    /** Every report on record for this task, oldest first. */
    reportsOfTask(taskId: string): CrewReport[] {
      return report.ofTask.all(taskId).map(toCrewReport);
    },
    /** Reports whose Captain-sent wake is pending and due by `now`, the longest due first. */
    dueReports(now: number, limit: number): OwnedReport[] {
      return report.due.all(now, limit).flatMap((row) => toOwnedReport(row) ?? []);
    },
    /** Whether any Captain-sent wake is still pending. */
    owesReports(): boolean {
      return report.owed.get() !== undefined;
    },
    /**
     * Claim the next send of a report's wake: set when the one after may go.
     * False when another send claimed it first, so one send goes at a time.
     */
    claimReportAttempt(
      claim: Pick<OwnedReport, "id" | "attempts" | "nextAttemptAt">,
      nextAttemptAt: number,
    ): boolean {
      return (
        report.claim.run(nextAttemptAt, claim.id, claim.attempts, claim.nextAttemptAt).changes > 0
      );
    },
    /**
     * Settle a pending Captain-sent wake after a send: `delivered`,
     * `undeliverable` with its reason, or still `pending` with the send's
     * error. `sent` counts the send toward the cap. A settled wake never moves again.
     */
    settleReport(
      id: number,
      delivery: { state: "delivered" | "undeliverable" | "pending"; reason?: string },
      at: number,
      sent: boolean,
    ): boolean {
      const { state } = delivery;
      return (
        report.settle.run(state, delivery.reason ?? null, at, sent ? 1 : 0, state, id).changes > 0
      );
    },
  };
}
