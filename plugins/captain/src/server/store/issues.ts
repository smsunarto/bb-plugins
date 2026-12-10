import { parseRole, type Role } from "../roles.ts";
import { CREW_ROLE_COLS, toCrewRole, type CrewRole, type RawCrewRole } from "./crew.ts";
import { idList, IN_IDS, type Database } from "./migrations.ts";

/** The live status Captain records when Tasks no longer has a thread on a task it once had. */
export const DETACHED = "detached";

/** How an `issue_threads` row was first written. */
export type IssueThreadSource = "dispatch" | "tasks" | "backfill";

/** One crew thread's binding to one tracker task. */
export type IssueThread = {
  threadId: string;
  taskId: string;
  taskKey: string;
  captainId: string | null;
  role: Role | null;
  rung: number | null;
  presetName: string | null;
  liveStatus: string | null;
  source: IssueThreadSource;
  attachedAt: number;
  updatedAt: number;
};

/** A task's verdict, as recorded in Captain's store. */
export type IssueVerdict = {
  taskId: string;
  taskKey: string;
  field: string;
  value: string;
  head: string | null;
  writtenAt: string;
};

/** Where a notifying report's delivery to the Captain stands. */
export type ReportDelivery = { state: string; reason?: string };

/** One crew report. */
export type CrewReport = {
  id: number;
  threadId: string;
  taskId: string;
  taskKey: string;
  commentId: string | null;
  firstLine: string | null;
  notify: boolean;
  createdAt: number;
  delivery: ReportDelivery | null;
};

/** A notifying report as the tracker records it. */
export type CrewReportInput = Pick<
  CrewReport,
  "threadId" | "taskId" | "taskKey" | "createdAt" | "notify" | "delivery"
> & { commentId: string };

/** A report posted with `bb captain report` or `bb captain milestone`. */
export type PostedReportInput = {
  threadId: string;
  taskId: string;
  taskKey: string;
  commentId: string;
  firstLine: string;
  createdAt: number;
  wake: { captainId: string; text: string } | null;
};

/** A notifying report whose wake Captain sends, with its send count so far. */
export type OwnedReport = CrewReport & {
  captainId: string;
  wakeText: string;
  attempts: number;
  nextAttemptAt: number | null;
};

/** Delivery states that never change again, so a late read must not move them back. */
export const FINAL_DELIVERY: ReadonlySet<string> = new Set(["delivered", "undeliverable"]);

const ISSUE_THREAD_COLS = `thread_id AS threadId, task_id AS taskId, task_key AS taskKey,
  captain_id AS captainId, role, rung, preset_name AS presetName, live_status AS liveStatus,
  source, attached_at AS attachedAt, updated_at AS updatedAt`;
type RawIssueThread = Omit<IssueThread, "role"> & { role: string | null };

const VERDICT_COLS = `task_id AS taskId, task_key AS taskKey, field, value, head, written_at AS writtenAt`;

const REPORT_COLS = `id, thread_id AS threadId, task_id AS taskId, task_key AS taskKey,
  comment_id AS commentId, first_line AS firstLine, notify, created_at AS createdAt,
  delivery_state AS deliveryState, delivery_reason AS deliveryReason,
  captain_id AS captainId, wake_text AS wakeText, delivery_attempts AS attempts,
  next_attempt_at AS nextAttemptAt`;
type RawReport = Omit<CrewReport, "notify" | "delivery"> & {
  notify: number;
  deliveryState: string | null;
  deliveryReason: string | null;
  captainId: string | null;
  wakeText: string | null;
  attempts: number;
  nextAttemptAt: number | null;
};

const toIssueThread = (row: RawIssueThread): IssueThread => ({ ...row, role: parseRole(row.role) });

const toCrewReport = (row: RawReport): CrewReport => ({
  id: row.id,
  threadId: row.threadId,
  taskId: row.taskId,
  taskKey: row.taskKey,
  commentId: row.commentId,
  firstLine: row.firstLine,
  notify: row.notify === 1,
  createdAt: row.createdAt,
  delivery:
    row.deliveryState === null
      ? null
      : {
          state: row.deliveryState,
          ...(row.deliveryReason === null ? {} : { reason: row.deliveryReason }),
        },
});

const toOwnedReport = (row: RawReport): OwnedReport | null =>
  row.wakeText === null || row.captainId === null
    ? null
    : {
        ...toCrewReport(row),
        captainId: row.captainId,
        wakeText: row.wakeText,
        attempts: row.attempts,
        nextAttemptAt: row.nextAttemptAt,
      };

const asReport = (row: RawReport): OwnedReport | CrewReport =>
  toOwnedReport(row) ?? toCrewReport(row);

const issueThreadValues = (b: IssueThread) =>
  [
    b.threadId,
    b.taskId,
    b.taskKey,
    b.captainId,
    b.role,
    b.rung,
    b.presetName,
    b.liveStatus,
    b.source,
    b.attachedAt,
    b.updatedAt,
  ] as const;

const ISSUE_THREAD_INSERT = `INSERT INTO issue_threads (thread_id, task_id, task_key, captain_id,
  role, rung, preset_name, live_status, source, attached_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

export function issuesTables(db: Database) {
  const crewRolesStmt = db.prepare<[string], RawCrewRole>(
    `SELECT ${CREW_ROLE_COLS} FROM crew_roles WHERE thread_id ${IN_IDS}`,
  );
  const bindStmt = db.prepare(
    `${ISSUE_THREAD_INSERT}
     ON CONFLICT (thread_id, task_id) DO UPDATE SET task_key = excluded.task_key,
       captain_id = excluded.captain_id, role = excluded.role, rung = excluded.rung,
       preset_name = excluded.preset_name, live_status = excluded.live_status,
       updated_at = excluded.updated_at`,
  );
  const mirrorStmt = db.prepare(
    `${ISSUE_THREAD_INSERT}
     ON CONFLICT (thread_id, task_id) DO UPDATE SET task_key = excluded.task_key,
       captain_id = COALESCE(issue_threads.captain_id, excluded.captain_id),
       role = COALESCE(issue_threads.role, excluded.role),
       rung = COALESCE(issue_threads.rung, excluded.rung),
       preset_name = excluded.preset_name, live_status = excluded.live_status,
       attached_at = excluded.attached_at, updated_at = excluded.updated_at`,
  );
  const threadsOfStmt = db.prepare<[string], RawIssueThread>(
    `SELECT ${ISSUE_THREAD_COLS} FROM issue_threads WHERE thread_id ${IN_IDS} ORDER BY thread_id, attached_at, rowid`,
  );
  const putVerdictStmt = db.prepare(
    `INSERT INTO issue_verdicts (task_id, task_key, field, value, head, written_at, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (task_id, field) DO UPDATE SET task_key = excluded.task_key,
       written_at = CASE WHEN issue_verdicts.value = excluded.value
         AND issue_verdicts.head IS excluded.head THEN issue_verdicts.written_at
         ELSE excluded.written_at END,
       value = excluded.value, head = excluded.head, recorded_at = excluded.recorded_at`,
  );
  const verdictsOfStmt = db.prepare<[string], IssueVerdict>(
    `SELECT ${VERDICT_COLS} FROM issue_verdicts WHERE task_id ${IN_IDS} ORDER BY task_id, field`,
  );
  const reportsByCommentStmt = db.prepare<[string], RawReport>(
    `SELECT ${REPORT_COLS} FROM crew_reports WHERE comment_id ${IN_IDS}`,
  );
  const mirrorReportStmt = db.prepare(
    `INSERT INTO crew_reports (thread_id, task_id, task_key, comment_id, first_line, notify,
       created_at, delivery_state, delivery_reason, delivery_updated_at)
     VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
     ON CONFLICT (comment_id) DO UPDATE SET delivery_state = excluded.delivery_state,
       delivery_reason = excluded.delivery_reason,
       delivery_updated_at = excluded.delivery_updated_at
     WHERE NOT (COALESCE(crew_reports.delivery_state, '') IN ('delivered', 'undeliverable')
         AND excluded.delivery_state IS NOT 'delivered'
         AND excluded.delivery_state IS NOT 'undeliverable')
       AND (crew_reports.delivery_state IS NOT excluded.delivery_state
         OR crew_reports.delivery_reason IS NOT excluded.delivery_reason)`,
  );
  const latestReportsStmt = db.prepare<[string], RawReport>(
    `SELECT ${REPORT_COLS} FROM crew_reports WHERE thread_id ${IN_IDS} AND notify = 1
     ORDER BY thread_id DESC, task_id DESC, created_at DESC, id DESC`,
  );
  const setFirstLineStmt = db.prepare(
    "UPDATE crew_reports SET first_line = ? WHERE id = ? AND first_line IS NULL",
  );
  const postReportStmt = db.prepare<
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
    RawReport
  >(
    `INSERT INTO crew_reports (thread_id, task_id, task_key, comment_id, first_line, notify,
       created_at, delivery_state, delivery_updated_at, captain_id, wake_text, next_attempt_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${REPORT_COLS}`,
  );
  const reportByIdStmt = db.prepare<[number], RawReport>(
    `SELECT ${REPORT_COLS} FROM crew_reports WHERE id = ?`,
  );
  const reportsOfTaskStmt = db.prepare<[string], RawReport>(
    `SELECT ${REPORT_COLS} FROM crew_reports WHERE task_id = ? ORDER BY created_at, id`,
  );
  const dueReportsStmt = db.prepare<[number, number], RawReport>(
    `SELECT ${REPORT_COLS} FROM crew_reports
     WHERE next_attempt_at <= ? AND wake_text IS NOT NULL AND delivery_state = 'pending'
     ORDER BY next_attempt_at, id LIMIT ?`,
  );
  const owedReportStmt = db.prepare<[], { id: number }>(
    `SELECT id FROM crew_reports
     WHERE next_attempt_at >= 0 AND wake_text IS NOT NULL AND delivery_state = 'pending'
     ORDER BY next_attempt_at LIMIT 1`,
  );
  const claimReportStmt = db.prepare(
    `UPDATE crew_reports SET next_attempt_at = ?
     WHERE id = ? AND delivery_attempts = ? AND next_attempt_at IS ?
       AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
  );
  const settleReportStmt = db.prepare(
    `UPDATE crew_reports SET delivery_state = ?, delivery_reason = ?, delivery_updated_at = ?,
       delivery_attempts = delivery_attempts + ?,
       next_attempt_at = CASE WHEN ? = 'pending' THEN next_attempt_at END
     WHERE id = ? AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
  );

  return {
    transaction<T>(run: () => T): T {
      return db.transaction(run)();
    },
    crewRolesFor(threadIds: readonly string[]): Map<string, CrewRole> {
      const roles = new Map<string, CrewRole>();
      for (const row of crewRolesStmt.all(idList(threadIds))) {
        const role = toCrewRole(row);
        if (role !== null) roles.set(row.threadId, role);
      }
      return roles;
    },
    bindIssueThread(binding: IssueThread): void {
      bindStmt.run(...issueThreadValues(binding));
    },
    mirrorIssueThread(binding: IssueThread): void {
      mirrorStmt.run(...issueThreadValues(binding));
    },
    issueThreadsOf(threadIds: readonly string[]): IssueThread[] {
      return threadsOfStmt.all(idList(threadIds)).map(toIssueThread);
    },
    putVerdict(verdict: IssueVerdict, at: number): void {
      putVerdictStmt.run(
        verdict.taskId,
        verdict.taskKey,
        verdict.field,
        verdict.value,
        verdict.head,
        verdict.writtenAt,
        at,
      );
    },
    verdictsOf(taskIds: readonly string[]): Map<string, IssueVerdict[]> {
      const byTask = new Map<string, IssueVerdict[]>();
      for (const verdict of verdictsOfStmt.all(idList(taskIds))) {
        const list = byTask.get(verdict.taskId) ?? [];
        list.push(verdict);
        byTask.set(verdict.taskId, list);
      }
      return byTask;
    },
    reportsByComment(commentIds: readonly string[]): Map<string, CrewReport> {
      return new Map(
        reportsByCommentStmt
          .all(idList(commentIds))
          .map((row) => [row.commentId ?? "", toCrewReport(row)]),
      );
    },
    mirrorReport(report: CrewReportInput, at: number): void {
      mirrorReportStmt.run(
        report.threadId,
        report.taskId,
        report.taskKey,
        report.commentId,
        report.notify ? 1 : 0,
        report.createdAt,
        report.delivery?.state ?? null,
        report.delivery?.reason ?? null,
        report.delivery === null ? null : at,
      );
    },
    latestReports(threadIds: readonly string[]): CrewReport[] {
      const latest = new Map<string, CrewReport>();
      for (const row of latestReportsStmt.all(idList(threadIds))) {
        const key = `${row.threadId} ${row.taskId}`;
        if (!latest.has(key)) latest.set(key, toCrewReport(row));
      }
      return [...latest.values()];
    },
    setReportFirstLine(id: number, firstLine: string): void {
      setFirstLineStmt.run(firstLine, id);
    },
    postReport(input: PostedReportInput): OwnedReport | CrewReport {
      const { wake } = input;
      const row = postReportStmt.get(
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
    crewReport(id: number): OwnedReport | CrewReport | null {
      const row = reportByIdStmt.get(id);
      return row === undefined ? null : asReport(row);
    },
    reportsOfTask(taskId: string): CrewReport[] {
      return reportsOfTaskStmt.all(taskId).map(toCrewReport);
    },
    dueReports(now: number, limit: number): OwnedReport[] {
      return dueReportsStmt.all(now, limit).flatMap((row) => toOwnedReport(row) ?? []);
    },
    owesReports(): boolean {
      return owedReportStmt.get() !== undefined;
    },
    claimReportAttempt(
      claim: Pick<OwnedReport, "id" | "attempts" | "nextAttemptAt">,
      nextAttemptAt: number,
    ): boolean {
      return (
        claimReportStmt.run(nextAttemptAt, claim.id, claim.attempts, claim.nextAttemptAt).changes >
        0
      );
    },
    settleReport(
      id: number,
      delivery: { state: "delivered" | "undeliverable" | "pending"; reason?: string },
      at: number,
      sent: boolean,
    ): boolean {
      const { state } = delivery;
      return (
        settleReportStmt.run(state, delivery.reason ?? null, at, sent ? 1 : 0, state, id).changes >
        0
      );
    },
  };
}
