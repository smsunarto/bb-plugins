import {
  EMPTY_STATE,
  type Task,
  type TaskState,
  type TaskStatus,
} from "../../shared/rpiv-todo-types.ts";

function isStatus(value: unknown): value is TaskStatus {
  return (
    value === "pending" || value === "in_progress" || value === "completed" || value === "deleted"
  );
}

const LEGAL: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["pending", "in_progress", "completed", "deleted"],
  in_progress: ["in_progress", "pending", "completed", "deleted"],
  completed: ["completed", "pending", "in_progress", "deleted"],
  deleted: ["deleted"],
};

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function asNumberList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: number[] = [];
  for (const item of value) {
    const n = asNumber(item);
    if (n === undefined) return undefined;
    out.push(n);
  }
  return out;
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/**
 * Replay completed `todo` tool arguments through the same state machine as
 * `@juicesharp/rpiv-todo`. Failed mutations are skipped so ids stay aligned
 * with the extension's `nextId`.
 */
export function replayTodoArgs(
  calls: readonly Record<string, unknown>[],
  initial?: TaskState,
): TaskState {
  let state: TaskState = initial ?? { tasks: [], nextId: EMPTY_STATE.nextId };
  for (const args of calls) {
    const next = applyArgs(state, args);
    if (next) state = next;
  }
  return state;
}

function applyArgs(state: TaskState, args: Record<string, unknown>): TaskState | null {
  const action = args.action;
  switch (action) {
    case "create":
      return applyCreate(state, args);
    case "update":
      return applyUpdate(state, args);
    case "delete":
      return applyDelete(state, args);
    case "clear":
      return { tasks: [], nextId: 1 };
    case "list":
    case "get":
      return state;
    default:
      return null;
  }
}

function applyCreate(state: TaskState, args: Record<string, unknown>): TaskState | null {
  const subject = asOptionalString(args.subject)?.trim();
  if (!subject) return null;
  const blockedBy = asNumberList(args.blockedBy);
  if (args.blockedBy !== undefined && blockedBy === undefined) return null;
  if (blockedBy) {
    for (const dep of blockedBy) {
      const depTask = state.tasks.find((task) => task.id === dep);
      if (!depTask || depTask.status === "deleted") return null;
    }
  }
  const task: Task = {
    id: state.nextId,
    subject,
    status: "pending",
  };
  const description = asOptionalString(args.description);
  const activeForm = asOptionalString(args.activeForm);
  const owner = asOptionalString(args.owner);
  if (description) task.description = description;
  if (activeForm) task.activeForm = activeForm;
  if (blockedBy?.length) task.blockedBy = blockedBy;
  if (owner) task.owner = owner;
  return { tasks: [...state.tasks, task], nextId: state.nextId + 1 };
}

/** Whether update args change anything: a field, the status, or a blocker list. */
function hasUpdateMutation(args: Record<string, unknown>): boolean {
  const nonEmpty = (value: unknown) => Array.isArray(value) && value.length > 0;
  return (
    UPDATE_FIELDS.some((field) => args[field] !== undefined) ||
    args.status !== undefined ||
    nonEmpty(args.addBlockedBy) ||
    nonEmpty(args.removeBlockedBy)
  );
}

const UPDATE_FIELDS = ["subject", "description", "activeForm", "owner"] as const;

/** The task's next status, or null when the requested one is invalid or not a legal move. */
function nextStatus(current: Task, requested: unknown): TaskStatus | null {
  if (requested === undefined) return current.status;
  if (!isStatus(requested) || !LEGAL[current.status].includes(requested)) return null;
  return requested;
}

/** The task's blockers after the removals and additions, or null when the args are invalid. */
function nextBlockedBy(
  state: TaskState,
  current: Task,
  args: Record<string, unknown>,
): number[] | null {
  let blockedBy = current.blockedBy ? [...current.blockedBy] : [];
  const removeBlockedBy = asNumberList(args.removeBlockedBy);
  if (args.removeBlockedBy !== undefined && removeBlockedBy === undefined) return null;
  if (removeBlockedBy?.length) {
    const drop = new Set(removeBlockedBy);
    blockedBy = blockedBy.filter((dep) => !drop.has(dep));
  }
  const addBlockedBy = asNumberList(args.addBlockedBy);
  if (args.addBlockedBy !== undefined && addBlockedBy === undefined) return null;
  for (const dep of addBlockedBy ?? []) {
    if (dep === current.id) return null;
    const depTask = state.tasks.find((task) => task.id === dep);
    if (!depTask || depTask.status === "deleted") return null;
    if (!blockedBy.includes(dep)) blockedBy.push(dep);
  }
  return blockedBy;
}

function applyUpdate(state: TaskState, args: Record<string, unknown>): TaskState | null {
  const id = asNumber(args.id);
  if (id === undefined) return null;
  const idx = state.tasks.findIndex((task) => task.id === id);
  const current = state.tasks[idx];
  if (!current || !hasUpdateMutation(args)) return null;

  const status = nextStatus(current, args.status);
  if (status === null) return null;
  const blockedBy = nextBlockedBy(state, current, args);
  if (blockedBy === null) return null;

  const updated: Task = { ...current, status };
  for (const field of UPDATE_FIELDS) {
    if (args[field] === undefined) continue;
    const value = asOptionalString(args[field]);
    if (value === undefined) return null;
    updated[field] = value;
  }
  updated.blockedBy = blockedBy.length ? blockedBy : undefined;

  const tasks = [...state.tasks];
  tasks[idx] = updated;
  return { tasks, nextId: state.nextId };
}

function applyDelete(state: TaskState, args: Record<string, unknown>): TaskState | null {
  const id = asNumber(args.id);
  if (id === undefined) return null;
  const idx = state.tasks.findIndex((task) => task.id === id);
  if (idx === -1) return null;
  const current = state.tasks[idx];
  if (!current) return null;
  if (current.status === "deleted") return null;
  const tasks = [...state.tasks];
  tasks[idx] = { ...current, status: "deleted" };
  return { tasks, nextId: state.nextId };
}
