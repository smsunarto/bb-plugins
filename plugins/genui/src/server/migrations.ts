/**
 * Every statement of the plugin's database, in the order bb recorded them.
 * Append-only: bb refuses an applied one that was edited or moved.
 */
export const MIGRATIONS: readonly string[] = [
  // Web lookups (web/cache.ts).
  `CREATE TABLE web_cache (
    key TEXT PRIMARY KEY,
    body BLOB NOT NULL,
    meta TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER NOT NULL
  );
  CREATE INDEX web_cache_used ON web_cache (used_at);`,
  // What render_ui stored (replies/stored-uis.ts). `seq` is the order UIs were rendered in, which is the order replies show them in.
  `CREATE TABLE stored_ui (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    language TEXT NOT NULL,
    body BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE stored_ui_threads (
    thread_id TEXT NOT NULL,
    ui INTEGER NOT NULL REFERENCES stored_ui (seq),
    PRIMARY KEY (thread_id, ui)
  ) WITHOUT ROWID;
  CREATE INDEX stored_ui_threads_ui ON stored_ui_threads (ui);`,
  // Component use per thread (replies/usage.ts).
  `CREATE TABLE usage_threads (
    thread_id TEXT PRIMARY KEY,
    updated_at INTEGER NOT NULL,
    last_reply TEXT,
    usage TEXT NOT NULL
  );`,
  // What Changes and Commits first showed (project/snapshots.ts): how many reads of a view began, and what the `kept`th found.
  `CREATE TABLE snapshots (
    key TEXT PRIMARY KEY,
    claimed INTEGER NOT NULL,
    kept INTEGER,
    body TEXT
  );`,
];
