import type { BbPluginApi } from "@get-bb/plugin-sdk";

// Append new migrations. Shipped databases hash these statements at indices 0 and 1.
// The retired snapshots remain stored; removing their UI does not erase saved evidence.
export const storageMigrations = [
  `CREATE TABLE diff_snapshots (
    thread_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind = 'diff'),
    path TEXT NOT NULL,
    start_line INTEGER NOT NULL,
    end_line INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (thread_id, message_id, kind, path, start_line, end_line)
  )`,
  `CREATE TABLE smart_diff_snapshots_v2 (key TEXT PRIMARY KEY, payload TEXT NOT NULL)`,
  `CREATE TABLE sauce_lease (id INTEGER PRIMARY KEY CHECK (id = 1), payload TEXT NOT NULL)`,
  // The Sauce device lease moved to the sauce plugin's own storage.
  `DROP TABLE sauce_lease`,
  `CREATE TABLE worktree_lifecycle_runs (
    host_id TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    hook_kind TEXT NOT NULL CHECK (hook_kind IN ('worktree_create', 'settle')),
    script_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    terminal_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('started', 'completed', 'failed')),
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (host_id, worktree_path, hook_kind, script_id)
  );
  CREATE TABLE worktree_lifecycle_terminals (
    terminal_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    script_id TEXT NOT NULL,
    stop_on_settle INTEGER NOT NULL CHECK (stop_on_settle IN (0, 1)),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_worktree_lifecycle_terminals_thread
    ON worktree_lifecycle_terminals (thread_id, stop_on_settle)`,
];

export function migrateStorage(bb: BbPluginApi): void {
  bb.storage.migrate(bb.storage.database(), storageMigrations);
}
