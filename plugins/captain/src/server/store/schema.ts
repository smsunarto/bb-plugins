import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { migrationsFor } from "./migrations.ts";
import type { Database } from "./sql.ts";
import { adoptStrandedRounds } from "./stranded-rounds.ts";

/**
 * The shape of `captain/data.db`.
 *
 * The numbered statements in `migrations.ts` run first, through bb. They are
 * closed: builds before `STEPS` changed their tables further on every load, by
 * looking at what was there, so two databases with the same ledger can differ.
 * The first step ends that. It brings any of them to the tables below.
 *
 * To change the schema, add a step. Never edit one that shipped.
 */
const STEPS: readonly ((db: Database) => void)[] = [stableCaptainIds];

/** Open the database with its schema up to date. */
export function openDatabase(bb: Pick<BbPluginApi, "storage">): Database {
  const db = bb.storage.database();
  bb.storage.migrate(db, migrationsFor(db));
  db.exec("CREATE TABLE IF NOT EXISTS captain_schema (version INTEGER PRIMARY KEY)");
  const { version } = db
    .prepare<[], { version: number }>(
      "SELECT COALESCE(MAX(version), 0) AS version FROM captain_schema",
    )
    .get()!;
  for (const [i, step] of STEPS.entries())
    if (i >= version)
      withoutForeignKeys(db, () => {
        step(db);
        db.prepare("INSERT INTO captain_schema VALUES (?)").run(i + 1);
      });
  keyThreadRows(db);
  return db;
}

/**
 * Run one step in a transaction that may replace a table others refer to: with
 * foreign keys on, dropping it would delete their rows. The step is undone if
 * it leaves a reference broken that was whole before.
 */
function withoutForeignKeys(db: Database, step: () => void): void {
  const broken = () =>
    db
      .prepare<[], unknown>("PRAGMA foreign_key_check")
      .all()
      .map((row) => JSON.stringify(row));
  const on = db.pragma("foreign_keys", { simple: true });
  db.pragma("foreign_keys = OFF");
  try {
    db.transaction(() => {
      const before = new Set(broken());
      step();
      const added = broken().filter((row) => !before.has(row));
      if (added.length > 0)
        throw new Error(`Captain's data upgrade would break references: ${added.join(", ")}`);
    })();
  } finally {
    db.pragma(`foreign_keys = ${on === 1 ? "ON" : "OFF"}`);
  }
}

type Column = { name: string; type: string };
const columnsOf = (db: Database, table: string): Column[] =>
  db.prepare<[], Column>(`PRAGMA table_info(${table})`).all();

/** Add the columns a table does not have yet; returns the names it added. */
function addColumns(db: Database, table: string, columns: readonly string[]): Set<string> {
  const had = new Set(columnsOf(db, table).map(({ name }) => name));
  const added = new Set<string>();
  for (const column of columns) {
    const name = column.slice(0, column.indexOf(" "));
    if (had.has(name)) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    added.add(name);
  }
  return added;
}

/**
 * Give a table a definition SQLite cannot reach with ALTER TABLE. Every row
 * keeps its rowid and every value; a column, index or trigger this version does
 * not know, such as one a build under test added, is kept too. `values` gives
 * the SQL for a new column's value.
 */
function rebuild(
  db: Database,
  table: string,
  definition: string,
  values: Readonly<Record<string, string>> = {},
): void {
  const attached = db
    .prepare<[string], { sql: string }>(
      "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL",
    )
    .all(table);
  const next = `${table}_next`;
  db.exec(`CREATE TABLE ${next} (${definition})`);
  const old = columnsOf(db, table);
  addColumns(
    db,
    next,
    old.map(({ name, type }) => `${name} ${type}`),
  );
  const names = old.map(({ name }) => name);
  const { changes } = db
    .prepare(
      `INSERT INTO ${next} (${["rowid", ...names, ...Object.keys(values)].join(", ")})
       SELECT ${["rowid", ...names, ...Object.values(values)].join(", ")} FROM ${table} ORDER BY rowid`,
    )
    .run();
  const { rows } = db.prepare<[], { rows: number }>(`SELECT COUNT(*) AS rows FROM ${table}`).get()!;
  if (changes !== rows) throw new Error(`${table}: copied ${changes} of ${rows} rows`);
  db.exec(`DROP TABLE ${table}; ALTER TABLE ${next} RENAME TO ${table}`);
  for (const { sql } of attached) db.exec(sql);
}

/** Every table whose `captain_id` is a Captain's own id. */
export const OWNED_TABLES = [
  "captain_predecessors",
  "captain_repos",
  "crew_roles",
  "asks",
  "notes",
  "last_seen",
  "crew_rules",
  "crew_starts",
  "fallbacks",
  "served_instructions",
  "routines",
  "task_owners",
  "issue_threads",
  "crew_reports",
  "pending_adoptions",
  "write_intents",
  "captain_comments",
  "review_rounds",
  "item_images",
] as const;

/**
 * Key each row that names a Captain by its active thread by the Captain's own
 * id. The first step moves every row this way. After it, there are only those
 * recorded before their Captain had a row, and any that the build before it
 * wrote between the upgrade and its own shutdown.
 */
function keyThreadRows(db: Database): void {
  const idOf = (thread: string) =>
    `(SELECT c.captain_id FROM captains c WHERE c.active_thread_id = ${thread})`;
  db.transaction(() => {
    for (const table of OWNED_TABLES)
      db.exec(`UPDATE OR IGNORE ${table} SET captain_id = ${idOf(`${table}.captain_id`)}
        WHERE captain_id IN (SELECT active_thread_id FROM captains)`);
    // Notices name their Captain in the middle of the key: `health:thr_a:12`.
    for (const kind of ["health:", "default-routine:"]) {
      const rest = `substr(key, ${kind.length + 1})`;
      const thread = `substr(${rest}, 1, instr(${rest}, ':') - 1)`;
      db.exec(`UPDATE OR IGNORE notices
        SET key = '${kind}' || ${idOf(thread)} || substr(${rest}, instr(${rest}, ':'))
        WHERE key GLOB '${kind}thr_*:*' AND ${idOf(thread)} IS NOT NULL`);
    }
  })();
}

/** The direct link of an access ask or a blocker, and the task an item is about. */
const ACTION_COLUMNS = [
  "link_url TEXT",
  "link_label TEXT",
  "link_bb_browser INTEGER",
  "browser_session TEXT",
];
const ISSUE_COLUMNS = [
  "linear_issue_id TEXT",
  "linear_issue_key TEXT",
  "excluded_archive_locator TEXT",
];
const OUTCOME_COLUMNS = [
  "outcome_state TEXT NOT NULL DEFAULT 'pending'",
  "outcome_action TEXT",
  "outcome_detail TEXT",
  "outcome_at INTEGER",
  "retried_at INTEGER",
  "retry_confirmed_at INTEGER",
];

/**
 * Step 1. A Captain gets an id of its own, apart from the thread it runs on, so
 * a move to another thread changes one row. `cap_` keeps the two kinds of id
 * from ever being equal: a former thread's id can match no Captain's rows.
 */
function stableCaptainIds(db: Database): void {
  // What these did is now in the store's own transactions.
  for (const trigger of [
    "retire_maintenance_decisions",
    "queue_routine_pauses",
    "clear_routine_pauses",
    "hold_answer_comment",
    "routine_origin",
    "routine_seed",
  ])
    db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
  db.exec(UNNUMBERED_TABLES);
  completeTables(db);

  rebuild(db, "asks", ASKS);
  rebuild(db, "fallbacks", FALLBACKS);
  rebuild(db, "pending_adoptions", PENDING_ADOPTIONS);
  adoptStrandedRounds(db);
  db.exec("ALTER TABLE captains RENAME COLUMN thread_id TO active_thread_id");
  rebuild(db, "captains", CAPTAINS, { captain_id: "'cap_' || substr(active_thread_id, 5)" });
  rebuild(db, "captain_repos", CAPTAIN_REPOS);
  // Its ids are archived threads', which a pause for one must never outlive.
  db.exec("ALTER TABLE held_pauses RENAME COLUMN captain_id TO thread_id");
  // Keyed by the Drive's own thread: a moved Captain starts its new Drive's 3-day grace fresh.
  db.exec("ALTER TABLE drive_purges RENAME COLUMN captain_id TO thread_id");
  keyThreadRows(db);
  db.exec(INDEXES);
}

/** Add what each table lacks, and fill in what older rows never recorded. */
function completeTables(db: Database): void {
  addColumns(db, "issue_threads", ["bb_project_id TEXT"]);
  addColumns(db, "notices", ["dismissed_at INTEGER"]);
  addColumns(db, "review_rounds", ["host_id TEXT", "bb_project_id TEXT"]);
  addColumns(db, "notes", [...ACTION_COLUMNS, ...ISSUE_COLUMNS]);
  addColumns(db, "cutover_recoveries", [
    "after_seq INTEGER NOT NULL DEFAULT -1",
    "prior_queued TEXT NOT NULL DEFAULT '[]'",
  ]);
  // A build that still had local Tasks reads this row. It must never put an install on Linear back.
  db.exec("UPDATE cutover_state SET tasksMode = 'v2', phase = 'applied' WHERE tasksMode <> 'v2'");

  const crew = addColumns(db, "crew_roles", [
    "attached_at INTEGER",
    "obligation_seq INTEGER NOT NULL DEFAULT 1",
  ]);
  if (crew.has("attached_at"))
    db.exec("UPDATE crew_roles SET attached_at = COALESCE(report_due_since, 1)");

  addColumns(db, "routines", ["default_key TEXT", "seeded_hash TEXT", "origin_default_key TEXT"]);
  db.exec("UPDATE routines SET origin_default_key = COALESCE(origin_default_key, default_key)");

  // Work delivered before outcomes were tracked owes none.
  if (
    addColumns(db, "routine_runs", [...OUTCOME_COLUMNS, "wake_text TEXT", "wake_id TEXT"]).has(
      "outcome_state",
    )
  )
    db.exec(`UPDATE routine_runs SET outcome_state = 'handled', outcome_action = 'pre-tracking', outcome_at = at
      WHERE status IN ('sent', 'queued')`);
  const reports = addColumns(db, "crew_reports", [
    "lookup_token TEXT",
    "submission TEXT",
    "evidence_error TEXT",
    "declared TEXT",
    "report_hash TEXT",
    "image_offsets TEXT",
    ...OUTCOME_COLUMNS,
  ]);
  if (reports.has("outcome_state"))
    db.exec(`UPDATE crew_reports SET outcome_state = 'handled', outcome_action = 'pre-tracking',
      outcome_at = COALESCE(delivery_updated_at, created_at) WHERE delivery_state = 'delivered'`);
  db.exec(`UPDATE crew_reports SET lookup_token = lower(hex(randomblob(16))) WHERE lookup_token IS NULL;
    -- Builds before BBP-162 kept a failure for each file too, for the previews they showed.
    UPDATE crew_reports SET evidence_error = json_extract(evidence_error, '$.metadata')
    WHERE evidence_error LIKE '{"%' AND json_valid(evidence_error);
    DROP INDEX IF EXISTS report_files`);

  addColumns(db, "fallbacks", [
    "held_seq INTEGER",
    "held_checked_at INTEGER",
    "hold_released INTEGER NOT NULL DEFAULT 0",
  ]);
  // BBP-231: a released blocked hold, its wake sent or not, is read again once.
  const owed = db
    .prepare("SELECT 1 FROM sqlite_master WHERE name = 'fallback_hold_recheck_owed'")
    .get();
  if (owed !== undefined)
    db.exec(`UPDATE fallbacks SET held_checked_at = NULL
      WHERE held_seq IS NOT NULL AND hold_released = 1 AND to_rung IS NULL;
      DROP TABLE fallback_hold_recheck_owed`);

  db.exec(`INSERT OR IGNORE INTO held_pauses (captain_id, routine_id)
    SELECT r.captain_id, r.id FROM routines r JOIN held_routine_events e ON r.captain_id = e.id
    WHERE e.action = 'pause' AND NOT EXISTS (SELECT 1 FROM held_pauses p WHERE p.captain_id = e.id)`);
}

const CAPTAINS = `
  captain_id TEXT PRIMARY KEY CHECK (captain_id GLOB 'cap_*'),
  active_thread_id TEXT NOT NULL UNIQUE CHECK (active_thread_id GLOB 'thr_*'),
  name TEXT NOT NULL,
  home_project_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  archived_at INTEGER,
  own_project INTEGER NOT NULL DEFAULT 0,
  hidden_at INTEGER,
  -- Left from removed features: nothing reads or writes these.
  merge_task_key TEXT,
  dream_task_key TEXT`;

const CAPTAIN_REPOS = `
  captain_id TEXT NOT NULL REFERENCES captains(captain_id),
  bb_project_id TEXT NOT NULL,
  tasks_project_key TEXT,
  folder_path TEXT,
  folder_source_id TEXT,
  linear_organization_id TEXT,
  linear_team_id TEXT,
  linear_team_key TEXT,
  PRIMARY KEY (captain_id, bb_project_id),
  CHECK ((linear_organization_id IS NULL AND linear_team_id IS NULL AND linear_team_key IS NULL)
      OR (linear_organization_id IS NOT NULL AND linear_team_id IS NOT NULL AND linear_team_key IS NOT NULL))`;

const ASKS = `
  id TEXT PRIMARY KEY,
  captain_id TEXT NOT NULL,
  task_key TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('decision', 'ship', 'access', 'improve', 'plan')),
  text TEXT NOT NULL,
  detail TEXT NOT NULL,
  options TEXT,
  asked_at INTEGER NOT NULL,
  answer TEXT,
  answered_at INTEGER,
  answer_delivered_at INTEGER,
  snoozed_until INTEGER,
  skip_order INTEGER,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  next_delivery_at INTEGER,
  answered_by TEXT CHECK (answered_by IN ('user', 'captain')),
  head TEXT,
  verdict TEXT CHECK (verdict IN ('passed', 'skipped')),
  ship_data TEXT,
  ship_path TEXT CHECK (ship_path IN ('pr', 'direct')),
  message_seq INTEGER,
  ${ISSUE_COLUMNS.join(", ")},
  ${ACTION_COLUMNS.join(", ")},
  option_details TEXT,
  feedback TEXT,
  steps TEXT,
  step_progress TEXT,
  dismissed_at INTEGER`;

const FALLBACKS = `
  failed_thread_id TEXT PRIMARY KEY CHECK (failed_thread_id GLOB 'thr_*'),
  captain_id TEXT NOT NULL,
  task_id TEXT,
  task_key TEXT,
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
  created_at INTEGER NOT NULL,
  bb_project_id TEXT,
  held_seq INTEGER,
  held_checked_at INTEGER,
  hold_released INTEGER NOT NULL DEFAULT 0,
  ${ISSUE_COLUMNS.join(", ")}`;

const PENDING_ADOPTIONS = `
  thread_id TEXT PRIMARY KEY,
  captain_id TEXT NOT NULL,
  task_key TEXT,
  task_id TEXT,
  ${ISSUE_COLUMNS.join(", ")}`;

/** The tables no numbered statement made, as the build before this step left them. */
const UNNUMBERED_TABLES = `
  CREATE TABLE IF NOT EXISTS notes (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('answer', 'result', 'blocker')),
    task_key TEXT,
    text TEXT NOT NULL,
    detail TEXT NOT NULL,
    posted_at INTEGER NOT NULL,
    message_seq INTEGER,
    seen_at INTEGER,
    dismissed_at INTEGER,
    -- Audit only: who took the note off the banner. Nothing reads it.
    dismissed_by TEXT CHECK (dismissed_by IN ('user', 'captain'))
  );
  CREATE TABLE IF NOT EXISTS pending_adoptions (${PENDING_ADOPTIONS});
  CREATE TABLE IF NOT EXISTS agy_idle_judged (
    thread_id TEXT PRIMARY KEY CHECK (thread_id GLOB 'thr_*'),
    seen_updated_at INTEGER NOT NULL,
    floor_seq INTEGER
  );
  CREATE TABLE IF NOT EXISTS crew_starts (
    id TEXT PRIMARY KEY,
    captain_id TEXT NOT NULL,
    linear_issue_id TEXT NOT NULL,
    linear_issue_key TEXT NOT NULL,
    role TEXT NOT NULL,
    rung INTEGER,
    base_branch TEXT,
    started_at INTEGER NOT NULL,
    rule_id INTEGER NOT NULL,
    round_json TEXT,
    restarts TEXT,
    failure TEXT
  );
  CREATE TABLE IF NOT EXISTS item_images (
    captain_id TEXT NOT NULL,
    id TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    stored_at INTEGER NOT NULL,
    error TEXT,
    PRIMARY KEY (captain_id, id)
  );
  CREATE TABLE IF NOT EXISTS review_rounds (
    captain_id TEXT NOT NULL,
    task_id TEXT,
    linear_issue_id TEXT,
    repo TEXT NOT NULL,
    host_id TEXT,
    target_repo TEXT NOT NULL,
    branch TEXT NOT NULL,
    round INTEGER NOT NULL,
    version INTEGER NOT NULL,
    base_ref TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    prior_sha TEXT,
    prior_base TEXT,
    current_sha TEXT NOT NULL,
    reviewer_thread_id TEXT NOT NULL,
    source_report_comment_id TEXT,
    source_report_token TEXT,
    report_floor INTEGER NOT NULL,
    findings_json TEXT NOT NULL,
    dispositions_json TEXT NOT NULL,
    accepted_decisions_json TEXT NOT NULL,
    fixture_refs_json TEXT NOT NULL,
    check_evidence_json TEXT NOT NULL,
    final_round INTEGER NOT NULL,
    rescope_reason TEXT,
    standalone_baseline TEXT,
    updated_at INTEGER NOT NULL,
    CHECK ((task_id IS NULL) != (linear_issue_id IS NULL)),
    UNIQUE (captain_id, task_id, repo, version),
    UNIQUE (captain_id, linear_issue_id, repo, version)
  );

  -- A switch-model that has not finished, and its continuation until it is sent.
  CREATE TABLE IF NOT EXISTS model_moves (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT
  );
  CREATE TABLE IF NOT EXISTS model_move_steps (
    source TEXT NOT NULL REFERENCES model_moves(source) ON DELETE CASCADE,
    step TEXT NOT NULL,
    PRIMARY KEY (source, step)
  );
  CREATE TABLE IF NOT EXISTS model_deliveries (
    source TEXT PRIMARY KEY, successor TEXT UNIQUE NOT NULL, settings TEXT NOT NULL, message TEXT NOT NULL
  );
  -- The threads a Captain ran on before.
  CREATE TABLE IF NOT EXISTS captain_predecessors (
    captain_id TEXT NOT NULL, former_id TEXT NOT NULL, PRIMARY KEY (captain_id, former_id)
  );

  CREATE TABLE IF NOT EXISTS captain_maintenance (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    enabled INTEGER NOT NULL,
    actor TEXT,
    at INTEGER,
    reason TEXT
  );
  INSERT OR IGNORE INTO captain_maintenance (singleton, enabled) VALUES (1, 0);
  CREATE TABLE IF NOT EXISTS maintenance_decisions (
    id TEXT PRIMARY KEY,
    incident TEXT NOT NULL,
    action TEXT NOT NULL,
    head TEXT NOT NULL,
    expiresAt INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'open'
  );
  CREATE TABLE IF NOT EXISTS maintenance_decision_audit (
    id TEXT NOT NULL REFERENCES maintenance_decisions(id),
    event TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    PRIMARY KEY (id, event)
  );
  CREATE TABLE IF NOT EXISTS held_routine_events (id TEXT PRIMARY KEY, action TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS held_pauses (
    captain_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (captain_id, routine_id)
  );
  CREATE TABLE IF NOT EXISTS drive_purges (
    captain_id TEXT PRIMARY KEY,
    due_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS held_answer_comments (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS held_comment_failures (
    id TEXT PRIMARY KEY REFERENCES held_answer_comments(id) ON DELETE CASCADE,
    attempts INTEGER NOT NULL
  );

  -- The cutover_* names are from the one-time move to Linear; an install that moved keeps its rows.
  CREATE TABLE IF NOT EXISTS cutover_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    tasksMode TEXT NOT NULL DEFAULT 'v1',
    freeze_at INTEGER,
    phase TEXT NOT NULL DEFAULT 'initial',
    rollback_closed_at INTEGER,
    warnings TEXT NOT NULL DEFAULT '[]'
  );
  INSERT OR IGNORE INTO cutover_state (singleton) VALUES (1);
  CREATE TABLE IF NOT EXISTS cutover_recoveries (
    thread_id TEXT, kind TEXT, message TEXT, ack_at INTEGER, PRIMARY KEY (thread_id, kind)
  );`;

/** Indexes no numbered statement made, and the guard on the sealed record of the move to Linear. */
const INDEXES = `
  CREATE INDEX IF NOT EXISTS issue_threads_active ON issue_threads (thread_id)
    WHERE live_status IS NULL OR live_status IN ('starting','working','idle','errored','blocked');
  CREATE INDEX IF NOT EXISTS asks_open_steps ON asks (captain_id, asked_at)
    WHERE answer IS NULL AND steps IS NOT NULL;
  CREATE INDEX IF NOT EXISTS asks_dismissed ON asks (captain_id, kind, task_key, dismissed_at)
    WHERE dismissed_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS asks_dismissed_native ON asks (captain_id, kind, linear_issue_id, dismissed_at)
    WHERE dismissed_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS asks_native ON asks (linear_issue_id, answer);
  CREATE INDEX IF NOT EXISTS notes_on_banner ON notes (captain_id, posted_at) WHERE dismissed_at IS NULL;
  CREATE INDEX IF NOT EXISTS notes_native ON notes (captain_id, kind, linear_issue_id);
  CREATE INDEX IF NOT EXISTS maintenance_open ON maintenance_decisions (expiresAt) WHERE state = 'open';
  CREATE UNIQUE INDEX IF NOT EXISTS report_token ON crew_reports (lookup_token);
  CREATE UNIQUE INDEX IF NOT EXISTS report_submission ON crew_reports (submission);
  CREATE INDEX IF NOT EXISTS report_evidence_error ON crew_reports (captain_id) WHERE evidence_error IS NOT NULL;
  CREATE INDEX IF NOT EXISTS report_outcomes ON crew_reports (captain_id)
    WHERE outcome_state = 'pending' AND notify = 1 AND delivery_state = 'delivered';
  CREATE UNIQUE INDEX IF NOT EXISTS routine_wake ON routine_runs (wake_id) WHERE wake_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_images_failed ON item_images (captain_id) WHERE error IS NOT NULL;
  CREATE INDEX IF NOT EXISTS item_images_by_id ON item_images (id);
  CREATE TRIGGER IF NOT EXISTS invalidate_manifest AFTER UPDATE ON migration_manifest
    BEGIN DELETE FROM migration_checkpoints; END;
  CREATE TRIGGER IF NOT EXISTS remove_manifest AFTER DELETE ON migration_manifest
    BEGIN DELETE FROM migration_checkpoints; END;`;
