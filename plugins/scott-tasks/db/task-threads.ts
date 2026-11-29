import {
  createUlid,
  nowIso,
  requireNonEmpty,
  validateThreadId,
  type PluginDatabase,
} from "./shared";
import type { Task, TaskThread, TaskThreadLiveStatus, UpsertTaskThreadInput } from "./types";

interface TaskThreadRow {
  id: string;
  task_id: string;
  thread_id: string;
  preset_name: string;
  title: string;
  live_status: TaskThreadLiveStatus;
  attached_at: string;
  updated_at: string;
}

function taskThreadFromRow(row: TaskThreadRow): TaskThread {
  return {
    id: row.id,
    taskId: row.task_id,
    threadId: row.thread_id,
    presetName: row.preset_name,
    title: row.title,
    liveStatus: row.live_status,
    attachedAt: row.attached_at,
    updatedAt: row.updated_at,
  };
}

export function createTaskThreadStore(
  db: PluginDatabase,
  deps: { requireTask: (id: string) => Task },
) {
  const getTaskThreadRow = db.prepare<[string], TaskThreadRow>(
    "SELECT * FROM task_threads WHERE id = ?",
  );

  function getTaskThread(id: string): TaskThread | undefined {
    const row = getTaskThreadRow.get(id);
    return row ? taskThreadFromRow(row) : undefined;
  }

  function getTaskThreadByThreadId(taskId: string, threadId: string): TaskThread | undefined {
    const row = db
      .prepare<[string, string], TaskThreadRow>(
        `
        SELECT * FROM task_threads WHERE task_id = ? AND thread_id = ?
      `,
      )
      .get(taskId, threadId);
    return row ? taskThreadFromRow(row) : undefined;
  }

  function listTaskThreadsByThreadId(threadId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE thread_id = ?
        ORDER BY task_id, id
      `,
      )
      .all(threadId)
      .map(taskThreadFromRow);
  }

  function requireTaskThread(id: string): TaskThread {
    const thread = getTaskThread(id);
    if (!thread) throw new Error(`Task thread not found: ${id}`);
    return thread;
  }

  function upsertTaskThread(input: UpsertTaskThreadInput): TaskThread {
    deps.requireTask(input.taskId);
    const id = createUlid();
    const timestamp = nowIso();
    db.prepare<
      [string, string, string, string, string, TaskThreadLiveStatus, string, string, string]
    >(
      `
      INSERT INTO task_threads (
        id, task_id, thread_id, preset_name, title, live_status, live_status_changed_at,
        attached_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (task_id, thread_id) DO UPDATE SET
        preset_name = excluded.preset_name,
        title = excluded.title,
        live_status_changed_at = CASE
          WHEN task_threads.live_status <> excluded.live_status THEN excluded.updated_at
          ELSE task_threads.live_status_changed_at
        END,
        live_status = excluded.live_status,
        updated_at = excluded.updated_at
    `,
    ).run(
      id,
      input.taskId,
      validateThreadId(input.threadId),
      requireNonEmpty(input.presetName, "Task thread presetName"),
      requireNonEmpty(input.title, "Task thread title"),
      input.liveStatus,
      timestamp,
      timestamp,
      timestamp,
    );
    const thread = getTaskThreadByThreadId(input.taskId, input.threadId);
    if (!thread) throw new Error("Task thread upsert failed");
    return thread;
  }

  function listActiveTaskThreads(): TaskThread[] {
    return db
      .prepare<[], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE live_status IN ('starting', 'working')
        ORDER BY attached_at DESC, id DESC
      `,
      )
      .all()
      .map(taskThreadFromRow);
  }

  /**
   * Task threads the status reconcile re-reads: those bb may still move without
   * our hearing it. Archived, failed, and completed rows change only through
   * thread events, so the sweep skips them.
   */
  function listReconcilableTaskThreads(): TaskThread[] {
    return db
      .prepare<[], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE live_status IN ('starting', 'working', 'idle')
        ORDER BY attached_at DESC, id DESC
      `,
      )
      .all()
      .map(taskThreadFromRow);
  }

  function hasReconcilableTaskThreads(): boolean {
    return (
      db
        .prepare<[], { found: number }>(
          `
          SELECT 1 AS found FROM task_threads
          WHERE live_status IN ('starting', 'working', 'idle')
          LIMIT 1
        `,
        )
        .get() !== undefined
    );
  }

  function listTaskThreads(taskId: string): TaskThread[] {
    return db
      .prepare<[string], TaskThreadRow>(
        `
        SELECT * FROM task_threads
        WHERE task_id = ?
        ORDER BY
          CASE WHEN live_status IN ('completed', 'failed', 'archived') THEN 1 ELSE 0 END,
          attached_at DESC,
          id DESC
      `,
      )
      .all(taskId)
      .map(taskThreadFromRow);
  }

  function updateTaskThreadStatus(id: string, liveStatus: TaskThreadLiveStatus): TaskThread {
    requireTaskThread(id);
    const updatedAt = nowIso();
    db.prepare<[string, string, TaskThreadLiveStatus, string, string]>(
      `
      UPDATE task_threads
      SET
        live_status_changed_at = CASE WHEN live_status <> ? THEN ? ELSE live_status_changed_at END,
        live_status = ?,
        updated_at = ?
      WHERE id = ?
    `,
    ).run(liveStatus, updatedAt, liveStatus, updatedAt, id);
    return requireTaskThread(id);
  }

  function deleteTaskThread(id: string): boolean {
    return db.prepare<[string]>("DELETE FROM task_threads WHERE id = ?").run(id).changes > 0;
  }

  return {
    upsertTaskThread,
    getTaskThread,
    getTaskThreadByThreadId,
    listTaskThreadsByThreadId,
    listTaskThreads,
    listReconcilableTaskThreads,
    hasReconcilableTaskThreads,
    listActiveTaskThreads,
    updateTaskThreadStatus,
    deleteTaskThread,
  };
}
