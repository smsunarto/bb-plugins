import { createCollection, createOptimisticAction, type IR } from "@tanstack/react-db";
import { queryCollectionOptions } from "@tanstack/query-db-collection";
import {
  TASK_STATUSES,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type TaskThread,
} from "../shared/contract.js";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/pagination.js";
import { trackPendingActivity } from "./pending-activity.js";
import { tasksQueryClient, tasksRpc, type TasksRpc } from "./query.js";

/**
 * Canonical Tasks entities. Each view's live query names the rows it needs;
 * the collection loads only that subset and every view shares the same rows,
 * so an edit, a realtime patch, or a refetch shows everywhere at once.
 */

type Expression = IR.BasicExpression;

/** The flat filter a live query's `where` can push down to the server. */
export interface TaskSubset {
  taskId?: string;
  /** A task page's key: the read brings its parent and sub-tasks with it. */
  taskKey?: string;
  /** Tasks by key alone, as a card in a message shows one. */
  taskKeys?: string[];
  taskIds?: string[];
  projectId?: string;
  parentTaskId?: string | null;
  parentTaskIds?: string[];
  statuses?: TaskStatus[];
  priorities?: TaskPriority[];
  labelIds?: string[];
}

class UnsupportedSubsetError extends Error {
  constructor(collection: string, expression: Expression) {
    super(`The ${collection} collection cannot load ${JSON.stringify(expression)}`);
    this.name = "UnsupportedSubsetError";
  }
}

function refName(expression: Expression | undefined): string | null {
  return expression?.type === "ref" && expression.path.length === 1
    ? (expression.path[0] ?? null)
    : null;
}

function value(expression: Expression | undefined): unknown {
  return expression?.type === "val" ? expression.value : undefined;
}

function conjuncts(where: Expression | undefined): Expression[] {
  if (where === undefined) return [];
  if (where.type === "func" && where.name === "and") return where.args.flatMap(conjuncts);
  return [where];
}

function strings(input: unknown): string[] | null {
  return Array.isArray(input) && input.every((entry) => typeof entry === "string")
    ? [...input]
    : null;
}

/** `or(inArray(id, task.labelIds), …)`: the task carries any of these labels. */
function labelIdsOf(expression: Expression): string[] | null {
  const terms =
    expression.type === "func" && expression.name === "or" ? expression.args : [expression];
  const ids: string[] = [];
  for (const term of terms) {
    if (term.type !== "func" || term.name !== "in") return null;
    const [label, field] = term.args;
    if (refName(field) !== "labelIds" || typeof value(label) !== "string") return null;
    ids.push(value(label) as string);
  }
  return ids;
}

/** Which subset field an `eq(field, value)` term fills. */
const EQ_SUBSET_FIELDS: Readonly<
  Record<string, "taskId" | "taskKey" | "projectId" | "parentTaskId">
> = { id: "taskId", key: "taskKey", projectId: "projectId", parentTaskId: "parentTaskId" };

/** Which subset field an `inArray(field, values)` term fills. */
const IN_SUBSET_FIELDS: Readonly<
  Record<string, "taskIds" | "taskKeys" | "parentTaskIds" | "statuses" | "priorities">
> = {
  id: "taskIds",
  key: "taskKeys",
  parentTaskId: "parentTaskIds",
  status: "statuses",
  priority: "priorities",
};

/** Fold one non-label term into the subset, or report that it cannot be pushed down. */
function readSubsetTerm(subset: TaskSubset, term: Expression): void {
  if (term.type !== "func") throw new UnsupportedSubsetError("tasks", term);
  const [left, right] = term.args;
  const field = refName(left) ?? "";
  if (term.name === "isNull" && field === "parentTaskId") {
    subset.parentTaskId = null;
    return;
  }
  const target = value(right);
  const eqField = Object.hasOwn(EQ_SUBSET_FIELDS, field) ? EQ_SUBSET_FIELDS[field] : undefined;
  if (term.name === "eq" && typeof target === "string" && eqField !== undefined) {
    subset[eqField] = target;
    return;
  }
  const targets = strings(target);
  const inField = Object.hasOwn(IN_SUBSET_FIELDS, field) ? IN_SUBSET_FIELDS[field] : undefined;
  if (term.name === "in" && targets !== null && inField !== undefined) {
    // Statuses and priorities pass unchecked, as the typed live queries send them.
    Object.assign(subset, { [inField]: targets });
    return;
  }
  throw new UnsupportedSubsetError("tasks", term);
}

export function readTaskSubset(where: Expression | undefined): TaskSubset {
  const subset: TaskSubset = {};
  for (const term of conjuncts(where)) {
    const labelIds = labelIdsOf(term);
    if (labelIds === null) readSubsetTerm(subset, term);
    else subset.labelIds = labelIds;
  }
  return subset;
}

function chunks<T>(items: readonly T[]): T[][] {
  const result: T[][] = [];
  for (let start = 0; start < items.length; start += TASKS_PAGE_MAX_LIMIT) {
    result.push(items.slice(start, start + TASKS_PAGE_MAX_LIMIT));
  }
  return result;
}

type TaskListInput = Omit<TaskSubset, "taskId" | "taskKey" | "taskKeys" | "parentTaskIds">;

/** Every page of one listTasks query. */
export async function listAllTasks(rpc: TasksRpc, input: TaskListInput = {}): Promise<Task[]> {
  if (input.taskIds !== undefined && input.taskIds.length > TASKS_PAGE_MAX_LIMIT) {
    const pages = await Promise.all(
      chunks(input.taskIds).map((taskIds) => listAllTasks(rpc, { ...input, taskIds })),
    );
    return pages.flat();
  }
  const tasks: Task[] = [];
  let cursor: string | undefined;
  do {
    const page = await rpc.call("listTasks", {
      ...input,
      limit: TASKS_PAGE_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    tasks.push(...page.tasks);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return tasks;
}

async function loadTasks(subset: TaskSubset): Promise<Task[]> {
  const rpc = tasksRpc();
  if (subset.taskKey !== undefined) {
    // A task page reads by key; its parent and sub-tasks come in the same read, so their rows
    // are there when the page first draws instead of arriving a round trip later.
    const { task, related = [] } = await rpc.call("getTaskByKey", {
      taskKey: subset.taskKey,
      withRelated: true,
    });
    return task === null ? [] : [task, ...related];
  }
  if (subset.taskKeys !== undefined) {
    const found = await Promise.all(
      subset.taskKeys.map(async (taskKey) => (await rpc.call("getTaskByKey", { taskKey })).task),
    );
    return found.filter((task) => task !== null);
  }
  if (subset.taskId !== undefined) {
    const { task } = await rpc.call("getTask", { taskId: subset.taskId });
    return task === null ? [] : [task];
  }
  if (subset.taskIds?.length === 0) return [];
  if (subset.parentTaskIds !== undefined) {
    const { parentTaskIds, ...rest } = subset;
    if (parentTaskIds.length === 0) return [];
    const pages = await Promise.all(
      parentTaskIds.map((parentTaskId) => listAllTasks(rpc, { ...rest, parentTaskId })),
    );
    return pages.flat();
  }
  return listAllTasks(rpc, subset);
}

const EDITABLE_TASK_FIELDS = [
  "title",
  "status",
  "priority",
  "dueDate",
  "labelIds",
  "parentTaskId",
] as const;

export type TaskEdit = Partial<Pick<Task, (typeof EDITABLE_TASK_FIELDS)[number]>>;

function taskEdit(changes: Partial<Task>): TaskEdit {
  const edit: TaskEdit = {};
  for (const field of EDITABLE_TASK_FIELDS) {
    if (changes[field] !== undefined) Object.assign(edit, { [field]: changes[field] });
  }
  return edit;
}

export class TaskWriteRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskWriteRefusedError";
  }
}

/**
 * Per task, the newest server version (`updatedAt`) written into the
 * collection, including writes it holds back while an edit is persisting.
 */
const writtenVersions = new Map<string, number>();

// The pager remembers the list's rows even after its query releases them. Only
// confirmed writes/deletes change that snapshot; evicting cached rows is not a delete.
const taskRecordListeners = new Set<(id: string, key: string | null) => void>();

export function subscribeToTaskRecords(listener: (id: string, key: string | null) => void) {
  taskRecordListeners.add(listener);
  return () => {
    taskRecordListeners.delete(listener);
  };
}

function versionOf(task: Pick<Task, "updatedAt"> | undefined): number {
  const version = task === undefined ? Number.NaN : Date.parse(task.updatedAt);
  return Number.isNaN(version) ? Number.NEGATIVE_INFINITY : version;
}

/** The newest version of a task the collection holds or has been written. */
function knownVersion(taskId: string): number {
  return Math.max(
    writtenVersions.get(taskId) ?? Number.NEGATIVE_INFINITY,
    versionOf(tasksCollection.get(taskId)),
  );
}

/**
 * Write a task the server returned, unless the collection already holds a
 * newer version: a late realtime read or an out-of-order write response
 * never replaces what a later write or refresh delivered.
 */
export async function writeServerTask(task: Task): Promise<void> {
  const known = knownVersion(task.id);
  const version = versionOf(task);
  if (version < known) return;
  writtenVersions.set(task.id, version);
  await tasksCollection.utils.writeUpsert(task);
  const current = tasksCollection.get(task.id);
  if (current) for (const listener of taskRecordListeners) listener(task.id, current.key);
}

/** Forget a task the server deleted. */
export async function deleteServerTask(taskId: string): Promise<void> {
  writtenVersions.delete(taskId);
  if (tasksCollection.has(taskId)) await tasksCollection.utils.writeDelete(taskId);
  for (const listener of taskRecordListeners) listener(taskId, null);
}

/** Task rows a surface keeps after its query released them, such as the pager's list. */
type TaskRecord = Pick<Task, "id" | "key">;
const rememberedTaskRecords = new Set<() => readonly TaskRecord[]>();

export function rememberTaskRecords(records: () => readonly TaskRecord[]) {
  rememberedTaskRecords.add(records);
  return () => {
    rememberedTaskRecords.delete(records);
  };
}

async function readRememberedTaskRecords(): Promise<void> {
  const remembered = new Map<string, string>();
  for (const records of rememberedTaskRecords) {
    for (const { id, key } of records()) remembered.set(id, key);
  }
  if (remembered.size === 0) return;
  const found = new Map(
    (await listAllTasks(tasksRpc(), { taskIds: [...remembered.keys()] })).map((task) => [
      task.id,
      task,
    ]),
  );
  for (const [id, key] of remembered) {
    const task = found.get(id);
    if (task === undefined) {
      await deleteServerTask(id);
      continue;
    }
    // A write or patch that landed during the read already told listeners a newer key.
    if (task.key === key || versionOf(task) < knownVersion(id)) continue;
    for (const listener of taskRecordListeners) listener(id, task.key);
  }
}

let reconciling: Promise<void> | null = null;
let queuedReconcile: Promise<void> | null = null;

/**
 * Re-read remembered tasks after a refresh or a change that does not name its
 * tasks (a reconnect, a project delete), whose deletions and renames no
 * mounted query would report. A call during a read waits for one more read,
 * which starts when the current one ends.
 */
export function reconcileRememberedTaskRecords(): Promise<void> {
  if (reconciling === null) {
    reconciling = readRememberedTaskRecords().finally(() => {
      reconciling = null;
    });
    return reconciling;
  }
  queuedReconcile ??= reconciling
    .catch(() => {})
    .then(() => {
      queuedReconcile = null;
      return reconcileRememberedTaskRecords();
    });
  return queuedReconcile;
}

export const tasksCollection = createCollection(
  queryCollectionOptions<Task>({
    id: "tasks",
    queryClient: tasksQueryClient,
    queryKey: ["tasks"],
    syncMode: "on-demand",
    getKey: (task) => task.id,
    queryFn: (context) => loadTasks(readTaskSubset(context.meta?.loadSubsetOptions?.where)),
    // A property edit draws on the click and rolls back when the server refuses it.
    onUpdate: async ({ transaction }) => {
      await Promise.all(
        transaction.mutations.map(async (mutation) => {
          // The activity lines the edit writes show now, not a round trip later, under the ids the
          // server will give their rows.
          const activity = trackPendingActivity(mutation.original, mutation.modified);
          try {
            const written = await updateServerTask(
              mutation.original.id,
              taskEdit(mutation.changes),
              activity.ids,
            );
            activity.confirm(written);
          } catch (error) {
            activity.refuse();
            throw error;
          }
        }),
      );
      return { refetch: false };
    },
  }),
);

/**
 * Write fields to the server and take its answer into the collection; returns the ids of the
 * activity lines it wrote.
 */
async function updateServerTask(
  taskId: string,
  edit: TaskEdit,
  activityIds: readonly string[],
): Promise<string[]> {
  const result = await tasksRpc().call("updateTask", {
    taskId,
    ...edit,
    ...(activityIds.length > 0 ? { activityIds: [...activityIds] } : {}),
  });
  if (!result.ok) throw new TaskWriteRefusedError(result.error.message);
  await writeServerTask(result.task);
  return result.activityIds ?? [];
}

export class TaskGoneError extends Error {
  constructor() {
    super("This task was deleted");
    this.name = "TaskGoneError";
  }
}

export function hasPendingWrites(task: Task): boolean {
  return (task as { $hasPendingWrites?: boolean }).$hasPendingWrites === true;
}

/** Per task, how many local edits this window started; a queued intent compares against it. */
const localEdits = new Map<string, number>();

function localEditCount(taskId: string): number {
  return localEdits.get(taskId) ?? 0;
}

/** How the server answered a local edit, or `"pending"` until it does. */
export type EditOutcome = "pending" | "confirmed" | "refused";

/** A local edit the server has not answered yet: the fields it set and its outcome. */
interface PendingEdit {
  fields: Partial<Task>;
  settled: Promise<unknown>;
  /** Set as soon as `settled` does, so a reader need not wait on it to learn the outcome. */
  outcome: EditOutcome;
}

const pendingEdits = new Map<string, Set<PendingEdit>>();

/** Count a local edit and keep its fields until the server confirms or refuses it. */
function trackLocalEdit(taskId: string, fields: Partial<Task>, settled: Promise<unknown>): void {
  localEdits.set(taskId, localEditCount(taskId) + 1);
  const edit: PendingEdit = { fields, settled, outcome: "pending" };
  const edits = pendingEdits.get(taskId) ?? new Set();
  edits.add(edit);
  pendingEdits.set(taskId, edits);
  void settled
    .then(
      () => (edit.outcome = "confirmed"),
      () => (edit.outcome = "refused"),
    )
    .finally(() => {
      edits.delete(edit);
      if (edits.size === 0 && pendingEdits.get(taskId) === edits) pendingEdits.delete(taskId);
    });
}

/** A queued bulk intent's view of one task when the user chose it. */
export interface TaskIntent {
  /** The row as shown, with edits still pending at the time. */
  shown: Task;
  /** The server-confirmed row underneath those pending edits. */
  base: Task;
  /** The edits pending at the time; any of them may confirm while a later one is refused. */
  pending: readonly PendingEdit[];
  edits: number;
}

export function taskIntent(task: Task): TaskIntent {
  const shown = tasksCollection.get(task.id) ?? task;
  return {
    shown,
    base: tasksCollection.base.get(task.id) ?? shown,
    pending: [...(pendingEdits.get(task.id) ?? [])],
    edits: localEditCount(task.id),
  };
}

/** The edits pending at the intent that set the status. */
export function pendingStatusEdits(intent: TaskIntent): readonly PendingEdit[] {
  return intent.pending.filter(({ fields }) => Object.hasOwn(fields, "status"));
}

/**
 * Wait for the status edits pending at the intent, until `deadline`; other
 * pending edits are not awaited. Returns `"confirmed"` when every one of them
 * was confirmed (or none was pending), `"refused"` when one was refused, and
 * `"pending"` when one is still unanswered at the deadline, so a stuck edit
 * cannot hold the caller. Edits that settled before an expired deadline still
 * report their outcome.
 *
 * A refusal leaves the server's status unknown: the refused edit also rolls
 * back earlier ones still in flight, whether or not the server applies them.
 */
export async function settlePendingStatus(
  intent: TaskIntent,
  deadline: Promise<unknown>,
): Promise<EditOutcome> {
  const edits = pendingStatusEdits(intent);
  await Promise.race([Promise.allSettled(edits.map(({ settled }) => settled)), deadline]);
  if (edits.some(({ outcome }) => outcome === "pending")) return "pending";
  return edits.some(({ outcome }) => outcome === "refused") ? "refused" : "confirmed";
}

/**
 * Whether a task changed after the intent was taken: a later local edit, or
 * a field that matches none of the shown row, its confirmed base, and the
 * edits pending at the time. Those pending edits may confirm or roll back in
 * any combination without counting. The server stamps `updatedAt`,
 * re-derives `position`, and sorts `labelIds`, so those do not count either; `labels`
 * follows `labelIds`.
 */
export function changedSinceIntent(intent: TaskIntent, latest: Task): boolean {
  if (localEditCount(latest.id) !== intent.edits) return true;
  return TASK_FIELDS.some((field) => {
    const value = latest[field];
    if (sameField(field, value, intent.shown[field])) return false;
    if (sameField(field, value, intent.base[field])) return false;
    return !intent.pending.some(
      ({ fields }) =>
        field in fields && sameField(field, value, fields[field] as Task[typeof field]),
    );
  });
}

function sameField<Field extends TaskField>(
  field: Field,
  left: Task[Field],
  right: Task[Field],
): boolean {
  if (field === "labelIds") {
    // A task holds each label once, so equal sizes and containment mean the same set.
    const ids = new Set(right as string[]);
    return (left as string[]).length === ids.size && (left as string[]).every((id) => ids.has(id));
  }
  return left === right;
}

/** Every field a user or agent edits; a new Task field fails to compile until it is listed. */
const COMPARED_TASK_FIELDS = {
  id: true,
  projectId: true,
  number: true,
  key: true,
  title: true,
  description: true,
  status: true,
  priority: true,
  dueDate: true,
  parentTaskId: true,
  createdAt: true,
  labelIds: true,
} as const satisfies Record<Exclude<keyof Task, "position" | "updatedAt" | "labels">, true>;

type TaskField = keyof typeof COMPARED_TASK_FIELDS;

const TASK_FIELDS = Object.keys(COMPARED_TASK_FIELDS) as TaskField[];

export function editTask(taskId: string, edit: TaskEdit): Promise<unknown> {
  if (!tasksCollection.has(taskId)) return Promise.reject(new TaskGoneError());
  const transaction = tasksCollection.update(taskId, (draft) => {
    Object.assign(draft, edit);
  });
  const settled = transaction.when("settled");
  trackLocalEdit(taskId, edit, settled);
  return settled;
}

/**
 * Set a task's status. A row that already shows it, because the collection
 * holds a confirmed write back while another edit persists, would make an
 * empty edit, so the write goes to the server directly.
 */
export async function writeTaskStatus(taskId: string, status: TaskStatus): Promise<void> {
  if (tasksCollection.get(taskId)?.status !== status) {
    await editTask(taskId, { status });
    return;
  }
  await updateServerTask(taskId, { status }, []);
}

export interface BoardMove {
  taskId: string;
  status: TaskStatus;
  beforeTaskId: string | null;
  afterTaskId: string | null;
}

function positionBetween(before: Task | undefined, after: Task | undefined, current: number) {
  if (before && after) return (before.position + after.position) / 2;
  if (before) return before.position + 1;
  if (after) return after.position - 1;
  return current;
}

/** A dropped card lands in its new column at once; the server's position replaces the estimate. */
const boardMove = createOptimisticAction<BoardMove>({
  onMutate: (move) => {
    const before = move.beforeTaskId ? tasksCollection.get(move.beforeTaskId) : undefined;
    const after = move.afterTaskId ? tasksCollection.get(move.afterTaskId) : undefined;
    tasksCollection.update(move.taskId, (draft) => {
      draft.status = move.status;
      draft.position = positionBetween(before, after, draft.position);
    });
  },
  mutationFn: async (move) => {
    const result = await tasksRpc().call("boardMove", { ...move, authorName: "You" });
    if (!result.ok) throw new TaskWriteRefusedError(result.error.message);
    await writeServerTask(result.task);
  },
});

export function moveBoardTask(move: BoardMove): ReturnType<typeof boardMove> {
  const transaction = boardMove(move);
  trackLocalEdit(move.taskId, { status: move.status }, transaction.when("settled"));
  return transaction;
}

/** One row per requested task; the board joins these onto its cards. */
export interface AttachmentCount {
  taskId: string;
  count: number;
}

function taskIdsOf(where: Expression | undefined): string[] {
  const ids: string[] = [];
  for (const term of conjuncts(where)) {
    const field = term.type === "func" ? refName(term.args[0]) : null;
    const target = term.type === "func" ? value(term.args[1]) : undefined;
    if (
      field === "taskId" &&
      term.type === "func" &&
      term.name === "eq" &&
      typeof target === "string"
    ) {
      ids.push(target);
    } else if (
      field === "taskId" &&
      term.type === "func" &&
      term.name === "in" &&
      strings(target)
    ) {
      ids.push(...strings(target)!);
    } else {
      throw new UnsupportedSubsetError("attachment counts", term);
    }
  }
  return [...new Set(ids)];
}

/** Tasks a view asked to count whose count read failed. */
const uncountedTaskIds = new Set<string>();

/** Whether a view shows this task's attachment count, or tried to and failed. */
export function showsAttachmentCount(taskId: string): boolean {
  return attachmentCountsCollection.has(taskId) || uncountedTaskIds.has(taskId);
}

export async function countAttachments(taskIds: readonly string[]): Promise<AttachmentCount[]> {
  const pages = await Promise.all(
    chunks(taskIds).map((ids) => tasksRpc().call("countTaskAttachments", { taskIds: ids })),
  );
  return pages.flatMap((page) => page.counts);
}

export const attachmentCountsCollection = createCollection(
  queryCollectionOptions<AttachmentCount>({
    id: "attachment-counts",
    queryClient: tasksQueryClient,
    queryKey: ["attachmentCounts"],
    syncMode: "on-demand",
    getKey: (row) => row.taskId,
    // A card without its count still renders, the way it did before counts
    // were batched: an unavailable count reads as no attachments until a
    // later signal for that task counts it again.
    queryFn: async (context): Promise<AttachmentCount[]> => {
      const taskIds = taskIdsOf(context.meta?.loadSubsetOptions?.where);
      try {
        const counts = await countAttachments(taskIds);
        for (const taskId of taskIds) uncountedTaskIds.delete(taskId);
        return counts;
      } catch {
        // Keep counts a view already shows; mark the rest for the next signal.
        for (const taskId of taskIds) uncountedTaskIds.add(taskId);
        return taskIds.flatMap((taskId): AttachmentCount[] => {
          const shown: AttachmentCount | undefined = attachmentCountsCollection.get(taskId);
          return shown === undefined ? [] : [shown];
        });
      }
    },
  }),
);

export const ACTIVE_THREAD_STATUSES = [
  "starting",
  "working",
] as const satisfies readonly TaskThread["liveStatus"][];

export type TaskThreadsSubset =
  | { kind: "task"; taskId: string }
  | { kind: "thread"; threadId: string }
  | { kind: "active" };

/** Classify a `taskThreadsCollection` subset predicate for targeted invalidation. */
export function describeTaskThreadsSubset(where: unknown): TaskThreadsSubset | null {
  const [term, ...rest] = conjuncts(where as Expression | undefined);
  if (term?.type !== "func" || rest.length > 0) return null;
  const field = refName(term.args[0]);
  const target = value(term.args[1]);
  if (term.name === "eq" && field === "taskId" && typeof target === "string") {
    return { kind: "task", taskId: target };
  }
  if (term.name === "eq" && field === "threadId" && typeof target === "string") {
    return { kind: "thread", threadId: target };
  }
  const statuses = strings(target);
  if (
    term.name === "in" &&
    field === "liveStatus" &&
    statuses?.length === ACTIVE_THREAD_STATUSES.length &&
    ACTIVE_THREAD_STATUSES.every((status) => statuses.includes(status))
  ) {
    return { kind: "active" };
  }
  return null;
}

async function loadTaskThreads(where: Expression | undefined): Promise<TaskThread[]> {
  const subset = describeTaskThreadsSubset(where);
  const rpc = tasksRpc();
  if (subset?.kind === "task") {
    return (await rpc.call("listTaskThreads", { taskId: subset.taskId })).taskThreads;
  }
  if (subset?.kind === "thread") {
    return (await rpc.call("listTaskThreadsByThread", { threadId: subset.threadId })).taskThreads;
  }
  if (subset?.kind === "active") {
    return (await rpc.call("listActiveTaskThreads")).taskThreads;
  }
  throw new UnsupportedSubsetError("task threads", where!);
}

/** Task ↔ agent thread links: every task's live ones, one task's all, or one thread's. */
export const taskThreadsCollection = createCollection(
  queryCollectionOptions<TaskThread>({
    id: "task-threads",
    queryClient: tasksQueryClient,
    queryKey: ["taskThreads"],
    syncMode: "on-demand",
    getKey: (link) => link.id,
    queryFn: (context) => loadTaskThreads(context.meta?.loadSubsetOptions?.where),
  }),
);

export const OPEN_TASK_STATUSES: readonly TaskStatus[] = TASK_STATUSES.filter(
  (status) => status !== "done" && status !== "canceled",
);

export const CLOSED_TASK_STATUSES: readonly TaskStatus[] = ["done", "canceled"];

export async function resetTasksCollectionsForTest(): Promise<void> {
  writtenVersions.clear();
  uncountedTaskIds.clear();
  localEdits.clear();
  rememberedTaskRecords.clear();
  reconciling = null;
  queuedReconcile = null;
  // A live query still subscribed when its source is cleaned up replays its
  // subsets once the source restarts, so wait for unmounted ones to collect.
  const sources = [tasksCollection, attachmentCountsCollection, taskThreadsCollection];
  for (let waited = 0; waited < 1_000 && sources.some((source) => source.subscriberCount > 0);) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    waited += 5;
  }
  await Promise.all([
    tasksCollection.cleanup(),
    attachmentCountsCollection.cleanup(),
    taskThreadsCollection.cleanup(),
  ]);
}
