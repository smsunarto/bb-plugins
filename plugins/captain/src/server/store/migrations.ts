import { createHash } from "node:crypto";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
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
  // `migrated_to` is the Captain `bb captain migrate` recreated this one as,
  // set on the archived row so crew still under it reach their new Captain.
  "ALTER TABLE captains ADD COLUMN own_project INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE captains ADD COLUMN migrated_to TEXT",
  // The folder `repo add` put on the Captain's project for this repo, and the
  // project source it was added to, so `repo remove` removes that path even
  // after the checkout moved or the project gained a source on another machine.
  "ALTER TABLE captain_repos ADD COLUMN folder_path TEXT",
  "ALTER TABLE captain_repos ADD COLUMN folder_source_id TEXT",
  // One `bb captain migrate` run per old Captain, held from before it reads
  // anything until the hand-off is done. `token` names the run holding it;
  // `running` is rolled back on failure, `committed` repeats only the hand-off.
  `CREATE TABLE captain_migrations (
    old_id TEXT PRIMARY KEY CHECK (old_id GLOB 'thr_*'),
    token TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('running', 'rollback-failed', 'committed', 'done')),
    new_id TEXT,
    project_id TEXT,
    project_path TEXT,
    started_at INTEGER NOT NULL,
    committed_at INTEGER,
    finished_at INTEGER,
    first_message_sent_at INTEGER,
    failed_step TEXT,
    last_error TEXT
  )`,
  // The fence: each old routine automation migrate disabled, whether it was
  // on, and the disabled copy made in the new project (null when none was).
  `CREATE TABLE captain_migration_routines (
    old_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    old_automation_id TEXT NOT NULL,
    was_enabled INTEGER NOT NULL CHECK (was_enabled IN (0, 1)),
    new_automation_id TEXT,
    PRIMARY KEY (old_id, routine_id)
  )`,
  // The new thread's first message settings (model, effort, permission mode,
  // tier) as its spawn queued them, kept when migrate deletes that row: bb
  // refuses a later send to a thread that never ran a turn without a model.
  "ALTER TABLE captain_migrations ADD COLUMN first_message TEXT",
  // Round 2: the hand-off steps finished, as a JSON list, so a rerun resumes at
  // the failed one; and the old Captain's routines (ids and revisions) as the
  // fence saw them, which the commit compares.
  "ALTER TABLE captain_migrations ADD COLUMN steps_done TEXT",
  "ALTER TABLE captain_migrations ADD COLUMN routines_stamp TEXT",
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

export function ensureUnnumberedTables(db: Database): void {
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
  // An access ask's direct action (BBP-210); see `addActionColumns`.
  addActionColumns(db, "asks");
  const askColumns = db.prepare<[], { name: string }>("PRAGMA table_info(asks)").all();
  // `bb captain ask --option "Label | detail"`: each option's explanation, as JSON aligned with options.
  if (askColumns.length > 0 && !askColumns.some(({ name }) => name === "option_details")) {
    db.exec("ALTER TABLE asks ADD COLUMN option_details TEXT");
  }
  widenAskKinds(db);
  // A plan ask's Request changes text, written with its answer (BBP-268).
  if (askColumns.length > 0 && !askColumns.some(({ name }) => name === "feedback")) {
    db.exec("ALTER TABLE asks ADD COLUMN feedback TEXT");
  }
  addStepsColumns(db, askColumns);
  addDismissColumns(db, askColumns);
  // A fallback opened from an idle agy quota turn holds its thread as failed:
  // `held_seq` is that turn's `turn/completed` seq. `hold_released` is set once
  // the thread runs again (a later `turn/started`, or `thread.active`); a
  // blocked row is closed only after a later `turn/completed` and its sent
  // wake. `held_checked_at` is the thread `updatedAt` the last check read at.
  const fallbackColumns = db.prepare<[], { name: string }>("PRAGMA table_info(fallbacks)").all();
  const fallbackAdds = {
    held_seq: "INTEGER",
    held_checked_at: "INTEGER",
    hold_released: "INTEGER NOT NULL DEFAULT 0",
  };
  for (const [column, type] of Object.entries(fallbackAdds)) {
    if (fallbackColumns.length > 0 && !fallbackColumns.some(({ name }) => name === column)) {
      db.exec(`ALTER TABLE fallbacks ADD COLUMN ${column} ${type}`);
    }
  }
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
  // One row per idle agy crew thread: the `updatedAt` it was last judged not a
  // quota turn at, so a pass reads it again only after a change, and the
  // highest turn seq a closed fallback already answered, never judged again.
  db.exec(`CREATE TABLE IF NOT EXISTS agy_idle_judged (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    seen_updated_at INTEGER NOT NULL,
    floor_seq INTEGER
  )`);
  const crewColumns = db.prepare<[], { name: string }>("PRAGMA table_info(crew_roles)").all();
  if (!crewColumns.some(({ name }) => name === "attached_at")) {
    db.exec("ALTER TABLE crew_roles ADD COLUMN attached_at INTEGER");
    // Pre-existing crew rows were already attached before this column existed.
    db.exec(
      "UPDATE crew_roles SET attached_at = COALESCE(report_due_since, 1) WHERE attached_at IS NULL",
    );
  }
}

/**
 * `bb captain ask --steps-file` (BBP-269): the steps as JSON and the user's
 * progress through them, which holds outcomes and bindings only, never a
 * secret value; and the index the crew read finds open steps asks by.
 */
function addStepsColumns(db: Database, askColumns: readonly { name: string }[]): void {
  if (askColumns.length === 0) return;
  const names = new Set(askColumns.map(({ name }) => name));
  for (const column of ["steps", "step_progress"]) {
    if (!names.has(column)) db.exec(`ALTER TABLE asks ADD COLUMN ${column} TEXT`);
  }
  if (!names.has("captain_id") || !names.has("answer")) return;
  // Found without scanning answered history: queries name both terms of the WHERE.
  db.exec(`CREATE INDEX IF NOT EXISTS asks_open_steps ON asks (captain_id, asked_at)
    WHERE answer IS NULL AND steps IS NOT NULL`);
}

/**
 * The banner's Dismiss (BBP-281): when the user dismissed an ask, and when a
 * row with no ask (a crew interaction, a health row) was dismissed.
 */
function addDismissColumns(db: Database, askColumns: readonly { name: string }[]): void {
  const askNames = new Set(askColumns.map(({ name }) => name));
  if (askNames.size > 0 && !askNames.has("dismissed_at")) {
    db.exec("ALTER TABLE asks ADD COLUMN dismissed_at INTEGER");
  }
  // A new ask looks for an earlier dismissal of the same question; only dismissed rows are indexed.
  if (["captain_id", "kind", "task_key"].every((name) => askNames.has(name))) {
    db.exec(`CREATE INDEX IF NOT EXISTS asks_dismissed
      ON asks (captain_id, kind, task_key, dismissed_at) WHERE dismissed_at IS NOT NULL`);
  }
  const noticeColumns = db.prepare<[], { name: string }>("PRAGMA table_info(notices)").all();
  if (noticeColumns.length === 0) return;
  const names = new Set(noticeColumns.map(({ name }) => name));
  if (!names.has("dismissed_at")) db.exec("ALTER TABLE notices ADD COLUMN dismissed_at INTEGER");
}
