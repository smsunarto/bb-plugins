import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeIssueThreadSql } from "./issue-thread-status.ts";
import { addActionColumns } from "./action.ts";

export type Database = ReturnType<BbPluginApi["storage"]["database"]>;

const FALLBACK_RECHECK_MIGRATION = "CREATE TABLE fallback_hold_recheck_owed (owed INTEGER)";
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
  // `mirror_abandoned_at` is when Tasks refused a verdict's copy for good (its
  // task gone, or input it never takes); the copy is no longer owed, until the
  // verdict on that task and field is recorded again, which clears it.
  `ALTER TABLE issue_verdicts ADD COLUMN mirror_abandoned_at INTEGER;
   DROP INDEX issue_verdicts_unmirrored;
   CREATE INDEX issue_verdicts_unmirrored ON issue_verdicts (recorded_at)
   WHERE mirrored_at IS NULL AND mirror_abandoned_at IS NULL`,
  // BBP-231: before it, a hold check stamped `held_checked_at` on a released
  // blocked hold whose Blocked wake was unsent, so that hold was never read
  // again. This marker asks `ensureUnnumberedTables`, which owns the
  // `held_*` columns, to clear those stamps once and drop it.
  FALLBACK_RECHECK_MIGRATION,
  // BBP-292: a Captain started in its own bb project (`own_project` 1) gets its
  // Drive and repos as that project's folders; a Captain in the shared
  // "Captains" project keeps 0, and nothing adds folders there.
  "ALTER TABLE captains ADD COLUMN own_project INTEGER NOT NULL DEFAULT 0",
  // The folder `repo add` put on the Captain's project for this repo, and the
  // project source it was added to, so `repo remove` removes that path even
  // after the checkout moved or the project gained a source on another machine.
  "ALTER TABLE captain_repos ADD COLUMN folder_path TEXT",
  "ALTER TABLE captain_repos ADD COLUMN folder_source_id TEXT",
  // BBP-309: when the user hid a Captain from the sidebar's main Captains list
  // into its Shelved group; null while it shows. Hiding changes nothing else.
  "ALTER TABLE captains ADD COLUMN hidden_at INTEGER",
  // One atomic revision for both global roles and the pre-import snapshot.
  `CREATE TABLE role_execution (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    settings TEXT NOT NULL,
    imported_at INTEGER,
    snapshot TEXT,
    CHECK ((imported_at IS NULL) = (snapshot IS NULL))
  )`,
  // The SDK commits each migration with its hash. Copy explicit rowids including gaps.
  `CREATE TABLE captain_repos_native (
    captain_id TEXT NOT NULL REFERENCES captains(thread_id),
    bb_project_id TEXT NOT NULL,
    tasks_project_key TEXT,
    folder_path TEXT,
    folder_source_id TEXT,
    linear_organization_id TEXT,
    linear_team_id TEXT,
    linear_team_key TEXT,
    PRIMARY KEY (captain_id, bb_project_id),
    CHECK ((linear_organization_id IS NULL AND linear_team_id IS NULL AND linear_team_key IS NULL)
        OR (linear_organization_id IS NOT NULL AND linear_team_id IS NOT NULL AND linear_team_key IS NOT NULL))
  );
  INSERT INTO captain_repos_native (rowid,captain_id,bb_project_id,tasks_project_key,folder_path,folder_source_id)
    SELECT rowid,captain_id,bb_project_id,tasks_project_key,folder_path,folder_source_id FROM captain_repos;
  DROP TABLE captain_repos;
  ALTER TABLE captain_repos_native RENAME TO captain_repos;
  CREATE UNIQUE INDEX captain_bound_team ON captain_repos(captain_id,linear_organization_id,linear_team_id)
    WHERE linear_team_id IS NOT NULL`,
  // 56. Preserve legacy identities while allowing independent native writes.
  `CREATE TABLE task_owners_new (
    captain_id TEXT NOT NULL,
    task_id TEXT,
    task_key TEXT,
    source TEXT NOT NULL CHECK (source IN ('created', 'dispatched', 'claimed', 'inferred')),
    recorded_at INTEGER NOT NULL,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
INSERT INTO task_owners_new (rowid, captain_id, task_id, task_key, source, recorded_at) SELECT rowid, captain_id, task_id, task_key, source, recorded_at FROM task_owners;
 DROP TABLE task_owners;
 ALTER TABLE task_owners_new RENAME TO task_owners;
CREATE UNIQUE INDEX task_owners_task_id ON task_owners (captain_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX task_owners_linear_issue_id ON task_owners (captain_id, linear_issue_id) WHERE linear_issue_id IS NOT NULL;
CREATE TABLE issue_threads_new (
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT,
    task_key TEXT,
    captain_id TEXT,
    role TEXT,
    rung INTEGER,
    preset_name TEXT,
    live_status TEXT,
    source TEXT NOT NULL,
    attached_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
INSERT INTO issue_threads_new (rowid, thread_id, task_id, task_key, captain_id, role, rung, preset_name, live_status, source, attached_at, updated_at) SELECT rowid, thread_id, task_id, task_key, captain_id, role, rung, preset_name, live_status, source, attached_at, updated_at FROM issue_threads;
 DROP TABLE issue_threads;
 ALTER TABLE issue_threads_new RENAME TO issue_threads;
CREATE UNIQUE INDEX issue_threads_task_id ON issue_threads (thread_id, task_id) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX issue_threads_linear_issue_id ON issue_threads (thread_id, linear_issue_id) WHERE linear_issue_id IS NOT NULL;
CREATE INDEX issue_threads_by_task ON issue_threads (task_id);
CREATE INDEX issue_threads_by_task_native ON issue_threads (linear_issue_id);
CREATE INDEX issue_threads_by_thread ON issue_threads (thread_id, attached_at);
CREATE TABLE issue_verdicts_new (
    task_id TEXT,
    task_key TEXT,
    field TEXT NOT NULL,
    value TEXT NOT NULL,
    head TEXT,
    written_at TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    mirrored_at INTEGER, mirror_abandoned_at INTEGER,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
INSERT INTO issue_verdicts_new (rowid, task_id, task_key, field, value, head, written_at, recorded_at, mirrored_at, mirror_abandoned_at) SELECT rowid, task_id, task_key, field, value, head, written_at, recorded_at, mirrored_at, mirror_abandoned_at FROM issue_verdicts;
 DROP TABLE issue_verdicts;
 ALTER TABLE issue_verdicts_new RENAME TO issue_verdicts;
CREATE UNIQUE INDEX issue_verdicts_task_id ON issue_verdicts (task_id, field) WHERE task_id IS NOT NULL;
CREATE UNIQUE INDEX issue_verdicts_linear_issue_id ON issue_verdicts (linear_issue_id, field) WHERE linear_issue_id IS NOT NULL;
CREATE INDEX issue_verdicts_unmirrored ON issue_verdicts (recorded_at)
   WHERE mirrored_at IS NULL AND mirror_abandoned_at IS NULL;
CREATE TABLE report_sequence AS SELECT seq FROM sqlite_sequence WHERE name='crew_reports';
CREATE TABLE crew_reports_new (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL CHECK (thread_id GLOB 'thr_*'),
    task_id TEXT,
    task_key TEXT,
    comment_id TEXT UNIQUE,
    first_line TEXT,
    notify INTEGER NOT NULL CHECK (notify IN (0, 1)),
    created_at INTEGER NOT NULL,
    delivery_state TEXT,
    delivery_reason TEXT,
    delivery_updated_at INTEGER
  , captain_id TEXT, wake_text TEXT, delivery_attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER,
    linear_issue_id TEXT, linear_issue_key TEXT, excluded_archive_locator TEXT, linear_comment_id TEXT UNIQUE, CHECK (task_id IS NOT NULL OR linear_issue_id IS NOT NULL)
  );
INSERT INTO crew_reports_new (id, thread_id, task_id, task_key, comment_id, first_line, notify, created_at, delivery_state, delivery_reason, delivery_updated_at, captain_id, wake_text, delivery_attempts, next_attempt_at) SELECT id, thread_id, task_id, task_key, comment_id, first_line, notify, created_at, delivery_state, delivery_reason, delivery_updated_at, captain_id, wake_text, delivery_attempts, next_attempt_at FROM crew_reports;
 DROP TABLE crew_reports;
 ALTER TABLE crew_reports_new RENAME TO crew_reports;
UPDATE sqlite_sequence SET seq=MAX(seq,COALESCE((SELECT seq FROM report_sequence),0)) WHERE name='crew_reports'; DROP TABLE report_sequence;
CREATE INDEX crew_reports_by_thread ON crew_reports (thread_id, notify, task_id, created_at);
CREATE INDEX crew_reports_by_thread_native ON crew_reports (thread_id, notify, linear_issue_id, created_at);
CREATE INDEX crew_reports_unread ON crew_reports (first_line, id)
   WHERE first_line IS NULL AND comment_id IS NOT NULL;
CREATE INDEX crew_reports_due ON crew_reports (next_attempt_at, id);
CREATE INDEX crew_reports_by_task ON crew_reports (task_id, created_at, id);
CREATE INDEX crew_reports_by_task_native ON crew_reports (linear_issue_id, created_at, id);

 ALTER TABLE asks ADD COLUMN linear_issue_id TEXT;
 ALTER TABLE asks ADD COLUMN linear_issue_key TEXT;
 ALTER TABLE asks ADD COLUMN excluded_archive_locator TEXT;
 ALTER TABLE notices ADD COLUMN linear_issue_id TEXT;
 ALTER TABLE notices ADD COLUMN linear_issue_key TEXT;
 ALTER TABLE notices ADD COLUMN linear_comment_id TEXT;
 ALTER TABLE notices ADD COLUMN excluded_archive_locator TEXT;
 CREATE INDEX native_notice ON notices(linear_comment_id);
 CREATE TABLE migration_manifest(version INTEGER PRIMARY KEY CHECK(version=1), body TEXT NOT NULL);
 CREATE TABLE migration_checkpoints(version INTEGER PRIMARY KEY CHECK(version=1), digest TEXT NOT NULL, audit TEXT NOT NULL);`,
  // 57. Native write journal and original evidence.
  `CREATE TABLE write_intents (
 operation_id TEXT PRIMARY KEY, logical_key TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('create_task','adopt_task','comment_asked','comment_answered','comment_superseded','comment_verdict','comment_done','comment_canceled','comment_report','comment_milestone')),
 captain_id TEXT NOT NULL, organization_id TEXT NOT NULL, team_id TEXT NOT NULL, issue_id TEXT,
 sender_thread_id TEXT NOT NULL, sender_role TEXT, author_name TEXT NOT NULL,
 payload_fingerprint TEXT NOT NULL, payload_json TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','committed','quarantined','abandoned')),
 quarantine_reason TEXT, warning TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
 CREATE UNIQUE INDEX write_intents_active_logical ON write_intents(logical_key) WHERE status IN ('pending','quarantined');
 CREATE INDEX write_intents_committed ON write_intents(logical_key) WHERE status='committed';
 CREATE INDEX write_intents_captain ON write_intents(captain_id,status,created_at);
 CREATE TABLE captain_comments (
 comment_id TEXT PRIMARY KEY, captain_id TEXT NOT NULL, organization_id TEXT NOT NULL, team_id TEXT NOT NULL,
 issue_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('asked','answered','superseded','verdict','done','canceled')),
 thread_id TEXT NOT NULL, author_name TEXT NOT NULL, first_line TEXT NOT NULL,
 verdict_field TEXT, verdict_value TEXT, verdict_head TEXT, created_at INTEGER NOT NULL);
 CREATE INDEX captain_comments_issue ON captain_comments(organization_id,team_id,issue_id,created_at);
 ALTER TABLE crew_reports ADD COLUMN author_name TEXT;
 ALTER TABLE crew_reports ADD COLUMN role TEXT;
 ALTER TABLE crew_reports ADD COLUMN organization_id TEXT;
 ALTER TABLE crew_reports ADD COLUMN team_id TEXT;`,
];

const ASK_ANSWERER_SLOT = MIGRATIONS.indexOf(ASK_ANSWERER_MIGRATION);
const ROUTINE_RUN_ID_HASH = createHash("sha256").update(ROUTINE_RUN_MIGRATIONS[0]).digest("hex");

export function migrationsFor(db: Database): string[] {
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

/** The `asks.kind` CHECK as the numbered migration wrote it, and as `plan` asks need it. */
const ASK_KIND_CHECK_BEFORE = "kind IN ('decision', 'ship', 'access', 'improve')";
const ASK_KIND_CHECK = "kind IN ('decision', 'ship', 'access', 'improve', 'plan')";

/**
 * Let `asks.kind` hold `plan` (BBP-268). SQLite cannot change a CHECK in
 * place, so this rebuilds the table from its own stored definition, which
 * includes every column added since, with only the CHECK widened, and copies
 * each row with its rowid. One transaction; a table already widened is left
 * alone. Throws when the stored definition has neither CHECK, rather than
 * guess at a table it does not know.
 */
export function widenAskKinds(db: Database): void {
  const table = db
    .prepare<[], { sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'asks'",
    )
    .get();
  // A table already widened, or one with no kind CHECK at all, takes `plan` as it is.
  if (
    table === undefined ||
    table.sql.includes(ASK_KIND_CHECK) ||
    !/\bkind IN \(/u.test(table.sql)
  ) {
    return;
  }
  if (!table.sql.includes(ASK_KIND_CHECK_BEFORE)) {
    throw new Error("asks has an unknown kind CHECK; cannot add the plan kind");
  }
  const widened = table.sql
    .replace(/^CREATE TABLE\s+"?asks"?/u, "CREATE TABLE asks_widened")
    .replace(ASK_KIND_CHECK_BEFORE, ASK_KIND_CHECK);
  const columns = db
    .prepare<[], { name: string }>("PRAGMA table_info(asks)")
    .all()
    .map(({ name }) => `"${name}"`)
    .join(", ");
  const indexes = db
    .prepare<[], { sql: string }>(
      "SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'asks' AND sql IS NOT NULL",
    )
    .all();
  db.transaction(() => {
    db.exec(widened);
    db.exec(
      `INSERT INTO asks_widened (rowid, ${columns}) SELECT rowid, ${columns} FROM asks ORDER BY rowid`,
    );
    db.exec("DROP TABLE asks");
    db.exec("ALTER TABLE asks_widened RENAME TO asks");
    for (const index of indexes) db.exec(index.sql);
  })();
}

export const IN_IDS = "IN (SELECT value FROM json_each(?))";

/** Ids as one JSON parameter for `IN (SELECT value FROM json_each(?))`: one statement for any count. */
export const idList = (ids: readonly string[]): string => JSON.stringify([...new Set(ids)]);

/** Add missing columns to an existing table; returns the resulting column-name set (empty if absent). */
export function ensureColumns(
  db: Database,
  table: string,
  columns: readonly string[],
): Set<string> {
  const existing = new Set(
    db
      .prepare<[], { name: string }>(`PRAGMA table_info(${table})`)
      .all()
      .map(({ name }) => name),
  );
  if (existing.size === 0) return existing;
  for (const spec of columns) {
    const name = spec.split(" ")[0] as string;
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${spec}`);
      existing.add(name);
    }
  }
  return existing;
}

export function ensureUnnumberedTables(db: Database): void {
  if (ensureColumns(db, "issue_threads", ["bb_project_id TEXT"]).has("live_status")) {
    db.exec(
      `CREATE INDEX IF NOT EXISTS issue_threads_active ON issue_threads (thread_id) WHERE ${activeIssueThreadSql}`,
    );
  }
  db.exec(`CREATE TABLE IF NOT EXISTS pending_adoptions (
    thread_id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    task_key TEXT NOT NULL,
    task_id TEXT
  )`);
  ensureColumns(db, "pending_adoptions", ["task_id TEXT"]);
  addActionColumns(db, "asks");
  ensureColumns(db, "asks", ["option_details TEXT"]);
  widenAskKinds(db);
  const askNames = ensureColumns(db, "asks", [
    "feedback TEXT",
    "steps TEXT",
    "step_progress TEXT",
    "dismissed_at INTEGER",
  ]);
  if (askNames.has("captain_id") && askNames.has("answer")) {
    db.exec(`CREATE INDEX IF NOT EXISTS asks_open_steps ON asks (captain_id, asked_at)
      WHERE answer IS NULL AND steps IS NOT NULL`);
  }
  if (askNames.has("captain_id") && askNames.has("kind") && askNames.has("task_key")) {
    db.exec(`CREATE INDEX IF NOT EXISTS asks_dismissed
      ON asks (captain_id, kind, task_key, dismissed_at) WHERE dismissed_at IS NOT NULL`);
  }
  ensureColumns(db, "notices", ["dismissed_at INTEGER"]);
  ensureColumns(db, "routines", ["default_key TEXT", "seeded_hash TEXT"]);
  ensureColumns(db, "fallbacks", [
    "bb_project_id TEXT",
    "held_seq INTEGER",
    "held_checked_at INTEGER",
    "hold_released INTEGER NOT NULL DEFAULT 0",
  ]);
  for (const table of ["fallbacks", "pending_adoptions"]) {
    const sql = db
      .prepare<[string], { sql: string }>("SELECT sql FROM sqlite_master WHERE name=?")
      .get(table)?.sql;
    if (!sql || sql.includes("linear_issue_id")) continue;
    db.transaction(() => {
      const widened = sql
        .replace(table, table + "_new")
        .replace(/(task_key|task_id) TEXT NOT NULL/giu, "$1 TEXT");
      db.exec(widened);
      db.exec(`INSERT INTO ${table}_new SELECT * FROM ${table};
        DROP TABLE ${table}; ALTER TABLE ${table}_new RENAME TO ${table}`);
      ensureColumns(db, table, [
        "linear_issue_id TEXT",
        "linear_issue_key TEXT",
        "excluded_archive_locator TEXT",
      ]);
    })();
  }
  if (askNames.has("linear_issue_id"))
    db.exec(`CREATE INDEX IF NOT EXISTS asks_dismissed_native ON asks(captain_id,kind,linear_issue_id,dismissed_at) WHERE dismissed_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS asks_native ON asks(linear_issue_id,answer)`);
  // Once, after the BBP-231 marker: a released blocked hold, its wake sent or
  // not, is read again on the next pass, at one events read per hold.
  const recheckOwed = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fallback_hold_recheck_owed'",
    )
    .get();
  if (recheckOwed !== undefined) {
    db.transaction(() => {
      db.exec(`UPDATE fallbacks SET held_checked_at = NULL
        WHERE held_seq IS NOT NULL AND hold_released = 1 AND to_rung IS NULL`);
      db.exec("DROP TABLE fallback_hold_recheck_owed");
    })();
  }
  db.exec(`CREATE TABLE IF NOT EXISTS agy_idle_judged (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    seen_updated_at INTEGER NOT NULL,
    floor_seq INTEGER
  )`);
  const hadAttachedAt = db
    .prepare<[], { name: string }>("PRAGMA table_info(crew_roles)")
    .all()
    .some(({ name }) => name === "attached_at");
  if (!hadAttachedAt && ensureColumns(db, "crew_roles", ["attached_at INTEGER"]).size > 0) {
    db.exec(
      "UPDATE crew_roles SET attached_at = COALESCE(report_due_since, 1) WHERE attached_at IS NULL",
    );
  }
}
