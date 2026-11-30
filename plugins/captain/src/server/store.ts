import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { captainIconSchema, type CaptainIcon, type IconChoice } from "../contract/icon.ts";
import { ASK_KINDS, type AskKind } from "../contract/queue.ts";
import type { ShipPath } from "../contract/ship.ts";
import {
  ROUTINE_RUNS_KEPT,
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineRun,
  type Schedule,
} from "../contract/routines.ts";
import { Refusal, type Blocker } from "./output.ts";
import { parseRole, type Role, type ShipVerdict } from "./roles.ts";

type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const ASK_ANSWERER_MIGRATION =
  "ALTER TABLE asks ADD COLUMN answered_by TEXT CHECK (answered_by IN ('user', 'captain'))";
const ROUTINE_RUN_MIGRATIONS = [
  "ALTER TABLE routine_runs ADD COLUMN automation_run_id TEXT",
  `DROP INDEX routine_runs_by_routine;
   CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, at DESC, id DESC)`,
] as const;

/**
 * `captain/data.db`: only what nothing else records. The asks are the one
 * piece of work-facing state; the rest is bookkeeping. Append-only: never
 * edit or reorder a shipped statement, only add new ones.
 */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE captains (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    name TEXT NOT NULL,
    home_project_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    archived_at INTEGER,
    merge_task_key TEXT,
    dream_task_key TEXT
  )`,
  `CREATE TABLE captain_repos (
    captain_id TEXT NOT NULL REFERENCES captains(thread_id),
    bb_project_id TEXT NOT NULL,
    tasks_project_key TEXT NOT NULL,
    PRIMARY KEY (captain_id, bb_project_id)
  )`,
  `CREATE TABLE crew_roles (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    role TEXT NOT NULL,
    report_due_since INTEGER,
    contract_sent INTEGER NOT NULL DEFAULT 0 CHECK (contract_sent IN (0, 1))
  )`,
  `CREATE TABLE asks (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    task_key TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('decision', 'ship', 'access', 'improve')),
    text TEXT NOT NULL,
    detail TEXT NOT NULL,
    options TEXT,
    asked_at INTEGER NOT NULL,
    answer TEXT,
    answered_at INTEGER,
    answer_delivered_at INTEGER,
    snoozed_until INTEGER,
    skip_order INTEGER
  )`,
  `CREATE TABLE notices (
    key TEXT PRIMARY KEY,
    first_seen INTEGER NOT NULL,
    sent_at INTEGER,
    snoozed_until INTEGER,
    skip_order INTEGER
  )`,
  `CREATE TABLE last_seen (
    captain_id TEXT NOT NULL,
    client TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (captain_id, client)
  )`,
  // Answer delivery retries: attempts made and when the next is due.
  "ALTER TABLE asks ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE asks ADD COLUMN next_delivery_at INTEGER",
  // `bb captain tell --rule`, in order; CREW.md holds the same text for people.
  `CREATE TABLE crew_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    captain_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (captain_id, text)
  )`,
  // The newest crew rule each thread has received; no row means none.
  `CREATE TABLE crew_rule_marks (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    rule_id INTEGER NOT NULL
  )`,
  // A role's model ladder from Captain settings, as JSON rungs; no row means the default.
  `CREATE TABLE role_ladders (
    role TEXT PRIMARY KEY,
    rungs TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // The ladder rung a crew thread started on, and the base branch it was given.
  "ALTER TABLE crew_roles ADD COLUMN rung INTEGER",
  "ALTER TABLE crew_roles ADD COLUMN base_branch TEXT",
  // A crew thread that failed on a rate limit, and how far its restart got.
  // `to_rung` null: no rung was left, so the Captain is woken as blocked.
  `CREATE TABLE fallbacks (
    failed_thread_id TEXT PRIMARY KEY CHECK (failed_thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    role TEXT NOT NULL,
    from_rung INTEGER NOT NULL,
    from_label TEXT NOT NULL,
    to_rung INTEGER,
    to_label TEXT,
    base_branch TEXT,
    skipped TEXT NOT NULL,
    new_thread_id TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    woke_at INTEGER,
    created_at INTEGER NOT NULL
  )`,
  // The fixed plugin instructions a live Captain or crew session was built with,
  // and the inputs that rendered them, so a later file edit can be told to it.
  `CREATE TABLE served_instructions (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    captain_id TEXT NOT NULL,
    spec TEXT NOT NULL,
    text TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    served_at INTEGER NOT NULL
  )`,
  // A Captain's sidebar icon, set by `bb captain icon` or Captain settings: a
  // bb icon name, or an image as a data URL. No row means the default glyph.
  `CREATE TABLE captain_icons (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    kind TEXT NOT NULL CHECK (kind IN ('icon', 'image')),
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  // A scheduled message to one Captain; bb Automations holds the schedule's
  // state. `seq` never reuses a number, so a deleted routine's id is not given
  // to a new one. `fired_at` is the newest scheduled fire of any outcome, and
  // `delivered_at` the newest scheduled one that reached the Captain: both
  // outlive the trimmed run history.
  `CREATE TABLE routines (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    captain_id TEXT NOT NULL,
    name TEXT NOT NULL,
    instruction TEXT NOT NULL,
    schedule TEXT NOT NULL,
    automation_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    fired_at INTEGER,
    delivered_at INTEGER,
    UNIQUE (captain_id, name COLLATE NOCASE)
  )`,
  // Each delivery of a routine; trimmed to ROUTINE_RUNS_KEPT per routine.
  `CREATE TABLE routine_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    routine_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('schedule', 'test')),
    status TEXT NOT NULL CHECK (status IN ('sent', 'queued', 'skipped', 'failed')),
    reason TEXT,
    at INTEGER NOT NULL
  )`,
  "CREATE INDEX routine_runs_by_routine ON routine_runs (routine_id, id)",
  // Automations runs Captain started as tests, until their fire arrives.
  `CREATE TABLE routine_tests (
    run_id TEXT PRIMARY KEY,
    routine_id TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
  // Automations work that failed and is retried each maintenance pass: an
  // automation to delete, or a routine whose automation must be made again.
  `CREATE TABLE routine_cleanup (
    key TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('delete', 'repair')),
    project_id TEXT,
    automation_id TEXT,
    routine_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL
  )`,
  // Who answered an ask: `user` (the banner or the user's terminal) or
  // `captain` (its Captain thread, or the plugin superseding a ship ask). Rows
  // answered before this column stay null and prove no answer's source.
  ASK_ANSWERER_MIGRATION,
  ...ROUTINE_RUN_MIGRATIONS,
  // The tasks each Captain owns: ones it created through `bb captain create`,
  // dispatched crew on, or claimed with `bb captain claim`, and ones its
  // backfill inferred. Tasks records no creator, so the Overview's Tasks list
  // reads its scope from here. Keyed by task id, which a move between
  // projects keeps; a task may have two owners.
  `CREATE TABLE task_owners (
    captain_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('created', 'dispatched', 'claimed', 'inferred')),
    recorded_at INTEGER NOT NULL,
    PRIMARY KEY (captain_id, task_id)
  )`,
  // A ship ask's pinned 40-hex head and review verdict (`passed` or `skipped`).
  // Non-ship asks and rows opened before these columns without a full 40-hex
  // `Review passed|skipped at <sha>.` prefix stay null.
  "ALTER TABLE asks ADD COLUMN head TEXT",
  "ALTER TABLE asks ADD COLUMN verdict TEXT CHECK (verdict IN ('passed', 'skipped'))",
  `UPDATE asks
   SET
     head = lower(
       CASE
         WHEN substr(detail, 1, 17) = 'Review passed at ' THEN substr(detail, 18, 40)
         ELSE substr(detail, 19, 40)
       END
     ),
     verdict = CASE
       WHEN substr(detail, 1, 17) = 'Review passed at ' THEN 'passed'
       ELSE 'skipped'
     END
   WHERE kind = 'ship' AND head IS NULL AND verdict IS NULL AND (
     (substr(detail, 1, 17) = 'Review passed at '
       AND length(substr(detail, 18, 40)) = 40
       AND substr(detail, 58, 1) = '.'
       AND ltrim(substr(detail, 18, 40), '0123456789abcdefABCDEF') = '')
     OR
     (substr(detail, 1, 18) = 'Review skipped at '
       AND length(substr(detail, 19, 40)) = 40
       AND substr(detail, 59, 1) = '.'
       AND ltrim(substr(detail, 19, 40), '0123456789abcdefABCDEF') = '')
   )`,
  // Captured ship-ask review snapshot (JSON `ShipSummary` pinned to `head`)
  // and classified ship path (`pr` or `direct`).
  "ALTER TABLE asks ADD COLUMN ship_data TEXT",
  "ALTER TABLE asks ADD COLUMN ship_path TEXT CHECK (ship_path IN ('pr', 'direct'))",
  // Captain thread message seq resolved once on thread.idle for Jump to review.
  "ALTER TABLE asks ADD COLUMN message_seq INTEGER",
  // Which crew thread works on which tracker task, keyed by the tracker's
  // stable task id; `task_key` is the key when last seen, as keys change on a
  // project move. `role` and `rung` are null when unknown, such as a thread
  // attached in Tasks outside Captain. `preset_name` and `live_status` mirror
  // the Tasks attachment while Tasks backs the tracker; null when no Tasks
  // row was seen. Times are epoch ms. Values are validated in code, not by
  // CHECK, so later trackers can add their own.
  `CREATE TABLE issue_threads (
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    captain_id TEXT,
    role TEXT,
    rung INTEGER,
    preset_name TEXT,
    live_status TEXT,
    source TEXT NOT NULL,
    attached_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, task_id)
  )`,
  "CREATE INDEX issue_threads_by_task ON issue_threads (task_id)",
  // A thread's bindings in attach order, as crew reads list them.
  "CREATE INDEX issue_threads_by_thread ON issue_threads (thread_id, attached_at)",
  // A task's `review` or `triage` verdict, the one record of it: the tuple
  // `(value, head, written_at)`, `written_at` an ISO time kept while value and
  // head stay the same. One row per task and field; a new verdict replaces it.
  // `mirrored_at` is when the tracker last took it; null while it owes a copy.
  `CREATE TABLE issue_verdicts (
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    head TEXT,
    written_at TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    mirrored_at INTEGER,
    PRIMARY KEY (task_id, field)
  )`,
  "CREATE INDEX issue_verdicts_unmirrored ON issue_verdicts (recorded_at) WHERE mirrored_at IS NULL",
  // Each crew report: a notifying `Final:` or `Blocked:` (`notify` 1, with its
  // delivery state to the Captain) or a milestone (`notify` 0). `comment_id`
  // is the tracker comment it was posted as; `first_line` is null until read.
  `CREATE TABLE crew_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    comment_id TEXT UNIQUE,
    first_line TEXT,
    notify INTEGER NOT NULL CHECK (notify IN (0, 1)),
    created_at INTEGER NOT NULL,
    delivery_state TEXT,
    delivery_reason TEXT,
    delivery_updated_at INTEGER
  )`,
  // Newest report per thread and task, read in index order; reports still owing a first line.
  "CREATE INDEX crew_reports_by_thread ON crew_reports (thread_id, notify, task_id, created_at)",
  `CREATE INDEX crew_reports_unread ON crew_reports (first_line, id)
   WHERE first_line IS NULL AND comment_id IS NOT NULL`,
  // Whether a task's verdicts from before Captain kept them were read from the
  // tracker: one row per task Captain owns or runs crew on, `carried_at` null
  // until the read lands. Every owner records a row; tasks owned before this
  // table owe theirs from here.
  `CREATE TABLE issue_verdicts_carried (
    task_id TEXT PRIMARY KEY,
    task_key TEXT NOT NULL,
    carried_at INTEGER
  )`,
  `CREATE INDEX issue_verdicts_uncarried ON issue_verdicts_carried (task_id)
   WHERE carried_at IS NULL`,
  `INSERT INTO issue_verdicts_carried (task_id, task_key)
   SELECT task_id, MIN(task_key) FROM task_owners GROUP BY task_id`,
  // Reports posted with `bb captain report`, whose wake Captain sends itself:
  // `wake_text` is the line it sends to `captain_id`, set only on these rows,
  // so a report carried from Tasks, which Tasks wakes for, is never sent
  // twice. `next_attempt_at` is when
  // the next send may be claimed: the post time at first, then each claim's
  // backoff, null once the wake settles. `delivery_attempts` counts finished
  // sends, so a send cut off by a reload is not counted.
  "ALTER TABLE crew_reports ADD COLUMN captain_id TEXT",
  "ALTER TABLE crew_reports ADD COLUMN wake_text TEXT",
  "ALTER TABLE crew_reports ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE crew_reports ADD COLUMN next_attempt_at INTEGER",
  // Wakes Captain still owes, by when the next send may go; only owed wakes
  // carry a `next_attempt_at`. A task's reports in post order, as `task show` lists them.
  "CREATE INDEX crew_reports_due ON crew_reports (next_attempt_at, id)",
  "CREATE INDEX crew_reports_by_task ON crew_reports (task_id, created_at, id)",
];

const ASK_ANSWERER_SLOT = MIGRATIONS.indexOf(ASK_ANSWERER_MIGRATION);
const ROUTINE_RUN_ID_HASH = createHash("sha256").update(ROUTINE_RUN_MIGRATIONS[0]).digest("hex");

function migrationsFor(db: Database): string[] {
  const hasHashes = db
    .prepare("SELECT 1 FROM pragma_table_info('_bb_migrations') WHERE name = 'statement_hash'")
    .get();
  const first = hasHashes
    ? db
        .prepare<[number], { statement_hash: string | null }>(
          "SELECT statement_hash FROM _bb_migrations WHERE id = ?",
        )
        .get(ASK_ANSWERER_SLOT)
    : undefined;
  // The live routines branch used this slot before the ask-answerer change merged.
  // Present the SDK with that database's existing order and append the missing migration.
  if (first?.statement_hash === ROUTINE_RUN_ID_HASH) {
    return [
      ...MIGRATIONS.slice(0, ASK_ANSWERER_SLOT),
      ...ROUTINE_RUN_MIGRATIONS,
      ASK_ANSWERER_MIGRATION,
      ...MIGRATIONS.slice(ASK_ANSWERER_SLOT + ROUTINE_RUN_MIGRATIONS.length + 1),
    ];
  }
  return [...MIGRATIONS];
}

export const TASK_OWNER_SOURCES = ["created", "dispatched", "claimed", "inferred"] as const;
export type TaskOwnerSource = (typeof TASK_OWNER_SOURCES)[number];

/**
 * `notices` keys. Each names one condition once, so a plugin reload neither
 * repeats a once-only send nor restarts a clock.
 */
export const NOTICE = {
  /** A stall under one report-due mark: first seen by a pass, sent when the Captain was woken. */
  stall: (threadId: string, dueSince: number) => `stall:${threadId}:${dueSince}`,
  /** The first pass that saw a crew thread idle with only background commands running. */
  command: (threadId: string, dueSince: number) => `command:${threadId}:${dueSince}`,
  /** A crew thread seen in `error`, for Since you left. */
  failed: (threadId: string) => `failed:${threadId}`,
  /** The Captain's wake line for one fallback, claimed before it is sent. */
  fallbackWake: (threadId: string) => `fallback:${threadId}`,
  /** A crew failure read and judged not to need a fallback, at the thread's last update. */
  noFallback: (threadId: string, updatedAt: number) => `nofallback:${threadId}:${updatedAt}`,
  askPush: (askId: string) => `push:ask:${askId}`,
  answerPush: (askId: string) => `push:answer:${askId}`,
  undeliverablePush: (commentId: string) => `push:undeliverable:${commentId}`,
  /** A Captain's title checked once for the retired " Captain" suffix. */
  titleSuffix: (threadId: string) => `title-suffix:${threadId}`,
  /** Later and Skip on a banner row that has no ask: the row's own key. */
  blocked: (interactionId: string) => `blocked:${interactionId}`,
  captainHealth: (captainId: string, since: number) => `health:${captainId}:${since}`,
  reportHealth: (commentId: string) => `health:report:${commentId}`,
  answerHealth: (askId: string) => `health:answer:${askId}`,
  /** The one-time backfill of `task_owners`, marked sent once it ran to the end. */
  ownerBackfill: "owner-backfill",
  /** The one-time backfill of `issue_threads`, `issue_verdicts` and `crew_reports` from Tasks. */
  issueBackfill: "issue-backfill",
  /** One built-in daily routine seeded once for a Captain; a removed default never comes back. */
  defaultRoutine: (threadId: string, key: string) => `default-routine:${threadId}:${key}`,
} as const;

/** Later and Skip on a banner row. */
export type Defer = { snoozedUntil: number | null; skipOrder: number | null };

export type Repo = { bbProjectId: string; tasksProjectKey: string };

export type CaptainRow = {
  threadId: string;
  name: string;
  homeProjectId: string;
  createdAt: number;
  archivedAt: number | null;
  repos: Repo[];
};

export type CrewRole = {
  threadId: string;
  captainId: string;
  role: Role;
  reportDueSince: number | null;
  contractSent: boolean;
  /** The ladder rung it started on; null for threads brought in or started before ladders. */
  rung: number | null;
  /** The base branch dispatch gave it, so a restart starts from the same one. */
  baseBranch: string | null;
  /** When this thread was first confirmed attached to its Tasks task; null while never attached. */
  attachedAt: number | null;
};

/** A crew row as written: rung, base branch, and attached timestamp default to none. */
export type CrewRoleInput = Omit<CrewRole, "rung" | "baseBranch" | "attachedAt"> &
  Partial<Pick<CrewRole, "rung" | "baseBranch" | "attachedAt">>;

/** A rate-limited crew thread's restart, advanced one step per pass until the Captain is woken. */
export type Fallback = {
  failedThreadId: string;
  captainId: string;
  taskId: string;
  taskKey: string;
  role: Role;
  fromRung: number;
  /** The rung as it read when the thread failed, such as `claude-code claude-fable-5-2 high`. */
  fromLabel: string;
  /** Null when no rung was left. */
  toRung: number | null;
  toLabel: string | null;
  baseBranch: string | null;
  /** Rungs passed over, each with why. */
  skipped: string[];
  newThreadId: string | null;
  archived: boolean;
  wokeAt: number | null;
  createdAt: number;
};

/** The fixed instructions a thread's session holds, as `configure` rendered them. */
export type Served = {
  threadId: string;
  captainId: string;
  /** The rendering inputs, JSON; `instructions.ts` owns the shape. */
  spec: string;
  text: string;
  fingerprint: string;
  servedAt: number;
};

/** A rule `bb captain tell --rule` added to CREW.md; ids grow in the order rules were added. */
export type CrewRule = { id: number; text: string };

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

/** Delivery states that never change again, so a late read must not move them back. */
export const FINAL_DELIVERY: ReadonlySet<string> = new Set(["delivered", "undeliverable"]);

export { ASK_KINDS, type AskKind };

/**
 * Stored in `asks.message_seq` once the first completed Captain turn after
 * `asked_at` did not name the task/ask (or the ask predates the timeline window),
 * permanently selecting the task-page fallback without rescanning on later idles.
 */
export const MESSAGE_SEQ_NONE = -1;

/** Converts stored `asks.message_seq` (`null` unresolved, `-1` none, `>= 0` seq) to a public seq or null. */
export function visibleMessageSeq(messageSeq: number | null): number | null {
  return messageSeq !== null && messageSeq >= 0 ? messageSeq : null;
}

/** An open decision waiting on the user: the one piece of work-facing state Captain owns. */
export type Ask = {
  id: string;
  captainId: string;
  taskKey: string | null;
  kind: AskKind;
  /** Full 40-hex commit id a ship ask covers; null for other kinds and older rows. */
  head: string | null;
  /** Review verdict a ship ask covers; null for other kinds and older rows. */
  verdict: ShipVerdict | null;
  /** Recorded ship path (`pr` or `direct`); null for other kinds and older rows. */
  shipPath: ShipPath | null;
  /** Captured JSON snapshot of ship review work at `head`; null for other kinds or older rows. */
  shipData: string | null;
  /** Captain thread message seq resolved once on thread.idle; null until found. */
  messageSeq: number | null;
  text: string;
  detail: string;
  /** Rendered as buttons; the first is recommended. */
  options: string[];
  askedAt: number;
  answer: string | null;
  answeredAt: number | null;
  /** Who recorded the answer; null when unanswered or answered before this was kept. */
  answeredBy: Answerer | null;
  answerDeliveredAt: number | null;
  /** Sends of the answer tried so far; the background check stops at `ANSWER_MAX_ATTEMPTS`. */
  deliveryAttempts: number;
  nextDeliveryAt: number | null;
} & Defer;

/** Who answered an ask: the user, through the banner or a terminal, or its Captain. */
export type Answerer = "user" | "captain";

type AskRecord = {
  id: string;
  captain_id: string;
  task_key: string | null;
  kind: AskKind;
  head: string | null;
  verdict: ShipVerdict | null;
  ship_path: ShipPath | null;
  ship_data: string | null;
  message_seq: number | null;
  text: string;
  detail: string;
  options: string | null;
  asked_at: number;
  answer: string | null;
  answered_at: number | null;
  answered_by: Answerer | null;
  answer_delivered_at: number | null;
  delivery_attempts: number;
  next_delivery_at: number | null;
  snoozed_until: number | null;
  skip_order: number | null;
};

type CaptainRecord = {
  thread_id: string;
  name: string;
  home_project_id: string;
  created_at: number;
  archived_at: number | null;
};
type RepoRecord = { captain_id: string; bb_project_id: string; tasks_project_key: string };
type CrewRoleRecord = {
  thread_id: string;
  captain_id: string;
  role: string;
  report_due_since: number | null;
  contract_sent: number;
  rung: number | null;
  base_branch: string | null;
  attached_at: number | null;
};
type FallbackRecord = {
  failed_thread_id: string;
  captain_id: string;
  task_id: string;
  task_key: string;
  role: string;
  from_rung: number;
  from_label: string;
  to_rung: number | null;
  to_label: string | null;
  base_branch: string | null;
  skipped: string;
  new_thread_id: string | null;
  archived: number;
  woke_at: number | null;
  created_at: number;
};

type RoutineRecord = {
  seq: number;
  id: string;
  captain_id: string;
  name: string;
  instruction: string;
  schedule: string;
  automation_id: string | null;
  created_at: number;
  updated_at: number;
  fired_at: number | null;
  delivered_at: number | null;
};
type CleanupRecord = {
  key: string;
  kind: "delete" | "repair";
  project_id: string | null;
  automation_id: string | null;
  routine_id: string | null;
  last_error: string | null;
  created_at: number;
};

/** Automations work retried each maintenance pass. */
export type Cleanup =
  | {
      key: string;
      kind: "delete";
      projectId: string;
      automationId: string;
      /** The routine Captain made it for: a retry deletes it only while it still runs Captain's script for this id. */
      routineId: string | null;
      lastError: string | null;
    }
  | { key: string; kind: "repair"; routineId: string; lastError: string | null };
type RoutineRunRecord = {
  id: number;
  routine_id: string;
  trigger: RoutineRun["trigger"];
  automation_run_id: string | null;
  status: RoutineRun["status"];
  reason: string | null;
  at: number;
};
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
type CrewReportRecord = {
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

/** A verdict's row values; a backfilled one came from the tracker, so it owes no copy. */
function verdictValues(verdict: IssueVerdict, at: number, mirrored: boolean) {
  return [
    verdict.taskId,
    verdict.taskKey,
    verdict.field,
    verdict.value,
    verdict.head,
    verdict.writtenAt,
    at,
    mirrored ? at : null,
  ] as const;
}

function toCrewReport(row: CrewReportRecord): CrewReport {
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
    allCrewThreadIds: db.prepare<[], { thread_id: string }>(
      "SELECT thread_id FROM crew_roles ORDER BY rowid",
    ),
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
         mirrored_at = CASE WHEN issue_verdicts.value = excluded.value
           AND issue_verdicts.head IS excluded.head THEN issue_verdicts.mirrored_at
           ELSE excluded.mirrored_at END,
         value = excluded.value, head = excluded.head, recorded_at = excluded.recorded_at`,
    ),
    backfillVerdict: db.prepare(
      `INSERT INTO issue_verdicts ${VERDICT_COLUMNS}
       ON CONFLICT (task_id, field) DO NOTHING`,
    ),
    unmirrored: db.prepare<[number], IssueVerdictRecord>(
      "SELECT * FROM issue_verdicts WHERE mirrored_at IS NULL ORDER BY recorded_at LIMIT ?",
    ),
    owedVerdict: db.prepare<[string, string], IssueVerdictRecord>(
      "SELECT * FROM issue_verdicts WHERE task_id = ? AND field = ? AND mirrored_at IS NULL",
    ),
    oweCarry: db.prepare(
      `INSERT INTO issue_verdicts_carried (task_id, task_key) VALUES (?, ?)
       ON CONFLICT (task_id) DO NOTHING`,
    ),
    markCarried: db.prepare(
      `INSERT INTO issue_verdicts_carried (task_id, task_key, carried_at) VALUES (?, ?, ?)
       ON CONFLICT (task_id) DO UPDATE SET carried_at = excluded.carried_at
       WHERE issue_verdicts_carried.carried_at IS NULL`,
    ),
    carriedOf: db.prepare<[string], { task_id: string }>(
      `SELECT task_id FROM issue_verdicts_carried
       WHERE task_id ${IN_IDS} AND carried_at IS NOT NULL`,
    ),
    owedCarries: db.prepare<[number], { task_id: string; task_key: string }>(
      `SELECT task_id, task_key FROM issue_verdicts_carried
       WHERE carried_at IS NULL ORDER BY task_id LIMIT ?`,
    ),
    markMirrored: db.prepare(
      `UPDATE issue_verdicts SET mirrored_at = ?
       WHERE task_id = ? AND field = ? AND value = ? AND head IS ? AND written_at = ?`,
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
    unread: db.prepare<[string, number], CrewReportRecord>(
      `SELECT * FROM crew_reports
       WHERE first_line IS NULL AND comment_id IS NOT NULL AND task_id NOT ${IN_IDS}
       ORDER BY id DESC LIMIT ?`,
    ),
    setFirstLine: db.prepare(
      "UPDATE crew_reports SET first_line = ? WHERE id = ? AND first_line IS NULL",
    ),
  };
}

export type Store = ReturnType<typeof openStore>;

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

const asReport = (row: CrewReportRecord): OwnedReport | CrewReport =>
  toOwnedReport(row) ?? toCrewReport(row);

/** The store's report methods, kept apart from `openStore` so it stays readable. */
function reportMethods(report: ReturnType<typeof prepareReportStatements>) {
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

export function openStore(bb: Pick<BbPluginApi, "storage">) {
  const db: Database = bb.storage.database();
  bb.storage.migrate(db, migrationsFor(db));
  // This independent table can be initialized in any order with the numbered migrations.
  db.exec(`CREATE TABLE IF NOT EXISTS pending_adoptions (
    thread_id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    task_id TEXT
  )`);
  const adoptionColumns = db
    .prepare<[], { name: string }>("PRAGMA table_info(pending_adoptions)")
    .all();
  if (!adoptionColumns.some(({ name }) => name === "task_id")) {
    db.exec("ALTER TABLE pending_adoptions ADD COLUMN task_id TEXT");
  }
  const crewColumns = db.prepare<[], { name: string }>("PRAGMA table_info(crew_roles)").all();
  if (!crewColumns.some(({ name }) => name === "attached_at")) {
    db.exec("ALTER TABLE crew_roles ADD COLUMN attached_at INTEGER");
    // Pre-existing crew rows were already attached before this column existed.
    db.exec(
      "UPDATE crew_roles SET attached_at = COALESCE(report_due_since, 1) WHERE attached_at IS NULL",
    );
  }

  const reposOf = db.prepare<[string], RepoRecord>(
    "SELECT * FROM captain_repos WHERE captain_id = ? ORDER BY rowid",
  );
  const toCaptain = (row: CaptainRecord): CaptainRow => ({
    threadId: row.thread_id,
    name: row.name,
    homeProjectId: row.home_project_id,
    createdAt: row.created_at,
    archivedAt: row.archived_at,
    repos: reposOf.all(row.thread_id).map((repo) => ({
      bbProjectId: repo.bb_project_id,
      tasksProjectKey: repo.tasks_project_key,
    })),
  });
  const selectCaptain = db.prepare<[string], CaptainRecord>(
    "SELECT * FROM captains WHERE thread_id = ?",
  );
  const selectIcon = db.prepare<[string], { kind: "icon" | "image"; value: string }>(
    "SELECT kind, value FROM captain_icons WHERE thread_id = ?",
  );
  const selectCrewRole = db.prepare<[string], CrewRoleRecord>(
    "SELECT * FROM crew_roles WHERE thread_id = ?",
  );
  const selectPendingAdoption = db.prepare<
    [string, string],
    { taskId: string | null; taskKey: string }
  >(
    "SELECT task_id AS taskId, task_key AS taskKey FROM pending_adoptions WHERE thread_id = ? AND captain_id = ?",
  );
  const toCrewRole = (row: CrewRoleRecord): CrewRole | null => {
    const role = parseRole(row.role);
    if (role === null) return null;
    return {
      threadId: row.thread_id,
      captainId: row.captain_id,
      role,
      reportDueSince: row.report_due_since,
      contractSent: row.contract_sent === 1,
      rung: row.rung,
      baseBranch: row.base_branch,
      attachedAt: row.attached_at,
    };
  };
  const toFallback = (row: FallbackRecord): Fallback | null => {
    const role = parseRole(row.role);
    if (role === null) return null;
    return {
      failedThreadId: row.failed_thread_id,
      captainId: row.captain_id,
      taskId: row.task_id,
      taskKey: row.task_key,
      role,
      fromRung: row.from_rung,
      fromLabel: row.from_label,
      toRung: row.to_rung,
      toLabel: row.to_label,
      baseBranch: row.base_branch,
      skipped: JSON.parse(row.skipped) as string[],
      newThreadId: row.new_thread_id,
      archived: row.archived === 1,
      wokeAt: row.woke_at,
      createdAt: row.created_at,
    };
  };
  const issue = prepareIssueStatements(db);
  const reports = reportMethods(prepareReportStatements(db));
  const selectRoutine = db.prepare<[string], RoutineRecord>("SELECT * FROM routines WHERE id = ?");
  const toRoutine = (row: RoutineRecord): Routine => ({
    id: row.id,
    captainId: row.captain_id,
    name: row.name,
    instruction: row.instruction,
    schedule: JSON.parse(row.schedule) as Schedule,
    automationId: row.automation_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    firedAt: row.fired_at,
    deliveredAt: row.delivered_at,
  });
  const toCleanup = (row: CleanupRecord): Cleanup =>
    row.kind === "delete"
      ? {
          key: row.key,
          kind: "delete",
          projectId: row.project_id ?? "",
          automationId: row.automation_id ?? "",
          routineId: row.routine_id,
          lastError: row.last_error,
        }
      : {
          key: row.key,
          kind: "repair",
          routineId: row.routine_id ?? "",
          lastError: row.last_error,
        };
  const toRoutineRun = (row: RoutineRunRecord): RoutineRun => ({
    id: row.id,
    routineId: row.routine_id,
    trigger: row.trigger,
    ...(row.automation_run_id === null ? {} : { automationRunId: row.automation_run_id }),
    status: row.status,
    reason: row.reason,
    at: row.at,
  });
  const selectAsk = db.prepare<[string], AskRecord>("SELECT * FROM asks WHERE id = ?");
  const toAsk = (row: AskRecord): Ask => ({
    id: row.id,
    captainId: row.captain_id,
    taskKey: row.task_key,
    kind: row.kind,
    head: row.head,
    verdict: row.verdict,
    shipPath: row.ship_path,
    shipData: row.ship_data,
    messageSeq: row.message_seq,
    text: row.text,
    detail: row.detail,
    options: row.options === null ? [] : (JSON.parse(row.options) as string[]),
    askedAt: row.asked_at,
    answer: row.answer,
    answeredAt: row.answered_at,
    answeredBy: row.answered_by,
    answerDeliveredAt: row.answer_delivered_at,
    deliveryAttempts: row.delivery_attempts,
    nextDeliveryAt: row.next_delivery_at,
    snoozedUntil: row.snoozed_until,
    skipOrder: row.skip_order,
  });

  return {
    ...reports,
    /** Every Captain not archived, oldest first. */
    liveCaptains(): CaptainRow[] {
      return db
        .prepare<[], CaptainRecord>(
          "SELECT * FROM captains WHERE archived_at IS NULL ORDER BY created_at, thread_id",
        )
        .all()
        .map(toCaptain);
    },
    captain(threadId: string): CaptainRow | null {
      const row = selectCaptain.get(threadId);
      return row === undefined ? null : toCaptain(row);
    },
    /** Insert a Captain and its repos, or converge an existing row to them. */
    putCaptain(captain: Omit<CaptainRow, "archivedAt">): void {
      db.transaction(() => {
        db.prepare(
          `INSERT INTO captains (thread_id, name, home_project_id, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT (thread_id) DO UPDATE SET name = excluded.name,
             home_project_id = excluded.home_project_id`,
        ).run(captain.threadId, captain.name, captain.homeProjectId, captain.createdAt);
        for (const repo of captain.repos) putRepo(captain.threadId, repo);
      })();
    },
    /** Archive a Captain; its icon goes with it, since only live Captains draw one. */
    archiveCaptain(threadId: string, at: number): void {
      db.transaction(() => {
        db.prepare(
          "UPDATE captains SET archived_at = ? WHERE thread_id = ? AND archived_at IS NULL",
        ).run(at, threadId);
        db.prepare("DELETE FROM captain_icons WHERE thread_id = ?").run(threadId);
      })();
    },
    putRepo(captainId: string, repo: Repo): void {
      putRepo(captainId, repo);
    },
    removeRepo(captainId: string, bbProjectId: string): void {
      db.prepare("DELETE FROM captain_repos WHERE captain_id = ? AND bb_project_id = ?").run(
        captainId,
        bbProjectId,
      );
    },
    /** A synchronous read: `configure` calls it while bb builds a session. */
    crewRole(threadId: string): CrewRole | null {
      const row = selectCrewRole.get(threadId);
      return row === undefined ? null : toCrewRole(row);
    },
    /** Whether the thread has a crew row, even one whose role no longer parses (a retired role). */
    hasCrewRow(threadId: string): boolean {
      return selectCrewRole.get(threadId) !== undefined;
    },
    /** The task an interrupted adoption was attaching under this Captain. */
    pendingAdoption(threadId: string, captainId: string) {
      return selectPendingAdoption.get(threadId, captainId) ?? null;
    },
    beginAdoption(threadId: string, captainId: string, task: { id: string; key: string }): void {
      db.prepare(
        `INSERT INTO pending_adoptions (thread_id, captain_id, task_key, task_id) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
           task_key = excluded.task_key, task_id = excluded.task_id`,
      ).run(threadId, captainId, task.key, task.id);
    },
    finishAdoption(threadId: string, crew: CrewRoleInput | null, rulesSeen: number | null): void {
      db.transaction(() => {
        if (crew !== null) this.putCrewRole(crew);
        if (rulesSeen !== null) this.markRulesSeen(threadId, rulesSeen);
        db.prepare("DELETE FROM pending_adoptions WHERE thread_id = ?").run(threadId);
      })();
    },
    /** Every crew row this Captain ever recorded, archived crew included. */
    crewRolesOf(captainId: string): CrewRole[] {
      return db
        .prepare<[string], CrewRoleRecord>(
          "SELECT * FROM crew_roles WHERE captain_id = ? ORDER BY rowid",
        )
        .all(captainId)
        .flatMap((row) => toCrewRole(row) ?? []);
    },
    /** Every crew thread id this Captain ever recorded, rows whose role no longer parses included. */
    crewThreadIdsOf(captainId: string): string[] {
      return db
        .prepare<[string], { thread_id: string }>(
          "SELECT thread_id FROM crew_roles WHERE captain_id = ? ORDER BY rowid",
        )
        .all(captainId)
        .map((row) => row.thread_id);
    },
    /** Run `run` as one transaction: its writes commit together, or not at all. */
    transaction<T>(run: () => T): T {
      return db.transaction(run)();
    },
    /** Every crew thread id any Captain ever recorded, for the one-time issue backfill. */
    allCrewThreadIds(): string[] {
      return issue.allCrewThreadIds.all().map((row) => row.thread_id);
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
    /**
     * Record a task's verdict, owing the tracker a copy. A rerun with the same
     * value and head keeps the first written time, and its copy state.
     */
    putVerdict(verdict: IssueVerdict, at: number): void {
      issue.putVerdict.run(...verdictValues(verdict, at, false));
    },
    /** Record a verdict read from the tracker where none is on record; Captain's own stays as it is. */
    backfillVerdict(verdict: IssueVerdict, at: number): void {
      issue.backfillVerdict.run(...verdictValues(verdict, at, true));
    },
    /** Verdicts the tracker has no copy of yet, oldest first. */
    unmirroredVerdicts(limit: number): IssueVerdict[] {
      return issue.unmirrored.all(limit).map(toVerdict);
    },
    /** The verdict of this task and field while the tracker has no copy of it, else null. */
    owedVerdict(taskId: string, field: string): IssueVerdict | null {
      const row = issue.owedVerdict.get(taskId, field);
      return row === undefined ? null : toVerdict(row);
    },
    /** The ids among these whose verdicts from before Captain kept them have been read. */
    carriedTaskIds(taskIds: readonly string[]): Set<string> {
      return new Set(issue.carriedOf.all(idList(taskIds)).map((row) => row.task_id));
    },
    /** Tasks whose earlier verdicts are still to be read from the tracker, a few at a time. */
    owedVerdictCarries(limit: number): { id: string; key: string }[] {
      return issue.owedCarries.all(limit).map((row) => ({ id: row.task_id, key: row.task_key }));
    },
    /** Record that these tasks' earlier verdicts were read; with `backfillVerdict`, in one transaction. */
    markVerdictsCarried(tasks: readonly { id: string; key: string }[], at: number): void {
      for (const task of tasks) issue.markCarried.run(task.id, task.key, at);
    },
    /** The tracker took this verdict; false when a newer one replaced it meanwhile. */
    markVerdictMirrored(verdict: IssueVerdict, at: number): boolean {
      return (
        issue.markMirrored.run(
          at,
          verdict.taskId,
          verdict.field,
          verdict.value,
          verdict.head,
          verdict.writtenAt,
        ).changes > 0
      );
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
    /** Reports whose first line is not yet read, newest first, leaving out `skipTaskIds`' reports. */
    reportsWithoutFirstLine(limit: number, skipTaskIds: readonly string[] = []): CrewReport[] {
      return issue.unread.all(idList(skipTaskIds), limit).map(toCrewReport);
    },
    setReportFirstLine(id: number, firstLine: string): void {
      issue.setFirstLine.run(firstLine, id);
    },
    /** Whether the one-time issue backfill has run to the end: a `notices` marker. */
    issueBackfilled(): boolean {
      return this.noticeSentAt(NOTICE.issueBackfill) !== null;
    },
    setIssueBackfilled(at: number): void {
      this.markNoticeSent(NOTICE.issueBackfill, at);
    },
    /** Record that a Captain owns a task; an existing row keeps its source and time. */
    recordTaskOwner(owner: {
      captainId: string;
      taskId: string;
      taskKey: string;
      source: TaskOwnerSource;
      at: number;
    }): void {
      db.prepare(
        `INSERT INTO task_owners (captain_id, task_id, task_key, source, recorded_at)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT (captain_id, task_id) DO NOTHING`,
      ).run(owner.captainId, owner.taskId, owner.taskKey, owner.source, owner.at);
      // A task Captain comes to own may hold verdicts from before; it owes a read of them.
      issue.oweCarry.run(owner.taskId, owner.taskKey);
    },
    /** The ids of the tasks a Captain owns. */
    ownedTaskIds(captainId: string): Set<string> {
      return new Set(
        db
          .prepare<[string], { task_id: string }>(
            "SELECT task_id FROM task_owners WHERE captain_id = ?",
          )
          .all(captainId)
          .map((row) => row.task_id),
      );
    },
    /** Every recorded owner, for the backfill's own inference. */
    allTaskOwners(): { captainId: string; taskId: string; taskKey: string }[] {
      return db
        .prepare<[], { captain_id: string; task_id: string; task_key: string }>(
          "SELECT captain_id, task_id, task_key FROM task_owners ORDER BY rowid",
        )
        .all()
        .map((row) => ({ captainId: row.captain_id, taskId: row.task_id, taskKey: row.task_key }));
    },
    /** Whether the one-time owner backfill has run to the end: a `notices` marker. */
    taskOwnerBackfilled(): boolean {
      return this.noticeSentAt(NOTICE.ownerBackfill) !== null;
    },
    setTaskOwnerBackfilled(at: number): void {
      this.markNoticeSent(NOTICE.ownerBackfill, at);
    },
    /** Whether one built-in default routine was seeded for a Captain: a `notices` marker. */
    defaultRoutineSeeded(captainId: string, key: string): boolean {
      return this.noticeSentAt(NOTICE.defaultRoutine(captainId, key)) !== null;
    },
    markDefaultRoutineSeeded(captainId: string, key: string, at: number): void {
      this.markNoticeSent(NOTICE.defaultRoutine(captainId, key), at);
    },
    /** Drop a Captain's ownership of a task; false when it had none. */
    releaseTaskOwner(captainId: string, taskId: string): boolean {
      return (
        db
          .prepare("DELETE FROM task_owners WHERE captain_id = ? AND task_id = ?")
          .run(captainId, taskId).changes > 0
      );
    },
    /**
     * Write a row only when the thread has none, as a backfill does. A pending
     * adoption owns role setup until it finishes, even before its task is
     * attached: then nothing is written and this returns false.
     */
    backfillCrewRole(crew: CrewRoleInput): boolean {
      if (selectPendingAdoption.get(crew.threadId, crew.captainId) !== undefined) return false;
      const changed = db
        .prepare(
          `INSERT INTO crew_roles
             (thread_id, captain_id, role, report_due_since, contract_sent, rung, base_branch, attached_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
        )
        .run(
          crew.threadId,
          crew.captainId,
          crew.role,
          crew.reportDueSince,
          crew.contractSent ? 1 : 0,
          crew.rung ?? null,
          crew.baseBranch ?? null,
          crew.attachedAt ?? null,
        ).changes;
      return changed > 0;
    },
    /** Record the thread's first confirmed Tasks attach; later calls leave the original timestamp. */
    markCrewAttached(threadId: string, at: number): void {
      db.prepare(
        "UPDATE crew_roles SET attached_at = COALESCE(attached_at, ?) WHERE thread_id = ?",
      ).run(at, threadId);
    },
    /** Move the report-due mark forward; a notifying comment is compared with it, never clears it. */
    setReportDue(threadId: string, at: number): void {
      db.prepare("UPDATE crew_roles SET report_due_since = ? WHERE thread_id = ?").run(
        at,
        threadId,
      );
    },
    setContractSent(threadId: string): void {
      db.prepare("UPDATE crew_roles SET contract_sent = 1 WHERE thread_id = ?").run(threadId);
    },
    putCrewRole(crew: CrewRoleInput): void {
      db.prepare(
        `INSERT INTO crew_roles
           (thread_id, captain_id, role, report_due_since, contract_sent, rung, base_branch, attached_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET captain_id = excluded.captain_id,
           role = excluded.role, report_due_since = excluded.report_due_since,
           contract_sent = excluded.contract_sent, rung = excluded.rung,
           base_branch = excluded.base_branch,
           attached_at = COALESCE(excluded.attached_at, crew_roles.attached_at)`,
      ).run(
        crew.threadId,
        crew.captainId,
        crew.role,
        crew.reportDueSince,
        crew.contractSent ? 1 : 0,
        crew.rung ?? null,
        crew.baseBranch ?? null,
        crew.attachedAt ?? null,
      );
    },
    /** Record a crew rule once: a rerun with the same text returns the first. */
    addRule(captainId: string, text: string, at: number): CrewRule {
      db.prepare(
        `INSERT INTO crew_rules (captain_id, text, created_at) VALUES (?, ?, ?)
         ON CONFLICT (captain_id, text) DO NOTHING`,
      ).run(captainId, text, at);
      return db
        .prepare<[string, string], CrewRule>(
          "SELECT id, text FROM crew_rules WHERE captain_id = ? AND text = ?",
        )
        .get(captainId, text) as CrewRule;
    },
    /** The newest rule's id, or 0 before the first. */
    latestRuleId(captainId: string): number {
      return (
        db
          .prepare<[string], { id: number | null }>(
            "SELECT MAX(id) AS id FROM crew_rules WHERE captain_id = ?",
          )
          .get(captainId)?.id ?? 0
      );
    },
    /** The Captain's rules this thread has not received, oldest first. */
    unseenRules(captainId: string, threadId: string): CrewRule[] {
      return db
        .prepare<[string, string], CrewRule>(
          `SELECT id, text FROM crew_rules WHERE captain_id = ? AND id > COALESCE(
             (SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?), 0) ORDER BY id`,
        )
        .all(captainId, threadId);
    },
    /** Whether the thread has received this rule. */
    ruleSeen(threadId: string, ruleId: number): boolean {
      const row = db
        .prepare<[string], { rule_id: number }>(
          "SELECT rule_id FROM crew_rule_marks WHERE thread_id = ?",
        )
        .get(threadId);
      return row !== undefined && row.rule_id >= ruleId;
    },
    /** Move the thread's mark up to `ruleId`; never back, so a late write loses nothing. */
    markRulesSeen(threadId: string, ruleId: number): void {
      if (ruleId <= 0) return;
      db.prepare(
        `INSERT INTO crew_rule_marks (thread_id, rule_id) VALUES (?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET rule_id = MAX(crew_rule_marks.rule_id, excluded.rule_id)`,
      ).run(threadId, ruleId);
    },
    ask(id: string): Ask | null {
      const row = selectAsk.get(id.trim().toLowerCase());
      return row === undefined ? null : toAsk(row);
    },
    /** This Captain's asks, oldest first; with `open`, only the unanswered ones. */
    asksOf(captainId: string, filter: { open?: boolean } = {}): Ask[] {
      const where = filter.open === true ? " AND answer IS NULL" : "";
      return db
        .prepare<[string], AskRecord>(
          `SELECT * FROM asks WHERE captain_id = ?${where} ORDER BY asked_at, rowid`,
        )
        .all(captainId)
        .map(toAsk);
    },
    /** Open or undelivered asks for one Captain, oldest first (filtered in SQL). */
    pendingAsksOf(captainId: string): Ask[] {
      return db
        .prepare<[string], AskRecord>(
          `SELECT * FROM asks
           WHERE captain_id = ? AND (answer IS NULL OR answer_delivered_at IS NULL)
           ORDER BY asked_at, rowid`,
        )
        .all(captainId)
        .map(toAsk);
    },
    /** Every Captain's open asks on one task, oldest first. */
    openAsksOnTask(taskKey: string): Ask[] {
      return db
        .prepare<[string], AskRecord>(
          "SELECT * FROM asks WHERE task_key = ? AND answer IS NULL ORDER BY asked_at, rowid",
        )
        .all(taskKey)
        .map(toAsk);
    },
    /** The open ask with this kind, task and text, so a rerun of `ask` finds the first. */
    findOpenAsk(
      captainId: string,
      kind: AskKind,
      taskKey: string | null,
      text: string,
    ): Ask | null {
      const row = db
        .prepare<[string, AskKind, string | null, string], AskRecord>(
          `SELECT * FROM asks WHERE captain_id = ? AND kind = ? AND task_key IS ? AND text = ?
             AND answer IS NULL ORDER BY rowid LIMIT 1`,
        )
        .get(captainId, kind, taskKey, text);
      return row === undefined ? null : toAsk(row);
    },
    /**
     * An open or already-approved ship ask for this task, head and review verdict,
     * regardless of title changes, so an approved head never gets a second ship ask.
     */
    findShipAskForHead(
      captainId: string,
      taskKey: string,
      head: string,
      verdict: ShipVerdict,
    ): Ask | null {
      const row = db
        .prepare<[string, string, string, ShipVerdict], AskRecord>(
          `SELECT * FROM asks
           WHERE captain_id = ? AND kind = 'ship' AND task_key = ? AND head = ? AND verdict = ?
             AND (answer IS NULL OR answer IN ('Ship', 'Merge'))
           ORDER BY CASE WHEN answer IS NULL THEN 0 ELSE 1 END, rowid LIMIT 1`,
        )
        .get(captainId, taskKey, head, verdict);
      return row === undefined ? null : toAsk(row);
    },
    /** Insert an ask under the next short id, `a1`, `a2`, …. */
    openAsk(
      ask: Omit<
        Ask,
        | "id"
        | "head"
        | "verdict"
        | "shipPath"
        | "shipData"
        | "messageSeq"
        | "answer"
        | "answeredAt"
        | "answeredBy"
        | "answerDeliveredAt"
        | "deliveryAttempts"
        | "nextDeliveryAt"
        | keyof Defer
      > &
        Partial<Pick<Ask, "head" | "verdict" | "shipPath" | "shipData">>,
    ): Ask {
      return db.transaction(() => {
        const { last } = db
          .prepare<[], { last: number | null }>(
            "SELECT MAX(CAST(substr(id, 2) AS INTEGER)) AS last FROM asks",
          )
          .get() ?? { last: null };
        const id = `a${(last ?? 0) + 1}`;
        db.prepare(
          `INSERT INTO asks (id, captain_id, task_key, kind, head, verdict, ship_path, ship_data, text, detail, options, asked_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          ask.captainId,
          ask.taskKey,
          ask.kind,
          ask.head ?? null,
          ask.verdict ?? null,
          ask.shipPath ?? null,
          ask.shipData ?? null,
          ask.text,
          ask.detail,
          ask.options.length === 0 ? null : JSON.stringify(ask.options),
          ask.askedAt,
        );
        return toAsk(selectAsk.get(id) as AskRecord);
      })();
    },
    /** Persist a captured ship-review snapshot for a ship ask if none is stored yet. */
    setAskShipData(id: string, shipData: string): void {
      db.prepare("UPDATE asks SET ship_data = ? WHERE id = ? AND ship_data IS NULL").run(
        shipData,
        id,
      );
    },
    /**
     * Persist the Captain thread message seq for an ask once; returns true only
     * when this call wrote the seq (no-op if already linked).
     */
    setAskMessageSeqOnce(id: string, messageSeq: number): boolean {
      const result = db
        .prepare("UPDATE asks SET message_seq = ? WHERE id = ? AND message_seq IS NULL")
        .run(messageSeq, id);
      return result.changes > 0;
    },
    /**
     * Record an answer and who gave it once; returns true only when this call
     * wrote the answer. With `delivered: true`, marks delivery in the same
     * statement so a concurrent user answer is never stamped delivered.
     */
    answerAsk(
      id: string,
      answer: string,
      by: Answerer,
      at: number,
      options?: { delivered?: boolean },
    ): boolean {
      const deliveredAt = options?.delivered === true ? at : null;
      return (
        db
          .prepare(
            `UPDATE asks
             SET answer = ?, answered_by = ?, answered_at = ?,
                 answer_delivered_at = COALESCE(answer_delivered_at, ?)
             WHERE id = ? AND answer IS NULL`,
          )
          .run(answer, by, at, deliveredAt, id).changes === 1
      );
    },
    markAnswerDelivered(id: string, at: number): void {
      db.prepare(
        "UPDATE asks SET answer_delivered_at = ? WHERE id = ? AND answer_delivered_at IS NULL",
      ).run(at, id);
    },
    /**
     * Claim the next send of an undelivered answer: true for the one caller
     * whose count still matched, so `ask resolve` and the background check
     * never send the same attempt twice.
     */
    claimAnswerAttempt(id: string, attempts: number, nextAt: number): boolean {
      return (
        db
          .prepare(
            `UPDATE asks SET delivery_attempts = delivery_attempts + 1, next_delivery_at = ?
             WHERE id = ? AND delivery_attempts = ? AND answer IS NOT NULL
               AND answer_delivered_at IS NULL`,
          )
          .run(nextAt, id, attempts).changes === 1
      );
    },
    /** Answered, undelivered asks of live Captains: every one, or only those under `maxAttempts`. */
    undeliveredAnswers(maxAttempts?: number): Ask[] {
      return db
        .prepare<[number], AskRecord>(
          `SELECT asks.* FROM asks JOIN captains ON captains.thread_id = asks.captain_id
           WHERE captains.archived_at IS NULL AND asks.answer IS NOT NULL
             AND asks.answer_delivered_at IS NULL AND asks.delivery_attempts < ?
           ORDER BY asks.answered_at, asks.rowid`,
        )
        .all(maxAttempts ?? Number.MAX_SAFE_INTEGER)
        .map(toAsk);
    },

    /** When a once-only notice was sent, or null when it never was. */
    noticeSentAt(key: string): number | null {
      const row = db
        .prepare<[string], { sent_at: number | null }>("SELECT sent_at FROM notices WHERE key = ?")
        .get(key);
      return row?.sent_at ?? null;
    },
    markNoticeSent(key: string, at: number): void {
      db.prepare(
        `INSERT INTO notices (key, first_seen, sent_at) VALUES (?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at`,
      ).run(key, at, at);
    },
    /** When a notice's condition was first seen: recorded once, then only read. */
    noticeFirstSeen(key: string, at: number): number {
      db.prepare(
        "INSERT INTO notices (key, first_seen) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
      ).run(key, at);
      return (
        db
          .prepare<[string], { first_seen: number }>("SELECT first_seen FROM notices WHERE key = ?")
          .get(key)?.first_seen ?? at
      );
    },
    /** A notice's first-seen time without recording one. */
    noticeSeenAt(key: string): number | null {
      return (
        db
          .prepare<[string], { first_seen: number }>("SELECT first_seen FROM notices WHERE key = ?")
          .get(key)?.first_seen ?? null
      );
    },
    /**
     * Claim a once-only notice before sending it: true for the one caller that
     * set `sent_at`. A send that fails gives the claim back with `releaseNotice`.
     */
    claimNotice(key: string, at: number): boolean {
      return (
        db
          .prepare(
            `INSERT INTO notices (key, first_seen, sent_at) VALUES (?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET sent_at = excluded.sent_at
             WHERE notices.sent_at IS NULL`,
          )
          .run(key, at, at).changes === 1
      );
    },
    releaseNotice(key: string, claimedAt: number): void {
      db.prepare("UPDATE notices SET sent_at = NULL WHERE key = ? AND sent_at = ?").run(
        key,
        claimedAt,
      );
    },
    /** Later or Skip on an ask. */
    deferAsk(id: string, defer: Partial<Defer>): void {
      db.prepare(
        `UPDATE asks SET snoozed_until = COALESCE(?, snoozed_until),
           skip_order = COALESCE(?, skip_order) WHERE id = ?`,
      ).run(defer.snoozedUntil ?? null, defer.skipOrder ?? null, id);
    },
    /** Later or Skip on a banner row with no ask, kept in `notices` under the row's key. */
    deferNotice(key: string, at: number, defer: Partial<Defer>): void {
      db.prepare(
        `INSERT INTO notices (key, first_seen, snoozed_until, skip_order) VALUES (?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET
           snoozed_until = COALESCE(excluded.snoozed_until, notices.snoozed_until),
           skip_order = COALESCE(excluded.skip_order, notices.skip_order)`,
      ).run(key, at, defer.snoozedUntil ?? null, defer.skipOrder ?? null);
    },
    noticeDefer(key: string): Defer {
      const row = db
        .prepare<[string], { snoozed_until: number | null; skip_order: number | null }>(
          "SELECT snoozed_until, skip_order FROM notices WHERE key = ?",
        )
        .get(key);
      return { snoozedUntil: row?.snoozed_until ?? null, skipOrder: row?.skip_order ?? null };
    },
    /** Record that a client last had this Captain open at `at`. */
    setLastSeen(captainId: string, client: string, at: number): void {
      db.prepare(
        `INSERT INTO last_seen (captain_id, client, at) VALUES (?, ?, ?)
         ON CONFLICT (captain_id, client) DO UPDATE SET at = MAX(last_seen.at, excluded.at)`,
      ).run(captainId, client, at);
    },
    /** The newest time any client last had this Captain open, or null before the first. */
    lastSeen(captainId: string): number | null {
      return (
        db
          .prepare<[string], { at: number | null }>(
            "SELECT MAX(at) AS at FROM last_seen WHERE captain_id = ?",
          )
          .get(captainId)?.at ?? null
      );
    },
    /** Forget an unsent notice, so its clock starts again the next time its condition is seen. */
    clearUnsentNotice(key: string): void {
      db.prepare("DELETE FROM notices WHERE key = ? AND sent_at IS NULL").run(key);
    },
    /** A role's saved ladder as stored JSON, or null for the default. */
    ladderJson(role: string): string | null {
      return (
        db
          .prepare<[string], { rungs: string }>("SELECT rungs FROM role_ladders WHERE role = ?")
          .get(role)?.rungs ?? null
      );
    },
    /** Save a role's ladder; null goes back to the default. */
    setLadderJson(role: string, rungs: string | null, at: number): void {
      if (rungs === null) {
        db.prepare("DELETE FROM role_ladders WHERE role = ?").run(role);
        return;
      }
      db.prepare(
        `INSERT INTO role_ladders (role, rungs, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (role) DO UPDATE SET rungs = excluded.rungs, updated_at = excluded.updated_at`,
      ).run(role, rungs, at);
    },
    /** Record a thread's first served instructions; a later call keeps the first. */
    recordServed(served: Served): void {
      db.prepare(
        `INSERT INTO served_instructions
           (thread_id, captain_id, spec, text, fingerprint, served_at)
         VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (thread_id) DO NOTHING`,
      ).run(
        served.threadId,
        served.captainId,
        served.spec,
        served.text,
        served.fingerprint,
        served.servedAt,
      );
    },
    /** The served instructions of these threads; threads with none are left out. */
    servedOf(threadIds: readonly string[]): Served[] {
      if (threadIds.length === 0) return [];
      return db
        .prepare<
          string[],
          {
            thread_id: string;
            captain_id: string;
            spec: string;
            text: string;
            fingerprint: string;
            served_at: number;
          }
        >(
          `SELECT * FROM served_instructions WHERE thread_id IN (${threadIds.map(() => "?").join(", ")})`,
        )
        .all(...threadIds)
        .map((row) => ({
          threadId: row.thread_id,
          captainId: row.captain_id,
          spec: row.spec,
          text: row.text,
          fingerprint: row.fingerprint,
          servedAt: row.served_at,
        }));
    },
    /**
     * Move a thread's served text from `fromFingerprint` to `to`: true for the
     * one caller whose fingerprint still matched, so two passes never send the
     * same change twice. A failed send swaps back.
     */
    swapServed(
      threadId: string,
      fromFingerprint: string,
      to: Pick<Served, "text" | "fingerprint" | "servedAt">,
    ): boolean {
      return (
        db
          .prepare(
            `UPDATE served_instructions SET text = ?, fingerprint = ?, served_at = ?
             WHERE thread_id = ? AND fingerprint = ?`,
          )
          .run(to.text, to.fingerprint, to.servedAt, threadId, fromFingerprint).changes === 1
      );
    },
    /** Drop a thread's served record, for a thread bb no longer has: true when there was one. */
    forgetServed(threadId: string): boolean {
      return (
        db.prepare("DELETE FROM served_instructions WHERE thread_id = ?").run(threadId).changes > 0
      );
    },
    fallback(failedThreadId: string): Fallback | null {
      const row = db
        .prepare<[string], FallbackRecord>("SELECT * FROM fallbacks WHERE failed_thread_id = ?")
        .get(failedThreadId);
      return row === undefined ? null : toFallback(row);
    },
    /** Record a fallback once; false when the failed thread already has one. */
    openFallback(fallback: Omit<Fallback, "newThreadId" | "archived" | "wokeAt">): boolean {
      const result = db
        .prepare(
          `INSERT INTO fallbacks (failed_thread_id, captain_id, task_id, task_key, role,
             from_rung, from_label, to_rung, to_label, base_branch, skipped, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (failed_thread_id) DO NOTHING`,
        )
        .run(
          fallback.failedThreadId,
          fallback.captainId,
          fallback.taskId,
          fallback.taskKey,
          fallback.role,
          fallback.fromRung,
          fallback.fromLabel,
          fallback.toRung,
          fallback.toLabel,
          fallback.baseBranch,
          JSON.stringify(fallback.skipped),
          fallback.createdAt,
        );
      return result.changes > 0;
    },
    /** A Captain's fallbacks whose wake has not been sent, oldest first. */
    openFallbacks(captainId: string): Fallback[] {
      return db
        .prepare<[string], FallbackRecord>(
          `SELECT * FROM fallbacks WHERE captain_id = ? AND woke_at IS NULL
           ORDER BY created_at, failed_thread_id`,
        )
        .all(captainId)
        .flatMap((row) => toFallback(row) ?? []);
    },
    setFallbackThread(failedThreadId: string, newThreadId: string): void {
      db.prepare("UPDATE fallbacks SET new_thread_id = ? WHERE failed_thread_id = ?").run(
        newThreadId,
        failedThreadId,
      );
    },
    /** Close an open fallback as blocked (e.g. its task was deleted), waking the Captain once. */
    closeFallbackBlocked(failedThreadId: string, reason: string): void {
      const existing = this.fallback(failedThreadId);
      if (existing === null) return;
      const skipped = existing.skipped.includes(reason)
        ? existing.skipped
        : [...existing.skipped, reason];
      db.prepare(
        "UPDATE fallbacks SET to_rung = NULL, to_label = NULL, skipped = ? WHERE failed_thread_id = ?",
      ).run(JSON.stringify(skipped), failedThreadId);
    },
    setFallbackArchived(failedThreadId: string): void {
      db.prepare("UPDATE fallbacks SET archived = 1 WHERE failed_thread_id = ?").run(
        failedThreadId,
      );
    },
    setFallbackWoke(failedThreadId: string, at: number): void {
      db.prepare("UPDATE fallbacks SET woke_at = ? WHERE failed_thread_id = ?").run(
        at,
        failedThreadId,
      );
    },

    routine(id: string): Routine | null {
      const row = selectRoutine.get(id.trim().toLowerCase());
      return row === undefined ? null : toRoutine(row);
    },
    /** A Captain's routine by id or by name, case-insensitive. */
    findRoutine(captainId: string, address: string): Routine | null {
      const wanted = address.trim();
      const row =
        db
          .prepare<[string, string], RoutineRecord>(
            "SELECT * FROM routines WHERE captain_id = ? AND id = ?",
          )
          .get(captainId, wanted.toLowerCase()) ??
        db
          .prepare<[string, string], RoutineRecord>(
            "SELECT * FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE",
          )
          .get(captainId, wanted);
      return row === undefined ? null : toRoutine(row);
    },
    /** A Captain's routines in the order they were made. */
    routinesOf(captainId: string): Routine[] {
      return db
        .prepare<[string], RoutineRecord>(
          "SELECT * FROM routines WHERE captain_id = ? ORDER BY seq",
        )
        .all(captainId)
        .map(toRoutine);
    },
    allRoutines(): Routine[] {
      return db
        .prepare<[], RoutineRecord>("SELECT * FROM routines ORDER BY seq")
        .all()
        .map(toRoutine);
    },
    /**
     * Insert a routine under the next id, `r1`, `r2`, …, with no automation
     * yet. Refuses past `ROUTINES_PER_CAPTAIN` or on a name the Captain uses.
     */
    createRoutine(fields: RoutineFields & { captainId: string; at: number }): Routine {
      return db.transaction(() => {
        const blockers: Blocker[] = [];
        const { count } = db
          .prepare<[string], { count: number }>(
            "SELECT COUNT(*) AS count FROM routines WHERE captain_id = ?",
          )
          .get(fields.captainId) ?? { count: 0 };
        if (count >= ROUTINES_PER_CAPTAIN) {
          blockers.push({
            reason: `a Captain has at most ${ROUTINES_PER_CAPTAIN} routines`,
            fix: "bb captain routine remove <id> first",
          });
        }
        nameBlocker(fields.captainId, fields.name, null, blockers);
        if (blockers.length > 0) throw new Refusal(blockers);
        const { seq } = db
          .prepare<[], { seq: number | null }>(
            "SELECT seq FROM sqlite_sequence WHERE name = 'routines'",
          )
          .get() ?? { seq: null };
        const next = (seq ?? 0) + 1;
        const id = `r${next}`;
        db.prepare(
          `INSERT INTO routines
             (seq, id, captain_id, name, instruction, schedule, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          next,
          id,
          fields.captainId,
          fields.name,
          fields.instruction,
          JSON.stringify(fields.schedule),
          fields.at,
          fields.at,
        );
        return toRoutine(selectRoutine.get(id) as RoutineRecord);
      })();
    },
    /** Change a routine's fields or automation; refuses a name another routine uses. */
    updateRoutine(
      id: string,
      patch: Partial<RoutineFields> & { automationId?: string | null },
      at: number,
    ): Routine {
      return db.transaction(() => {
        const row = selectRoutine.get(id);
        if (row === undefined)
          throw new Refusal([{ reason: `no routine ${id}`, fix: "bb captain routine list" }]);
        const current = toRoutine(row);
        if (patch.name !== undefined) {
          const blockers: Blocker[] = [];
          nameBlocker(current.captainId, patch.name, id, blockers);
          if (blockers.length > 0) throw new Refusal(blockers);
        }
        const next = { ...current, ...patch };
        db.prepare(
          `UPDATE routines SET name = ?, instruction = ?, schedule = ?, automation_id = ?,
             updated_at = ? WHERE id = ?`,
        ).run(
          next.name,
          next.instruction,
          JSON.stringify(next.schedule),
          next.automationId,
          at,
          id,
        );
        return toRoutine(selectRoutine.get(id) as RoutineRecord);
      })();
    },
    /** Delete a routine and its runs. */
    deleteRoutine(id: string): void {
      db.transaction(() => {
        db.prepare("DELETE FROM routine_runs WHERE routine_id = ?").run(id);
        db.prepare("DELETE FROM routine_tests WHERE routine_id = ?").run(id);
        db.prepare("DELETE FROM routine_cleanup WHERE kind = 'repair' AND routine_id = ?").run(id);
        db.prepare("DELETE FROM routines WHERE id = ?").run(id);
      })();
    },
    /** Record one delivery, keeping the newest `ROUTINE_RUNS_KEPT` per routine. */
    recordRoutineRun(run: Omit<RoutineRun, "id">, trackSchedule = true): RoutineRun {
      return db.transaction(() => {
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO routine_runs (routine_id, trigger, status, reason, at, automation_run_id)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            run.routineId,
            run.trigger,
            run.status,
            run.reason,
            run.at,
            run.automationRunId ?? null,
          );
        if (run.trigger === "schedule" && trackSchedule) {
          const delivered = run.status === "sent" || run.status === "queued";
          db.prepare(
            `UPDATE routines SET fired_at = MAX(COALESCE(fired_at, 0), ?),
               delivered_at = CASE WHEN ? THEN MAX(COALESCE(delivered_at, 0), ?) ELSE delivered_at END
             WHERE id = ?`,
          ).run(run.at, delivered ? 1 : 0, run.at, run.routineId);
        }
        db.prepare(
          `DELETE FROM routine_runs WHERE routine_id = ? AND id NOT IN (
             SELECT id FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?)`,
        ).run(run.routineId, run.routineId, ROUTINE_RUNS_KEPT);
        return { ...run, id: Number(lastInsertRowid) };
      })();
    },
    /** A routine's runs, newest fire first. */
    routineRuns(routineId: string, limit: number = ROUTINE_RUNS_KEPT): RoutineRun[] {
      return db
        .prepare<[string, number], RoutineRunRecord>(
          "SELECT * FROM routine_runs WHERE routine_id = ? ORDER BY at DESC, id DESC LIMIT ?",
        )
        .all(routineId, limit)
        .map(toRoutineRun);
    },

    /** Look up a Test by Automations ID within the routine's retained history. */
    routineTestResult(routineId: string, runId: string): RoutineRun | null {
      const row = db
        .prepare<[string, string], RoutineRunRecord>(
          `SELECT * FROM routine_runs WHERE routine_id = ? AND automation_run_id = ?
           AND trigger = 'test' ORDER BY at DESC, id DESC LIMIT 1`,
        )
        .get(routineId, runId);
      return row === undefined ? null : toRoutineRun(row);
    },

    /** A test run Captain started, so its fire is told apart from a scheduled one. */
    addTestRun(runId: string, routineId: string, at: number): void {
      db.prepare(
        "INSERT INTO routine_tests (run_id, routine_id, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      ).run(runId, routineId, at);
    },
    /** Claim a test run once; also drops claims older than `staleBefore`. */
    takeTestRun(runId: string, staleBefore: number): boolean {
      return db.transaction(() => {
        const taken = db.prepare("DELETE FROM routine_tests WHERE run_id = ?").run(runId).changes;
        db.prepare("DELETE FROM routine_tests WHERE at < ?").run(staleBefore);
        return taken === 1;
      })();
    },

    /** Queue Automations work to retry; a second add of the same key keeps one row. */
    addCleanup(
      cleanup:
        | { kind: "delete"; projectId: string; automationId: string; routineId: string }
        | { kind: "repair"; routineId: string },
      error: string,
      at: number,
    ): string {
      const key =
        cleanup.kind === "delete"
          ? `delete:${cleanup.automationId}`
          : `repair:${cleanup.routineId}`;
      db.prepare(
        `INSERT INTO routine_cleanup (key, kind, project_id, automation_id, routine_id, last_error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (key) DO UPDATE SET last_error = excluded.last_error`,
      ).run(
        key,
        cleanup.kind,
        cleanup.kind === "delete" ? cleanup.projectId : null,
        cleanup.kind === "delete" ? cleanup.automationId : null,
        cleanup.routineId,
        error,
        at,
      );
      return key;
    },
    /**
     * Retire a routine: record the intent to delete its automation and delete
     * the routine in one transaction, so an interruption leaves either both
     * or neither. Returns the cleanup key, or null with no automation.
     */
    retireRoutine(
      routineId: string,
      deletion: { projectId: string; automationId: string } | null,
      at: number,
    ): string | null {
      return db.transaction(() => {
        const key =
          deletion === null
            ? null
            : this.addCleanup({ kind: "delete", ...deletion, routineId }, "pending", at);
        this.deleteRoutine(routineId);
        return key;
      })();
    },
    /** Whether a delete of this routine's automation is pending: no repair may remake it. */
    /** Whether a delete of this routine's automation is still queued; repair must not undo it. */
    deletePending(routineId: string, automationId: string): boolean {
      return (
        db
          .prepare<[string, string], { n: number }>(
            "SELECT COUNT(*) AS n FROM routine_cleanup WHERE kind = 'delete' AND routine_id = ? AND automation_id = ?",
          )
          .get(routineId, automationId)?.n !== 0
      );
    },
    cleanups(): Cleanup[] {
      return db
        .prepare<[], CleanupRecord>("SELECT * FROM routine_cleanup ORDER BY created_at, key")
        .all()
        .map(toCleanup);
    },
    removeCleanup(key: string): void {
      db.prepare("DELETE FROM routine_cleanup WHERE key = ?").run(key);
    },
    setCleanupError(key: string, error: string): void {
      db.prepare("UPDATE routine_cleanup SET last_error = ? WHERE key = ?").run(error, key);
    },
    /** The Captain's own icon; the default glyph when it has none. */
    captainIcon(threadId: string): CaptainIcon {
      const row = selectIcon.get(threadId);
      if (row === undefined) return { kind: "default" };
      const icon =
        row.kind === "icon" ? { kind: "icon", name: row.value } : { kind: "image", src: row.value };
      // A row an earlier build stored, such as an SVG, reads as no icon: never a failed read.
      const parsed = captainIconSchema.safeParse(icon);
      return parsed.success ? parsed.data : { kind: "default" };
    },
    /** Set the Captain's icon; null goes back to the default glyph. */
    setCaptainIcon(threadId: string, icon: IconChoice, at: number): void {
      if (icon === null) {
        db.prepare("DELETE FROM captain_icons WHERE thread_id = ?").run(threadId);
        return;
      }
      db.prepare(
        `INSERT INTO captain_icons (thread_id, kind, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (thread_id) DO UPDATE SET kind = excluded.kind, value = excluded.value,
           updated_at = excluded.updated_at`,
      ).run(threadId, icon.kind, icon.kind === "icon" ? icon.name : icon.src, at);
    },
  };

  function nameBlocker(
    captainId: string,
    name: string,
    exceptId: string | null,
    blockers: Blocker[],
  ): void {
    const taken = db
      .prepare<[string, string], { id: string }>(
        "SELECT id FROM routines WHERE captain_id = ? AND name = ? COLLATE NOCASE",
      )
      .get(captainId, name);
    if (taken !== undefined && taken.id !== exceptId) {
      blockers.push({
        reason: `routine ${taken.id} is already named ${JSON.stringify(name)}`,
        fix: "pick another --name, or update that routine",
      });
    }
  }

  function putRepo(captainId: string, repo: Repo): void {
    db.prepare(
      `INSERT INTO captain_repos (captain_id, bb_project_id, tasks_project_key) VALUES (?, ?, ?)
       ON CONFLICT (captain_id, bb_project_id) DO UPDATE SET tasks_project_key = excluded.tasks_project_key`,
    ).run(captainId, repo.bbProjectId, repo.tasksProjectKey);
  }
}
