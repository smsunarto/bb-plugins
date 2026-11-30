import { createCollection, createOptimisticAction, type IR } from "@tanstack/react-db";
import { queryCollectionOptions } from "@tanstack/query-db-collection";
import { replaceEqualDeep } from "@tanstack/react-query";
import {
  TASK_STATUSES,
  type Task,
  type TaskPriority,
  type TaskStatus,
  type TaskThread,
} from "../shared/contract.js";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/pagination.js";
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
  taskKey?: string;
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

export function readTaskSubset(where: Expression | undefined): TaskSubset {
  const subset: TaskSubset = {};
  for (const term of conjuncts(where)) {
    const labelIds = labelIdsOf(term);
    if (labelIds !== null) {
      subset.labelIds = labelIds;
      continue;
    }
    if (term.type !== "func") throw new UnsupportedSubsetError("tasks", term);
    const [left, right] = term.args;
    const field = refName(left);
    if (term.name === "isNull" && field === "parentTaskId") {
      subset.parentTaskId = null;
    } else if (term.name === "eq" && typeof value(right) === "string") {
      const target = value(right) as string;
      if (field === "id") subset.taskId = target;
      else if (field === "key") subset.taskKey = target;
      else if (field === "projectId") subset.projectId = target;
      else if (field === "parentTaskId") subset.parentTaskId = target;
      else throw new UnsupportedSubsetError("tasks", term);
    } else if (term.name === "in" && strings(value(right)) !== null) {
      const targets = strings(value(right))!;
      if (field === "id") subset.taskIds = targets;
      else if (field === "parentTaskId") subset.parentTaskIds = targets;
      else if (field === "status") subset.statuses = targets as TaskStatus[];
      else if (field === "priority") subset.priorities = targets as TaskPriority[];
      else throw new UnsupportedSubsetError("tasks", term);
    } else {
      throw new UnsupportedSubsetError("tasks", term);
    }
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

type TaskListInput = Omit<TaskSubset, "taskId" | "taskKey" | "parentTaskIds">;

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
    const { task } = await rpc.call("getTaskByKey", { taskKey: subset.taskKey });
    return task === null ? [] : [task];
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

/**
 * Write a task the server returned, unless the collection already holds a
 * newer version: a late realtime read or an out-of-order write response
 * never replaces what a later write or refresh delivered.
 */
export async function writeServerTask(task: Task): Promise<void> {
  const known = Math.max(
    writtenVersions.get(task.id) ?? Number.NEGATIVE_INFINITY,
    versionOf(tasksCollection.get(task.id)),
  );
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

/** Task ids a surface keeps after its query released them, such as the pager's list. */
const rememberedTaskIds = new Set<() => readonly string[]>();

export function rememberTaskRecords(ids: () => readonly string[]) {
  rememberedTaskIds.add(ids);
  return () => {
    rememberedTaskIds.delete(ids);
  };
}

let reconciling: Promise<void> | null = null;
let reconcileAgain = false;

async function readRememberedTaskRecords(): Promise<void> {
  const ids = [...new Set([...rememberedTaskIds].flatMap((remembered) => remembered()))];
  if (ids.length === 0) return;
  const found = new Map(
    (await listAllTasks(tasksRpc(), { taskIds: ids })).map((task) => [task.id, task]),
  );
  for (const id of ids) {
    const task = found.get(id);
    if (task === undefined) {
      await deleteServerTask(id);
      continue;
    }
    // A write or patch that landed during the read already told listeners a newer key.
    const known = Math.max(
      writtenVersions.get(id) ?? Number.NEGATIVE_INFINITY,
      versionOf(tasksCollection.get(id)),
    );
    if (versionOf(task) < known) continue;
    for (const listener of taskRecordListeners) listener(id, task.key);
  }
}

/**
 * Re-read remembered tasks after a refresh or a change that does not name its
 * tasks (a reconnect, a project delete), whose deletions and renames no
 * mounted query would report. A call during a read queues one more.
 */
export function reconcileRememberedTaskRecords(): Promise<void> {
  if (reconciling) {
    reconcileAgain = true;
    return reconciling;
  }
  reconciling = readRememberedTaskRecords().finally(() => {
    reconciling = null;
    if (reconcileAgain) {
      reconcileAgain = false;
      void reconcileRememberedTaskRecords().catch(() => {});
    }
  });
  return reconciling;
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
          const result = await tasksRpc().call("updateTask", {
            taskId: mutation.original.id,
            ...taskEdit(mutation.changes),
          });
          if (!result.ok) throw new TaskWriteRefusedError(result.error.message);
          await writeServerTask(result.task);
        }),
      );
      return { refetch: false };
    },
  }),
);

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

export function localEditCount(taskId: string): number {
  return localEdits.get(taskId) ?? 0;
}

function countLocalEdit(taskId: string): void {
  localEdits.set(taskId, localEditCount(taskId) + 1);
}

/**
 * Whether a task's fields differ between two reads. The server stamps
 * `updatedAt` and re-derives `position` when it confirms an edit, so neither
 * counts; collection metadata such as `$hasPendingWrites` is ignored too.
 */
export function taskFieldsChanged(before: Task, after: Task): boolean {
  return TASK_FIELDS.some(
    (field) => replaceEqualDeep(before[field], after[field]) !== before[field],
  );
}

const TASK_FIELDS = [
  "id",
  "projectId",
  "number",
  "key",
  "title",
  "description",
  "status",
  "priority",
  "dueDate",
  "parentTaskId",
  "createdAt",
  "labelIds",
] as const satisfies readonly Exclude<keyof Task, "position" | "updatedAt">[];

export function editTask(taskId: string, edit: TaskEdit): Promise<unknown> {
  if (!tasksCollection.has(taskId)) return Promise.reject(new TaskGoneError());
  countLocalEdit(taskId);
  const transaction = tasksCollection.update(taskId, (draft) => {
    Object.assign(draft, edit);
  });
  return transaction.when("settled");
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
export const moveBoardTask = createOptimisticAction<BoardMove>({
  onMutate: (move) => {
    countLocalEdit(move.taskId);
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
  rememberedTaskIds.clear();
  reconciling = null;
  reconcileAgain = false;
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
