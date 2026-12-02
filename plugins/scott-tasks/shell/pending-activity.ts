import { useEffect, useSyncExternalStore } from "react";
import {
  DEFAULT_AUTHOR_NAME,
  labelChangeBody,
  labelsChanged,
  taskChangeBodies,
} from "../shared/activity.js";
import type { DisplayComment, Label, Task } from "../shared/contract.js";
import { createClientUlid } from "../shared/ulid.js";
import { tasksKeys, tasksQueryClient } from "./query.js";

/**
 * Activity lines an edit will write, shown from the moment of the edit, whether or not the
 * task's activity has loaded. Each line has the id the server will give its row, sent with the
 * edit, so the server's row lands in the line's place as the same element, once, and two edits
 * that write the same words never stand in for each other.
 */
interface PendingLine {
  id: string;
  taskId: string;
  body: string;
  createdAt: string;
  addedAt: number;
}

/** A line the server wrote but the task's activity never showed is forgotten after this long. */
const FORGET_UNSEEN_MS = 10 * 60_000;

let lines: readonly PendingLine[] = [];
const listeners = new Set<() => void>();

function publish(next: readonly PendingLine[]): void {
  lines = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function without(ids: ReadonlySet<string>): void {
  if (lines.some((line) => ids.has(line.id))) publish(lines.filter((line) => !ids.has(line.id)));
}

/** Whether an activity row is an edit's line still waiting for the server's. */
export function isPendingActivity(commentId: string): boolean {
  return lines.some((line) => line.id === commentId);
}

/** Label names for a label edit: the loaded list, else the names the task brought. */
function labelNames(before: Task, after: Task): string[] | null {
  const listed = tasksQueryClient.getQueryData<Label[]>(tasksKeys.labels) ?? [];
  const byId = new Map<string, string>();
  for (const label of [...(before.labels ?? []), ...(after.labels ?? []), ...listed]) {
    byId.set(label.id, label.name);
  }
  const names = after.labelIds.map((id) => byId.get(id));
  return names.every((name) => name !== undefined) ? (names as string[]) : null;
}

/** The lines an edit from `before` to `after` will write, as the server words them. */
export function pendingActivityBodies(before: Task, after: Task): string[] {
  const bodies = taskChangeBodies(before, after, DEFAULT_AUTHOR_NAME);
  if (labelsChanged(before.labelIds, after.labelIds)) {
    const names = labelNames(before, after);
    if (names !== null) bodies.push(labelChangeBody(names, DEFAULT_AUTHOR_NAME));
  }
  return bodies;
}

export interface PendingActivity {
  /** The ids to send with the edit, one per line, in order. */
  ids: string[];
  /** The server wrote the edit; `written` are the ids its lines took. Unused lines go. */
  confirm(written: readonly string[]): void;
  /** The server refused the edit and wrote nothing. */
  refuse(): void;
}

/** Show an edit's activity lines now, and settle them by the server's answer. */
export function trackPendingActivity(before: Task, after: Task): PendingActivity {
  const bodies = pendingActivityBodies(before, after);
  const now = Date.now();
  const createdAt = new Date(now).toISOString();
  const added = bodies.map((body) => ({
    id: createClientUlid(now),
    taskId: before.id,
    body,
    createdAt,
    addedAt: now,
  }));
  const ids = added.map((line) => line.id);
  if (added.length > 0) {
    publish([...lines.filter((line) => now - line.addedAt < FORGET_UNSEEN_MS), ...added]);
  }
  return {
    ids,
    confirm(written) {
      const used = new Set(written);
      without(new Set(ids.filter((id) => !used.has(id))));
    },
    refuse() {
      without(new Set(ids));
    },
  };
}

function asComment(line: PendingLine): DisplayComment {
  return {
    id: line.id,
    taskId: line.taskId,
    source: { kind: "system", origin: null },
    authorName: DEFAULT_AUTHOR_NAME,
    body: line.body,
    notifiedCount: 0,
    createdAt: line.createdAt,
    attachments: [],
  };
}

/**
 * The task's activity with the lines of its edits still on their way after it. A line stands
 * until the server's row with its id is in the activity; no timer and no outstanding read
 * removes it before then.
 */
export function useActivityWithPending(
  taskId: string,
  comments: readonly DisplayComment[],
): readonly DisplayComment[] {
  const pending = useSyncExternalStore(subscribe, () => lines);
  const shown = new Set(comments.map((comment) => comment.id));
  const mine = pending.filter((line) => line.taskId === taskId);
  const waiting = mine.filter((line) => !shown.has(line.id));
  const arrived = mine.length - waiting.length;
  useEffect(() => {
    // The server's rows are in: their lines are done.
    if (arrived > 0) without(new Set(comments.map((comment) => comment.id)));
  }, [arrived, comments]);
  return waiting.length === 0 ? comments : [...comments, ...waiting.map(asComment)];
}

/** Forget every pending line; for tests. */
export function resetPendingActivityForTest(): void {
  publish([]);
}
