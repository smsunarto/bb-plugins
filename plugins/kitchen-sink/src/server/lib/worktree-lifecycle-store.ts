import type { BbPluginApi } from "@get-bb/plugin-sdk";

export type LifecycleHookKind = "worktree_create" | "settle";
export type LifecycleRunStatus = "started" | "completed" | "failed";

export interface WorktreeLifecycleRunRow {
  hostId: string;
  worktreePath: string;
  hookKind: LifecycleHookKind;
  scriptId: string;
  threadId: string;
  terminalId: string | null;
  status: LifecycleRunStatus;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface WorktreeLifecycleStore {
  claimRun(args: {
    hostId: string;
    worktreePath: string;
    hookKind: LifecycleHookKind;
    scriptId: string;
    threadId: string;
    now?: number;
  }): boolean;
  updateRun(args: {
    hostId: string;
    worktreePath: string;
    hookKind: LifecycleHookKind;
    scriptId: string;
    status: LifecycleRunStatus;
    terminalId?: string | null;
    error?: string | null;
    now?: number;
  }): void;
  listRuns(worktreePath?: string): WorktreeLifecycleRunRow[];
  recordTerminal(args: {
    terminalId: string;
    threadId: string;
    scriptId: string;
    stopOnSettle: boolean;
    now?: number;
  }): void;
  listStopOnSettleTerminals(threadId: string): string[];
  forgetTerminal(threadId: string, terminalId: string): void;
  forgetUnmanagedTerminals(threadId: string): void;
}

export function normalizeWorktreePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "/" || trimmed === "\\") return trimmed;
  return trimmed.replace(/[\\/]+$/, "");
}

export function createWorktreeLifecycleStore(bb: BbPluginApi): WorktreeLifecycleStore {
  const db = () => bb.storage.database();

  return {
    claimRun({ hostId, worktreePath, hookKind, scriptId, threadId, now = Date.now() }) {
      const normalized = normalizeWorktreePath(worktreePath);
      const result = db()
        .prepare(
          `INSERT OR IGNORE INTO worktree_lifecycle_runs (
            host_id, worktree_path, hook_kind, script_id, thread_id,
            terminal_id, status, error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, NULL, 'started', NULL, ?, ?)`,
        )
        .run(hostId, normalized, hookKind, scriptId, threadId, now, now);
      return result.changes > 0;
    },

    updateRun({
      hostId,
      worktreePath,
      hookKind,
      scriptId,
      status,
      terminalId,
      error,
      now = Date.now(),
    }) {
      const normalized = normalizeWorktreePath(worktreePath);
      db()
        .prepare(
          `UPDATE worktree_lifecycle_runs
           SET status = ?,
               terminal_id = COALESCE(?, terminal_id),
               error = ?,
               updated_at = ?
           WHERE host_id = ? AND worktree_path = ? AND hook_kind = ? AND script_id = ?`,
        )
        .run(
          status,
          terminalId ?? null,
          error ?? null,
          now,
          hostId,
          normalized,
          hookKind,
          scriptId,
        );
    },

    listRuns(worktreePath) {
      const sql =
        worktreePath === undefined
          ? `SELECT host_id, worktree_path, hook_kind, script_id, thread_id,
                    terminal_id, status, error, created_at, updated_at
             FROM worktree_lifecycle_runs ORDER BY created_at ASC`
          : `SELECT host_id, worktree_path, hook_kind, script_id, thread_id,
                    terminal_id, status, error, created_at, updated_at
             FROM worktree_lifecycle_runs WHERE worktree_path = ? ORDER BY created_at ASC`;
      const rows = (
        worktreePath === undefined
          ? db().prepare(sql).all()
          : db().prepare(sql).all(normalizeWorktreePath(worktreePath))
      ) as Array<{
        host_id: string;
        worktree_path: string;
        hook_kind: LifecycleHookKind;
        script_id: string;
        thread_id: string;
        terminal_id: string | null;
        status: LifecycleRunStatus;
        error: string | null;
        created_at: number;
        updated_at: number;
      }>;
      return rows.map((row) => ({
        hostId: row.host_id,
        worktreePath: row.worktree_path,
        hookKind: row.hook_kind,
        scriptId: row.script_id,
        threadId: row.thread_id,
        terminalId: row.terminal_id,
        status: row.status,
        error: row.error,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      }));
    },

    recordTerminal({ terminalId, threadId, scriptId, stopOnSettle, now = Date.now() }) {
      db()
        .prepare(
          `INSERT OR REPLACE INTO worktree_lifecycle_terminals (
            terminal_id, thread_id, script_id, stop_on_settle, created_at
          ) VALUES (?, ?, ?, ?, ?)`,
        )
        .run(terminalId, threadId, scriptId, stopOnSettle ? 1 : 0, now);
    },

    listStopOnSettleTerminals(threadId) {
      const rows = db()
        .prepare(
          `SELECT terminal_id
           FROM worktree_lifecycle_terminals
           WHERE thread_id = ? AND stop_on_settle = 1`,
        )
        .all(threadId) as Array<{ terminal_id: string }>;
      return rows.map((row) => row.terminal_id);
    },

    forgetTerminal(threadId, terminalId) {
      db()
        .prepare(`DELETE FROM worktree_lifecycle_terminals WHERE thread_id = ? AND terminal_id = ?`)
        .run(threadId, terminalId);
    },

    forgetUnmanagedTerminals(threadId) {
      db()
        .prepare(
          `DELETE FROM worktree_lifecycle_terminals WHERE thread_id = ? AND stop_on_settle = 0`,
        )
        .run(threadId);
    },
  };
}
