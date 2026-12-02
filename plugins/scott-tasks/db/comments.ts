import { ULID_PATTERN } from "../shared/contract.js";
import {
  createUlid,
  nowIso,
  requireNonEmpty,
  validateThreadId,
  type PluginDatabase,
} from "./shared";
import type {
  AgentComment,
  Comment,
  CommentSource,
  CreateCommentInput,
  Task,
  UpdateCommentInput,
} from "./types";

interface CommentRowFields {
  id: string;
  task_id: string;
  author_name: string;
  body: string;
  notified_count: number;
  created_at: string;
}

/** The source shapes the comments table's CHECK constraint admits. */
type CommentRow = CommentRowFields &
  (
    | { kind: "user"; preset_name: null; thread_id: null }
    | { kind: "agent"; preset_name: null; thread_id: string }
    | { kind: "system"; preset_name: null; thread_id: null }
    | { kind: "system"; preset_name: string; thread_id: string }
  );

type AgentCommentRow = Extract<CommentRow, { kind: "agent" }>;

function commentSourceFromRow(row: CommentRow): CommentSource {
  switch (row.kind) {
    case "user":
      return { kind: "user" };
    case "agent":
      return { kind: "agent", threadId: row.thread_id };
    case "system":
      return {
        kind: "system",
        origin:
          row.thread_id === null ? null : { presetName: row.preset_name, threadId: row.thread_id },
      };
  }
}

/** The two nullable columns a comment source flattens into. */
function commentSourceColumns(source: CommentSource): {
  presetName: string | null;
  threadId: string | null;
} {
  switch (source.kind) {
    case "user":
      return { presetName: null, threadId: null };
    case "agent":
      return { presetName: null, threadId: source.threadId };
    case "system":
      return source.origin === null
        ? { presetName: null, threadId: null }
        : { presetName: source.origin.presetName, threadId: source.origin.threadId };
  }
}

function commentFields(row: CommentRow): Omit<Comment, "source"> {
  return {
    id: row.id,
    taskId: row.task_id,
    authorName: row.author_name,
    body: row.body,
    notifiedCount: row.notified_count,
    createdAt: row.created_at,
  };
}

function commentFromRow(row: CommentRow): Comment {
  return { ...commentFields(row), source: commentSourceFromRow(row) };
}

export function createCommentStore(
  db: PluginDatabase,
  deps: { requireTask: (id: string) => Task },
) {
  const getCommentRow = db.prepare<[string], CommentRow>("SELECT * FROM comments WHERE id = ?");

  function getComment(id: string): Comment | undefined {
    const row = getCommentRow.get(id);
    return row ? commentFromRow(row) : undefined;
  }

  function requireComment(id: string): Comment {
    const comment = getComment(id);
    if (!comment) throw new Error(`Comment not found: ${id}`);
    return comment;
  }

  function createComment(input: CreateCommentInput): Comment {
    // A chosen id that is taken, as by a replayed write, gets a fresh one instead.
    const id =
      input.id !== undefined && ULID_PATTERN.test(input.id) && !getCommentRow.get(input.id)
        ? input.id
        : createUlid();
    deps.requireTask(input.taskId);
    const columns = commentSourceColumns(input.source);
    db.prepare<
      [string, string, CommentSource["kind"], string, string | null, string | null, string, string]
    >(
      `
      INSERT INTO comments (
        id, task_id, kind, author_name, preset_name, thread_id, body,
        created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      id,
      input.taskId,
      input.source.kind,
      requireNonEmpty(input.authorName, "Comment authorName"),
      columns.presetName,
      validateThreadId(columns.threadId),
      input.body,
      nowIso(),
    );
    return requireComment(id);
  }

  function listComments(taskId: string): Comment[] {
    return db
      .prepare<[string], CommentRow>(
        `
        SELECT * FROM comments WHERE task_id = ? ORDER BY created_at, rowid
      `,
      )
      .all(taskId)
      .map(commentFromRow);
  }

  function getLatestAgentComment(
    taskId: string,
    excludeCommentId: string | null,
  ): AgentComment | undefined {
    const row = db
      .prepare<[string, string | null, string | null], AgentCommentRow>(
        `
        SELECT * FROM comments
        WHERE task_id = ?
          AND kind = 'agent'
          AND (? IS NULL OR id <> ?)
        ORDER BY created_at DESC, rowid DESC
        LIMIT 1
      `,
      )
      .get(taskId, excludeCommentId, excludeCommentId);
    return row
      ? { ...commentFields(row), source: { kind: "agent", threadId: row.thread_id } }
      : undefined;
  }

  function updateComment(id: string, input: UpdateCommentInput): Comment {
    requireComment(id);
    db.prepare<[number, string]>("UPDATE comments SET notified_count = ? WHERE id = ?").run(
      input.notifiedCount,
      id,
    );
    return requireComment(id);
  }

  return {
    createComment,
    getComment,
    requireComment,
    listComments,
    getLatestAgentComment,
    updateComment,
  };
}
