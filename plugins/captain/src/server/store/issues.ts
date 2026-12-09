import { parseRole, type Role } from "../roles.ts";
import { toCrewRole, type CrewRole, type CrewRoleRecord } from "./crew.ts";
import type { Database } from "./migrations.ts";

/** The live status Captain records when Tasks no longer has a thread on a task it once had. */
export const DETACHED = "detached";

/** How an `issue_threads` row was first written. */
export type IssueThreadSource = "dispatch" | "tasks" | "backfill";

/** One crew thread's binding to one tracker task. */
export type IssueThread = {
  threadId: string;
  taskId: string;
  /** The task's key when this binding was last written. */
  taskKey: string;
  captainId: string | null;
  role: Role | null;
  rung: number | null;
  /** The Tasks preset the attachment names; null when Tasks has no attachment row on record. */
  presetName: string | null;
  /** The Tasks attachment's live status; null when Tasks has no attachment row on record. */
  liveStatus: string | null;
  source: IssueThreadSource;
  attachedAt: number;
  updatedAt: number;
};

/** A task's verdict, the tuple exactly as the tracker stored it. */
export type IssueVerdict = {
  taskId: string;
  taskKey: string;
  field: string;
  value: string;
  head: string | null;
  /** ISO time. */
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
  /** The tracker comment the report was posted as. */
  commentId: string | null;
  /** Null until read. */
  firstLine: string | null;
  /** A `--notify-parent` report, one that wakes the Captain. */
  notify: boolean;
  createdAt: number;
  /** Null for a report that wakes no one. */
  delivery: ReportDelivery | null;
};

/** A notifying report as the tracker records it. */
export type CrewReportInput = Pick<
  CrewReport,
  "threadId" | "taskId" | "taskKey" | "createdAt" | "notify" | "delivery"
> & { commentId: string };

/** Delivery states that never change again, so a late read must not move them back. */
export const FINAL_DELIVERY: ReadonlySet<string> = new Set(["delivered", "undeliverable"]);

type IssueThreadRecord = {
  thread_id: string;
  task_id: string;
  task_key: string;
  captain_id: string | null;
  role: string | null;
  rung: number | null;
  preset_name: string | null;
  live_status: string | null;
  source: IssueThreadSource;
  attached_at: number;
  updated_at: number;
};
type IssueVerdictRecord = {
  task_id: string;
  task_key: string;
  field: string;
  value: string;
  head: string | null;
  written_at: string;
};
export type CrewReportRecord = {
  id: number;
  thread_id: string;
  task_id: string;
  task_key: string;
  comment_id: string | null;
  first_line: string | null;
  notify: number;
  created_at: number;
  delivery_state: string | null;
  delivery_reason: string | null;
  captain_id: string | null;
  wake_text: string | null;
  delivery_attempts: number;
  next_attempt_at: number | null;
};

/** Ids as one JSON parameter for `IN (SELECT value FROM json_each(?))`: one statement for any count. */
const idList = (ids: readonly string[]): string => JSON.stringify([...new Set(ids)]);

function issueThreadValues(binding: IssueThread) {
  return [
    binding.threadId,
    binding.taskId,
    binding.taskKey,
    binding.captainId,
    binding.role,
    binding.rung,
    binding.presetName,
    binding.liveStatus,
    binding.source,
    binding.attachedAt,
    binding.updatedAt,
  ] as const;
}

function toIssueThread(row: IssueThreadRecord): IssueThread {
  return {
    threadId: row.thread_id,
    taskId: row.task_id,
    taskKey: row.task_key,
    captainId: row.captain_id,
    role: parseRole(row.role),
    rung: row.rung,
    presetName: row.preset_name,
    liveStatus: row.live_status,
    source: row.source,
    attachedAt: row.attached_at,
    updatedAt: row.updated_at,
  };
}

function verdictValues(verdict: IssueVerdict, at: number) {
  return [
    verdict.taskId,
    verdict.taskKey,
    verdict.field,
    verdict.value,
    verdict.head,
    verdict.writtenAt,
    at,
    null,
  ] as const;
}

export function toCrewReport(row: CrewReportRecord): CrewReport {
  return {
    id: row.id,
    threadId: row.thread_id,
    taskId: row.task_id,
    taskKey: row.task_key,
    commentId: row.comment_id,
    firstLine: row.first_line,
    notify: row.notify === 1,
    createdAt: row.created_at,
    delivery:
      row.delivery_state === null
        ? null
        : {
            state: row.delivery_state,
            ...(row.delivery_reason === null ? {} : { reason: row.delivery_reason }),
          },
  };
}

function toVerdict(row: IssueVerdictRecord): IssueVerdict {
  return {
    taskId: row.task_id,
    taskKey: row.task_key,
    field: row.field,
    value: row.value,
    head: row.head,
    writtenAt: row.written_at,
  };
}

const ISSUE_THREAD_COLUMNS = `(thread_id, task_id, task_key, captain_id, role, rung, preset_name,
  live_status, source, attached_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
const VERDICT_COLUMNS = `(task_id, task_key, field, value, head, written_at, recorded_at, mirrored_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const IN_IDS = "IN (SELECT value FROM json_each(?))";

/** The issue tables' statements, prepared once per store; id lists bind as one JSON parameter. */
function prepareIssueStatements(db: Database) {
  return {
    crewRolesFor: db.prepare<[string], CrewRoleRecord>(
      `SELECT * FROM crew_roles WHERE thread_id ${IN_IDS}`,
    ),
    bind: db.prepare(
      `INSERT INTO issue_threads ${ISSUE_THREAD_COLUMNS}
       ON CONFLICT (thread_id, task_id) DO UPDATE SET task_key = excluded.task_key,
         captain_id = excluded.captain_id, role = excluded.role, rung = excluded.rung,
         preset_name = excluded.preset_name, live_status = excluded.live_status,
         updated_at = excluded.updated_at`,
    ),
    mirror: db.prepare(
      `INSERT INTO issue_threads ${ISSUE_THREAD_COLUMNS}
       ON CONFLICT (thread_id, task_id) DO UPDATE SET task_key = excluded.task_key,
         captain_id = COALESCE(issue_threads.captain_id, excluded.captain_id),
         role = COALESCE(issue_threads.role, excluded.role),
         rung = COALESCE(issue_threads.rung, excluded.rung),
         preset_name = excluded.preset_name, live_status = excluded.live_status,
         attached_at = excluded.attached_at, updated_at = excluded.updated_at`,
    ),
    threadsOf: db.prepare<[string], IssueThreadRecord>(
      `SELECT * FROM issue_threads WHERE thread_id ${IN_IDS} ORDER BY thread_id, attached_at, rowid`,
    ),
    putVerdict: db.prepare(
      `INSERT INTO issue_verdicts ${VERDICT_COLUMNS}
       ON CONFLICT (task_id, field) DO UPDATE SET task_key = excluded.task_key,
         written_at = CASE WHEN issue_verdicts.value = excluded.value
           AND issue_verdicts.head IS excluded.head THEN issue_verdicts.written_at
           ELSE excluded.written_at END,
         value = excluded.value, head = excluded.head, recorded_at = excluded.recorded_at`,
    ),
    verdictsOf: db.prepare<[string], IssueVerdictRecord>(
      `SELECT * FROM issue_verdicts WHERE task_id ${IN_IDS} ORDER BY task_id, field`,
    ),
    reportsByComment: db.prepare<[string], CrewReportRecord>(
      `SELECT * FROM crew_reports WHERE comment_id ${IN_IDS}`,
    ),
    mirrorReport: db.prepare(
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
    ),
    latestReports: db.prepare<[string], CrewReportRecord>(
      `SELECT * FROM crew_reports WHERE thread_id ${IN_IDS} AND notify = 1
       ORDER BY thread_id DESC, task_id DESC, created_at DESC, id DESC`,
    ),
    setFirstLine: db.prepare(
      "UPDATE crew_reports SET first_line = ? WHERE id = ? AND first_line IS NULL",
    ),
  };
}

export function issuesTables(db: Database) {
  const issue = prepareIssueStatements(db);
  return {
    /** Run `run` as one transaction: its writes commit together, or not at all. */
    transaction<T>(run: () => T): T {
      return db.transaction(run)();
    },
    /** The role rows of these threads, by thread id; rows whose role no longer parses are left out. */
    crewRolesFor(threadIds: readonly string[]): Map<string, CrewRole> {
      const roles = new Map<string, CrewRole>();
      for (const row of issue.crewRolesFor.all(idList(threadIds))) {
        const role = toCrewRole(row);
        if (role !== null) roles.set(row.thread_id, role);
      }
      return roles;
    },
    /**
     * Bind a thread to a task as Captain attached it: role, rung, preset,
     * Captain and live status become this write's (live status null until
     * Tasks is read). An existing binding keeps its first attach time.
     */
    bindIssueThread(binding: IssueThread): void {
      issue.bind.run(...issueThreadValues(binding));
    },
    /**
     * Carry a binding Tasks records: its key, preset, live status and times are
     * Tasks', while a role, rung or Captain already on record are kept.
     */
    mirrorIssueThread(binding: IssueThread): void {
      issue.mirror.run(...issueThreadValues(binding));
    },
    /** Every binding of these threads. */
    issueThreadsOf(threadIds: readonly string[]): IssueThread[] {
      return issue.threadsOf.all(idList(threadIds)).map(toIssueThread);
    },
    /** Record a task's verdict; a rerun with the same value and head keeps the first written time. */
    putVerdict(verdict: IssueVerdict, at: number): void {
      issue.putVerdict.run(...verdictValues(verdict, at));
    },
    /** The verdicts of these tasks, by task id; a task with none is absent. */
    verdictsOf(taskIds: readonly string[]): Map<string, IssueVerdict[]> {
      const byTask = new Map<string, IssueVerdict[]>();
      for (const row of issue.verdictsOf.all(idList(taskIds))) {
        const list = byTask.get(row.task_id) ?? [];
        list.push(toVerdict(row));
        byTask.set(row.task_id, list);
      }
      return byTask;
    },
    /** The reports posted as these tracker comments, by comment id. */
    reportsByComment(commentIds: readonly string[]): Map<string, CrewReport> {
      return new Map(
        issue.reportsByComment
          .all(idList(commentIds))
          .map((row) => [row.comment_id ?? "", toCrewReport(row)]),
      );
    },
    /**
     * Carry a notifying report the tracker records, by its comment id. Its
     * delivery state follows the tracker's, except that a delivered or
     * undeliverable report never moves back to pending on a late read.
     */
    mirrorReport(report: CrewReportInput, at: number): void {
      issue.mirrorReport.run(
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
    /** Each thread's newest notifying report on each of its tasks. */
    latestReports(threadIds: readonly string[]): CrewReport[] {
      const latest = new Map<string, CrewReport>();
      for (const row of issue.latestReports.all(idList(threadIds))) {
        const key = `${row.thread_id} ${row.task_id}`;
        if (!latest.has(key)) latest.set(key, toCrewReport(row));
      }
      return [...latest.values()];
    },
    setReportFirstLine(id: number, firstLine: string): void {
      issue.setFirstLine.run(firstLine, id);
    },
  };
}
