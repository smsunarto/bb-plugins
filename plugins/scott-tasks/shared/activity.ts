import { displayName } from "./display-name";

/** The author an edit's activity names when the caller gives none: the app's own user. */
export const DEFAULT_AUTHOR_NAME = "You";

interface ChangedFields {
  status: string;
  priority: string;
  dueDate: string | null;
}

/**
 * The activity lines an edit to a task's status, priority, or due date writes, one per changed
 * field. The server writes them; the app shows the same lines while the edit is on its way, so
 * the server's rows land where the app's already stand.
 */
export function taskChangeBodies(
  before: ChangedFields,
  after: ChangedFields,
  authorName: string,
): string[] {
  const bodies: string[] = [];
  if (after.status !== before.status) {
    bodies.push(`Status changed to ${displayName(after.status)} by ${authorName}`);
  }
  if (after.priority !== before.priority) {
    bodies.push(`Priority changed to ${displayName(after.priority)} by ${authorName}`);
  }
  if (after.dueDate !== before.dueDate) {
    bodies.push(
      after.dueDate === null
        ? `Due date removed by ${authorName}`
        : `Due date changed to ${after.dueDate} by ${authorName}`,
    );
  }
  return bodies;
}

/** Whether two label sets differ, in any order. */
export function labelsChanged(before: readonly string[], after: readonly string[]): boolean {
  if (before.length !== after.length) return true;
  const afterSet = new Set(after);
  return before.some((labelId) => !afterSet.has(labelId));
}

/** The activity line a label edit writes, naming the task's labels after it. */
export function labelChangeBody(labelNames: readonly string[], authorName: string): string {
  const names = [...labelNames].sort((left, right) => left.localeCompare(right));
  return names.length === 0
    ? `Labels cleared by ${authorName}`
    : `Labels changed to ${names.join(", ")} by ${authorName}`;
}
