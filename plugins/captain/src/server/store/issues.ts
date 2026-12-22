import { PREVIEW_FAILED } from "../../contract/preview.ts";
import { activeIssueThreadSql } from "./issue-thread-status.ts";
import { referenceColumns, sqlOps } from "./references.ts";
import { parseRole, type Role } from "../roles.ts";
import { ensureColumns, idList, IN_IDS, type Database } from "./migrations.ts";

/** The live status Captain records when Tasks no longer has a thread on a task it once had. */
export const DETACHED = "detached";

/** How an `issue_threads` row was first written. */
export type IssueThreadSource = "dispatch" | "tasks" | "backfill";

/** One crew thread's binding to one tracker task. */
export type IssueThread = {
  bbProjectId?: string | null;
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
  token?: string;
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
  token?: string;
  submission?: string;
  imageOffsets?: number[];
  bodyHash?: string;
  declared?: string;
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

type RawIssueThread = Omit<IssueThread, "role"> & { role: string | null };

type RawReport = Omit<CrewReport, "notify" | "delivery"> & {
  bodyHash?: string | null;
  declared?: string | null;
  notify: number;
  deliveryState: string | null;
  deliveryReason: string | null;
  captainId: string | null;
  wakeText: string | null;
  attempts: number;
  nextAttemptAt: number | null;
};

const toIssueThread = (row: RawIssueThread): IssueThread => ({ ...row, role: parseRole(row.role) });

const toCrewReport = ({
  declared: _declared,
  bodyHash: _hash,
  deliveryState,
  deliveryReason,
  captainId: _c,
  wakeText: _w,
  attempts: _a,
  nextAttemptAt: _n,
  notify,
  ...rest
}: RawReport): CrewReport => ({
  ...rest,
  notify: notify === 1,
  delivery:
    deliveryState === null
      ? null
      : { state: deliveryState, ...(deliveryReason === null ? {} : { reason: deliveryReason }) },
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

const issueThreadValues = (b: IssueThread) => [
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
  b.bbProjectId ?? null,
];

function evidenceFailures(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  if (!raw.startsWith('{"')) return { metadata: raw };
  // Earlier builds stored a single plain-text failure.
  try {
    return JSON.parse(raw) as Record<string, string>;
  } catch {
    return { metadata: raw };
  }
}

function evidenceQueries({ all, get }: Pick<ReturnType<typeof sqlOps>, "all" | "get">) {
  return {
    failedEvidence: () =>
      all<{ id: number; token: string | null; error: string }>(
        "SELECT id,lookup_token AS token,evidence_error AS error FROM crew_reports INDEXED BY report_evidence_error WHERE evidence_error IS NOT NULL",
        [],
      ).map((row) => ({
        id: row.id,
        token: row.token,
        failures: evidenceFailures(row.error),
      })),
    reportPayload: (id: string) =>
      get<{ body: string }>(
        "SELECT json_extract(payload_json, '$.body') AS body FROM write_intents WHERE operation_id=?",
        [id],
      )?.body,
  };
}
function reportTables(
  db: Database,
  { run, get, all }: ReturnType<typeof sqlOps>,
  idColumn: string,
  keyColumn: string,
  commentColumn: string,
) {
  ensureColumns(db, "crew_reports", [
    "lookup_token TEXT",
    "submission TEXT",
    "evidence_error TEXT",
    "declared TEXT",
    "report_hash TEXT",
    "image_offsets TEXT",
  ]);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS report_token ON crew_reports(lookup_token);
 CREATE INDEX IF NOT EXISTS report_evidence_error ON crew_reports(captain_id) WHERE evidence_error IS NOT NULL;
 CREATE INDEX IF NOT EXISTS report_files ON crew_reports(captain_id,created_at) WHERE notify=1 AND declared IS NOT NULL;
 CREATE UNIQUE INDEX IF NOT EXISTS report_submission ON crew_reports(submission);
 CREATE TABLE IF NOT EXISTS pending_reports(submission TEXT PRIMARY KEY, prior TEXT NOT NULL);
 UPDATE crew_reports SET lookup_token=lower(hex(randomblob(16))) WHERE lookup_token IS NULL;`);
  const cols = `report_hash AS bodyHash,declared,lookup_token AS token,id, thread_id AS threadId, ${idColumn} AS taskId, ${keyColumn} AS taskKey,
    ${commentColumn} AS commentId, first_line AS firstLine, notify, created_at AS createdAt,
    delivery_state AS deliveryState, delivery_reason AS deliveryReason,
    captain_id AS captainId, wake_text AS wakeText, delivery_attempts AS attempts,
    next_attempt_at AS nextAttemptAt`;
  const from = `SELECT ${cols} FROM crew_reports WHERE ${idColumn} IS NOT NULL`;

  const pendingWake = `${idColumn} IS NOT NULL AND notify=1 AND ${commentColumn} IS NOT NULL AND wake_text IS NOT NULL AND delivery_state = 'pending'`;
  const byComment = db.prepare<[string], RawReport>(`${from} AND ${commentColumn} ${IN_IDS}`);
  const reportTimes = db.prepare<[string], { threadId: string; taskId: string; at: number }>(
    `SELECT thread_id AS threadId,${idColumn} AS taskId, MAX(MAX(created_at,COALESCE(delivery_updated_at,0))) AS at
     FROM crew_reports WHERE ${idColumn} IS NOT NULL AND thread_id ${IN_IDS} GROUP BY thread_id,notify,${idColumn}`,
  );
  const latest = db.prepare<[string], RawReport>(
    `${from} AND thread_id ${IN_IDS} AND notify = 1 ORDER BY thread_id DESC, ${idColumn} DESC, created_at DESC, id DESC`,
  );
  const byId = db.prepare<[number], RawReport>(`${from} AND id = ?`);
  const ofTask = db.prepare<[string], RawReport>(
    `${from} AND ${idColumn} = ? ORDER BY created_at, id`,
  );
  const due = db.prepare<[number, number], RawReport>(
    `SELECT ${cols} FROM crew_reports WHERE ${pendingWake} AND next_attempt_at <= ? ORDER BY next_attempt_at, id LIMIT ?`,
  );
  const owed = db.prepare<[], { id: number }>(
    `SELECT id FROM crew_reports WHERE ${pendingWake} AND next_attempt_at >= 0 ORDER BY next_attempt_at LIMIT 1`,
  );
  return {
    evidenceFor(captainId: string, task: string | null, issueId: string | undefined, at: number) {
      if (!task || (idColumn === "linear_issue_id" && !issueId)) return undefined;
      const rows = all<{ token: string; id: string }>(
        `SELECT lookup_token AS token,files.value AS id
         FROM crew_reports r,json_each(CASE WHEN json_valid(r.declared) THEN r.declared END) files
         WHERE captain_id=? AND ${issueId ? idColumn : keyColumn}=? AND notify=1
           AND declared IS NOT NULL AND created_at<=? AND files.type='text'
         ORDER BY created_at DESC,r.id DESC,files.key LIMIT 12`,
        [captainId, issueId ?? task, at],
      );
      return rows.length ? rows : undefined;
    },
    latestReviewReport(captainId: string, taskId: string, threadId: string) {
      return get<RawReport>(
        `${from} AND captain_id=? AND ${idColumn}=? AND thread_id=? AND notify=1 ORDER BY id DESC LIMIT 1`,
        [captainId, taskId, threadId],
      );
    },
    reportByToken(captainId: string, token: string) {
      return get<RawReport & { imageOffsets: string | null; evidenceError: string | null }>(
        `SELECT ${cols},image_offsets AS imageOffsets,evidence_error AS evidenceError FROM crew_reports WHERE ${idColumn} IS NOT NULL AND captain_id=? AND lookup_token=? AND notify=1`,
        [captainId, token],
      );
    },
    reportBySubmission(key: string) {
      const row = get<RawReport>(`${from} AND submission=?`, [key]);
      return row && asReport(row);
    },
    reserveReport(key: string, prior: string[]) {
      const old = get<{ prior: string }>("SELECT prior FROM pending_reports WHERE submission=?", [
        key,
      ]);
      if (old) return JSON.parse(old.prior) as string[];
      run("INSERT INTO pending_reports VALUES(?,?)", [key, JSON.stringify(prior)]);
      return null;
    },
    finishReport(key: string) {
      run("DELETE FROM pending_reports WHERE submission=?", [key]);
    },
    // Each check owns one failure. Only a repeat of that same check can clear it.
    evidenceError(id: number, error: string | null, check = "metadata"): boolean {
      const prior = get<{ error: string | null }>(
        "SELECT evidence_error AS error FROM crew_reports WHERE id=?",
        [id],
      )?.error;
      if (!prior && !error) return false;
      const failures = evidenceFailures(prior);
      if (error === null) delete failures[check];
      else failures[check] = error;
      const next = Object.keys(failures).length ? JSON.stringify(failures) : null;
      if (prior === next) return false;
      return run("UPDATE crew_reports SET evidence_error=? WHERE id=?", [next, id]).changes > 0;
    },
    ...evidenceQueries({ all, get }),
    missingEvidence: (captainId: string) =>
      all<RawReport & { error: string }>(
        `SELECT ${cols}, evidence_error AS error FROM crew_reports WHERE ${idColumn} IS NOT NULL AND captain_id=? AND evidence_error IS NOT NULL`,
        [captainId],
      ).map((row) => {
        // Each preview keeps its own reason; the banner says one thing for all of them.
        const messages = Object.entries(evidenceFailures(row.error)).map(([check, error]) =>
          check.startsWith("preview:") ? PREVIEW_FAILED : error,
        );
        row.error = [...new Set(messages)].join(" ");
        return row;
      }),
    reportsByComment: (commentIds: readonly string[]): Map<string, CrewReport> =>
      new Map(
        byComment.all(idList(commentIds)).map((row) => [row.commentId ?? "", toCrewReport(row)]),
      ),
    mirrorReport(r: CrewReportInput, at: number): void {
      run(
        `INSERT INTO crew_reports (lookup_token,thread_id, ${idColumn}, ${keyColumn}, ${commentColumn}, first_line, notify,
           created_at, delivery_state, delivery_reason, delivery_updated_at)
         VALUES (lower(hex(randomblob(16))),?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)
         ON CONFLICT (${commentColumn}) DO UPDATE SET delivery_state = excluded.delivery_state,
           delivery_reason = excluded.delivery_reason, delivery_updated_at = excluded.delivery_updated_at
         WHERE NOT (COALESCE(crew_reports.delivery_state, '') IN ('delivered', 'undeliverable')
             AND excluded.delivery_state IS NOT 'delivered' AND excluded.delivery_state IS NOT 'undeliverable')
           AND (crew_reports.delivery_state IS NOT excluded.delivery_state
             OR crew_reports.delivery_reason IS NOT excluded.delivery_reason)`,
        [
          r.threadId,
          r.taskId,
          r.taskKey,
          r.commentId,
          r.notify ? 1 : 0,
          r.createdAt,
          r.delivery?.state ?? null,
          r.delivery?.reason ?? null,
          r.delivery === null ? null : at,
        ],
      );
    },
    reportTimes: (ids: readonly string[]) =>
      reportTimes.all(idList(ids)).sort((a, b) => a.at - b.at),
    latestReports(threadIds: readonly string[]): CrewReport[] {
      const seen = new Map<string, CrewReport>();
      for (const row of latest.all(idList(threadIds))) {
        const key = `${row.threadId} ${row.taskId}`;
        if (!seen.has(key)) seen.set(key, toCrewReport(row));
      }
      return [...seen.values()];
    },
    setReportFirstLine: (id: number, firstLine: string): void => {
      run(
        `UPDATE crew_reports SET first_line = ? WHERE ${idColumn} IS NOT NULL AND id = ? AND first_line IS NULL`,
        [firstLine, id],
      );
    },
    postReport(i: PostedReportInput): OwnedReport | CrewReport {
      const { wake } = i;
      const at = wake === null ? null : i.createdAt;
      const row = get<RawReport>(
        `INSERT INTO crew_reports (thread_id, ${idColumn}, ${keyColumn}, ${commentColumn}, first_line, notify,
           created_at, delivery_state, delivery_updated_at, captain_id, wake_text, next_attempt_at,lookup_token,submission,declared,report_hash,image_offsets)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,COALESCE(?,lower(hex(randomblob(16)))),?,?,?,?) RETURNING ${cols}`,
        [
          i.threadId,
          i.taskId,
          i.taskKey,
          i.commentId,
          i.firstLine,
          wake ? 1 : 0,
          i.createdAt,
          wake ? "pending" : null,
          at,
          wake?.captainId ?? null,
          wake?.text ?? null,
          at,
          i.token ?? null,
          i.submission ?? null,
          i.declared ?? null,
          i.bodyHash ?? null,
          i.imageOffsets ? JSON.stringify(i.imageOffsets) : null,
        ],
      );
      if (row === undefined) throw new Error("crew report not stored");
      return asReport(row);
    },
    crewReport(id: number): OwnedReport | CrewReport | null {
      const row = byId.get(id);
      return row === undefined ? null : asReport(row);
    },
    reportsOfTask: (taskId: string): CrewReport[] => ofTask.all(taskId).map(toCrewReport),
    dueReports: (now: number, limit: number): OwnedReport[] =>
      due.all(now, limit).flatMap((row) => toOwnedReport(row) ?? []),
    owesReports: (): boolean => owed.get() !== undefined,
    claimReportAttempt: (
      c: Pick<OwnedReport, "id" | "attempts" | "nextAttemptAt">,
      nextAttemptAt: number,
    ): boolean =>
      run(
        `UPDATE crew_reports SET next_attempt_at = ? WHERE ${idColumn} IS NOT NULL AND id = ? AND delivery_attempts = ? AND next_attempt_at IS ? AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
        [nextAttemptAt, c.id, c.attempts, c.nextAttemptAt],
      ).changes > 0,
    settleReport: (
      id: number,
      d: { state: "delivered" | "undeliverable" | "pending"; reason?: string },
      at: number,
      sent: boolean,
    ): boolean =>
      run(
        `UPDATE crew_reports SET delivery_state = ?, delivery_reason = ?, delivery_updated_at = ?,
           delivery_attempts = delivery_attempts + ?, next_attempt_at = CASE WHEN ? = 'pending' THEN next_attempt_at END
         WHERE ${idColumn} IS NOT NULL AND id = ? AND delivery_state = 'pending' AND wake_text IS NOT NULL`,
        [d.state, d.reason ?? null, at, sent ? 1 : 0, d.state, id],
      ).changes > 0,
  };
}

export function issuesTables(db: Database, native = false) {
  const ops = sqlOps(db);
  const { run, get, all } = ops;
  const { idColumn, keyColumn, commentColumn } = referenceColumns(native);
  // v2 cannot complete the old tracker's notify-parent protocol. Keep v1
  // responsible until every pending legacy delivery is settled before cutover.
  if (
    native &&
    get(
      "SELECT 1 FROM crew_reports WHERE comment_id IS NOT NULL AND delivery_state='pending' LIMIT 1",
    )
  )
    throw new Error("Drain pending legacy crew reports in v1 before enabling native Tasks");
  const threadCols = `bb_project_id AS bbProjectId,thread_id AS threadId, ${idColumn} AS taskId, ${keyColumn} AS taskKey,
    captain_id AS captainId, role, rung, preset_name AS presetName, live_status AS liveStatus,
    source, attached_at AS attachedAt, updated_at AS updatedAt`;
  const threadInsert = `INSERT INTO issue_threads (thread_id, ${idColumn}, ${keyColumn}, captain_id,
    role, rung, preset_name, live_status, source, attached_at, updated_at,bb_project_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
  const verdictCols = `${idColumn} AS taskId, ${keyColumn} AS taskKey, field, value, head, written_at AS writtenAt`;
  const threadsOfStmt = db.prepare<[string], RawIssueThread>(
    `SELECT ${threadCols} FROM issue_threads WHERE ${idColumn} IS NOT NULL AND thread_id ${IN_IDS} ORDER BY thread_id, attached_at, rowid`,
  );
  const verdictsOfStmt = db.prepare<[string], IssueVerdict>(
    `SELECT ${verdictCols} FROM issue_verdicts WHERE ${idColumn} ${IN_IDS} ORDER BY ${idColumn}, field`,
  );
  const activeThreadsStmt = db.prepare<[], { thread_id: string }>(
    `SELECT DISTINCT thread_id FROM issue_threads WHERE ${activeIssueThreadSql}`,
  );

  return {
    setIssueThreadLiveStatus: (threadId: string, liveStatus: string, at: number): number =>
      run(
        "UPDATE issue_threads SET live_status = ?, updated_at = ? WHERE thread_id = ? AND COALESCE(live_status, '') NOT IN ('detached', ?)",
        [liveStatus, at, threadId, liveStatus],
      ).changes,
    activeIssueThreadIds: (): string[] => activeThreadsStmt.all().map((row) => row.thread_id),
    transaction: <T>(fn: () => T): T => db.transaction(fn)(),
    bindIssueThread: (binding: IssueThread): void => {
      run(
        `${threadInsert} ON CONFLICT (thread_id, ${idColumn}) WHERE ${idColumn} IS NOT NULL DO UPDATE SET ${keyColumn} = excluded.${keyColumn},
           bb_project_id=COALESCE(excluded.bb_project_id,issue_threads.bb_project_id), captain_id = excluded.captain_id, role = excluded.role, rung = excluded.rung,
           preset_name = excluded.preset_name, live_status = excluded.live_status, updated_at = excluded.updated_at`,
        issueThreadValues(binding),
      );
    },
    mirrorIssueThread: (binding: IssueThread): void => {
      run(
        `${threadInsert} ON CONFLICT (thread_id, ${idColumn}) WHERE ${idColumn} IS NOT NULL DO UPDATE SET ${keyColumn} = excluded.${keyColumn},
           captain_id = COALESCE(issue_threads.captain_id, excluded.captain_id),
           role = COALESCE(issue_threads.role, excluded.role), rung = COALESCE(issue_threads.rung, excluded.rung),
           preset_name = excluded.preset_name, live_status = excluded.live_status,
           attached_at = excluded.attached_at, updated_at = excluded.updated_at`,
        issueThreadValues(binding),
      );
    },
    retireMovedBindings(threadId: string, from: string, target: string, at: number) {
      // Preserve prior Implement work for blind Review checks after a move.
      run(
        `UPDATE issue_threads SET live_status = 'detached', updated_at = ?
         WHERE thread_id = ? AND captain_id = ? AND linear_issue_id <> ?
           AND COALESCE(live_status, '') <> 'detached'`,
        [at, threadId, from, target],
      );
    },
    threadsOnIssue: (taskId: string, options?: { includeDetached?: boolean }) =>
      all<RawIssueThread>(
        `SELECT ${threadCols} FROM issue_threads WHERE ${idColumn} = ?${options?.includeDetached ? "" : " AND COALESCE(live_status, '') <> 'detached'"}`,
        [taskId],
      ).map(toIssueThread),
    issueThreadsOf: (threadIds: readonly string[]): IssueThread[] =>
      threadsOfStmt.all(idList(threadIds)).map(toIssueThread),
    putVerdict(v: IssueVerdict, at: number): void {
      run(
        `INSERT INTO issue_verdicts (${idColumn}, ${keyColumn}, field, value, head, written_at, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (${idColumn}, field) WHERE ${idColumn} IS NOT NULL DO UPDATE SET ${keyColumn} = excluded.${keyColumn},
           written_at = CASE WHEN issue_verdicts.value = excluded.value AND issue_verdicts.head IS excluded.head
             THEN issue_verdicts.written_at ELSE excluded.written_at END,
           value = excluded.value, head = excluded.head, recorded_at = excluded.recorded_at`,
        [v.taskId, v.taskKey, v.field, v.value, v.head, v.writtenAt, at],
      );
    },
    verdictsOf(taskIds: readonly string[]): Map<string, IssueVerdict[]> {
      const byTask = new Map<string, IssueVerdict[]>();
      for (const v of verdictsOfStmt.all(idList(taskIds))) {
        const list = byTask.get(v.taskId);
        if (list) list.push(v);
        else byTask.set(v.taskId, [v]);
      }
      return byTask;
    },
    ...reportTables(db, ops, idColumn, keyColumn, commentColumn),
  };
}
