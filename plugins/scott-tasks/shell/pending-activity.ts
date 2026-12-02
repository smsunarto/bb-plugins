import { useSyncExternalStore } from "react";
import {
  DEFAULT_AUTHOR_NAME,
  labelChangeBody,
  labelsChanged,
  taskChangeBodies,
} from "../shared/activity.js";
import type { Comment, DisplayComment, Label, Task } from "../shared/contract.js";
import { tasksKeys, tasksQueryClient } from "./query.js";

/**
 * Activity lines an edit will write, shown from the moment of the edit. The server writes the
 * same lines a round trip later; showing them at once means the server's rows land where these
 * already stand, so the composer below does not move when they arrive.
 */
interface PendingLine {
  id: string;
  taskId: string;
  body: string;
  createdAt: string;
  /** How many server rows already carried this body when the edit was made. */
  baseCount: number;
  /** When the server confirmed the edit, or null while it is on its way. */
  confirmedAt: number | null;
}

/** A confirmed edit's line stops waiting for its server row after this long. */
export const PENDING_ACTIVITY_GRACE_MS = 10_000;

const PENDING_ID_PREFIX = "pending-activity-";

/** Whether an activity row is an edit's line still waiting for the server's. */
export function isPendingActivity(commentId: string): boolean {
  return commentId.startsWith(PENDING_ID_PREFIX);
}

let lines: readonly PendingLine[] = [];
let sequence = 0;
const listeners = new Set<() => void>();

function publish(next: readonly PendingLine[]): void {
  lines = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function countBodies(comments: readonly Comment[] | undefined, body: string): number {
  return (comments ?? []).filter(
    (comment) => comment.source.kind === "system" && comment.body === body,
  ).length;
}

function labelNames(labelIds: readonly string[]): string[] | null {
  const labels = tasksQueryClient.getQueryData<Label[]>(tasksKeys.labels);
  if (!labels) return null;
  const byId = new Map(labels.map((label) => [label.id, label.name]));
  const names = labelIds.map((id) => byId.get(id));
  return names.every((name) => name !== undefined) ? (names as string[]) : null;
}

/** The lines an edit from `before` to `after` will write, as the server words them. */
export function pendingActivityBodies(before: Task, after: Task): string[] {
  const bodies = taskChangeBodies(before, after, DEFAULT_AUTHOR_NAME);
  if (labelsChanged(before.labelIds, after.labelIds)) {
    const names = labelNames(after.labelIds);
    if (names !== null) bodies.push(labelChangeBody(names, DEFAULT_AUTHOR_NAME));
  }
  return bodies;
}

/**
 * Show an edit's activity lines while it is on its way, when the task's activity is loaded.
 * Returns how to settle them: on confirm they stay until the server's rows arrive; on refusal
 * they go, as the server wrote nothing.
 */
export function trackPendingActivity(
  before: Task,
  after: Task,
): { confirm(): void; refuse(): void } {
  const comments = tasksQueryClient.getQueryData<DisplayComment[]>(tasksKeys.comments(before.id));
  const bodies = comments === undefined ? [] : pendingActivityBodies(before, after);
  if (bodies.length === 0) return { confirm() {}, refuse() {} };
  const createdAt = new Date().toISOString();
  const added = bodies.map((body) => ({
    id: `${PENDING_ID_PREFIX}${(sequence += 1)}`,
    taskId: before.id,
    body,
    createdAt,
    baseCount: countBodies(comments, body),
    confirmedAt: null,
  }));
  const ids = new Set(added.map((line) => line.id));
  publish([...lines, ...added]);
  return {
    confirm() {
      const now = Date.now();
      publish(lines.map((line) => (ids.has(line.id) ? { ...line, confirmedAt: now } : line)));
      setTimeout(() => {
        if (lines.some((line) => ids.has(line.id))) {
          publish(lines.filter((line) => !ids.has(line.id)));
        }
      }, PENDING_ACTIVITY_GRACE_MS);
    },
    refuse() {
      publish(lines.filter((line) => !ids.has(line.id)));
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
 * The task's activity with the lines of its edits still on their way after it. A line goes once
 * the server's own row for it has arrived.
 */
export function useActivityWithPending(
  taskId: string,
  comments: readonly DisplayComment[],
): readonly DisplayComment[] {
  const pending = useSyncExternalStore(subscribe, () => lines);
  const waiting = pending.filter(
    (line) => line.taskId === taskId && countBodies(comments, line.body) <= line.baseCount,
  );
  return waiting.length === 0 ? comments : [...comments, ...waiting.map(asComment)];
}

/** Forget every pending line; for tests. */
export function resetPendingActivityForTest(): void {
  publish([]);
}
