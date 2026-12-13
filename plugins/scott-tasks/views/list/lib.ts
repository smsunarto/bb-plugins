import {
  TASK_STATUSES,
  type Label,
  type Task,
  type TaskPriority,
  type TaskStatus,
} from "../../shared/contract.js";
import type { TaskSort } from "../../shared/pagination.js";
import { sortTasks } from "../../shared/sort.js";
import { threadAgentName } from "../../shared/task-thread.js";

export const STATUS_LABELS: Record<TaskStatus, string> = {
  backlog: "Backlog",
  todo: "Todo",
  in_progress: "In Progress",
  in_review: "In Review",
  done: "Done",
  canceled: "Canceled",
};

export const PRIORITY_LABELS: Record<TaskPriority, string> = {
  urgent: "Urgent",
  high: "High",
  medium: "Medium",
  low: "Low",
  none: "No priority",
};

export const SORT_LABELS: Record<TaskSort, string> = {
  manual: "Manual",
  priority: "Priority",
  due: "Due date",
};

interface StatusGroup {
  status: TaskStatus;
  tasks: Task[];
}

export function groupTasksByStatus(tasks: readonly Task[]): StatusGroup[] {
  const byStatus = new Map<TaskStatus, Task[]>();
  for (const task of tasks) {
    const bucket = byStatus.get(task.status);
    if (bucket) bucket.push(task);
    else byStatus.set(task.status, [task]);
  }
  return TASK_STATUSES.flatMap((status) => {
    const bucket = byStatus.get(status);
    return bucket ? [{ status, tasks: bucket }] : [];
  });
}

export interface LabelFilterOption {
  name: string;
  color: string;
  labelIds: string[];
}

export function labelFilterOptions(labels: readonly Label[]): LabelFilterOption[] {
  const byName = new Map<string, LabelFilterOption>();
  for (const label of labels) {
    const existing = byName.get(label.name);
    if (existing) existing.labelIds.push(label.id);
    else
      byName.set(label.name, {
        name: label.name,
        color: label.color,
        labelIds: [label.id],
      });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function selectedLabelIds(
  options: readonly LabelFilterOption[],
  selectedNames: readonly string[],
): string[] {
  const selected = new Set(selectedNames);
  return options.filter((option) => selected.has(option.name)).flatMap((option) => option.labelIds);
}

const monthAndDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const monthDayAndYear = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
});

function formatRowDate(date: Date, today: Date): string {
  if (Number.isNaN(date.getTime())) return "Invalid Date";
  return (date.getFullYear() === today.getFullYear() ? monthAndDay : monthDayAndYear).format(date);
}

export function formatDueDate(dueDate: string, today = new Date()): string {
  return formatRowDate(new Date(`${dueDate}T00:00:00`), today);
}

export function formatUpdatedAt(updatedAt: string, today = new Date()): string {
  return formatRowDate(new Date(updatedAt), today);
}

/** One wording for working agents, shared by list rows, board cards and the detail rail. */
export function activeWorkLabel(
  threads: readonly { liveStatus: string; presetName: string }[],
): string {
  const [only] = threads;
  if (threads.length === 1 && only) {
    return `${threadAgentName(only)} · ${only.liveStatus === "starting" ? "Starting" : "Working"}`;
  }
  return `${threads.length} agents working`;
}

interface LabelOverflow<T> {
  visible: T[];
  hidden: T[];
}

export function partitionLabels<T>(labels: readonly T[], maxVisible: number): LabelOverflow<T> {
  if (labels.length <= maxVisible) {
    return { visible: [...labels], hidden: [] };
  }
  return {
    visible: labels.slice(0, maxVisible),
    hidden: labels.slice(maxVisible),
  };
}

export function localIsoDate(daysFromNow: number): string {
  const date = new Date();
  date.setDate(date.getDate() + daysFromNow);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Past its due date and still open. Compares local calendar days, so a task due today is not overdue. */
export function isTaskOverdue(
  task: { dueDate: string | null; status: string },
  today: string = localIsoDate(0),
): boolean {
  return (
    task.dueDate !== null &&
    task.status !== "done" &&
    task.status !== "canceled" &&
    task.dueDate < today
  );
}

export const DUE_DATE_PRESETS: readonly [label: string, days: number][] = [
  ["Today", 0],
  ["Tomorrow", 1],
  ["Next week", 7],
];

export function matchesFilters(
  task: Task,
  statuses: readonly TaskStatus[],
  priorities: readonly TaskPriority[],
  labelIds: readonly string[] | null,
): boolean {
  return (
    (statuses.length === 0 || statuses.includes(task.status)) &&
    (priorities.length === 0 || priorities.includes(task.priority)) &&
    (labelIds === null ||
      (labelIds.length > 0 && task.labelIds.some((id) => labelIds.includes(id))))
  );
}

function matchesSearch(task: Task, needle: string): boolean {
  if (needle === "") return true;
  return task.key.toLowerCase().includes(needle) || task.title.toLowerCase().includes(needle);
}

export function widestKeysByPrefix(tasks: readonly Task[]): string[] {
  const widest = new Map<string, string>();
  for (const task of tasks) {
    const prefix = task.key.slice(0, task.key.lastIndexOf("-"));
    const current = widest.get(prefix);
    if (current === undefined || task.key.length > current.length) {
      widest.set(prefix, task.key);
    }
  }
  return [...widest.values()];
}

export interface TaskMatchCriteria {
  statuses: readonly TaskStatus[];
  priorities: readonly TaskPriority[];
  labelIds: readonly string[] | null;
  /** Trimmed and lowercased once per search. */
  needle: string;
  activeIds: ReadonlySet<string> | null;
}

function isFiltering(criteria: TaskMatchCriteria): boolean {
  return (
    criteria.needle !== "" ||
    criteria.statuses.length > 0 ||
    criteria.priorities.length > 0 ||
    criteria.labelIds !== null ||
    criteria.activeIds !== null
  );
}

export function parentIsForcedOpen(
  parentId: string,
  criteria: TaskMatchCriteria,
  visibleChildren: ReadonlyMap<string, readonly Task[]>,
): boolean {
  return isFiltering(criteria) && (visibleChildren.get(parentId)?.length ?? 0) > 0;
}

export function parentIsOpen(
  parentId: string,
  expanded: readonly string[],
  criteria: TaskMatchCriteria,
  visibleChildren: ReadonlyMap<string, readonly Task[]>,
): boolean {
  return expanded.includes(parentId) || parentIsForcedOpen(parentId, criteria, visibleChildren);
}

function taskMatches(task: Task, criteria: TaskMatchCriteria): boolean {
  return (
    (criteria.activeIds === null || criteria.activeIds.has(task.id)) &&
    matchesFilters(task, criteria.statuses, criteria.priorities, criteria.labelIds) &&
    matchesSearch(task, criteria.needle)
  );
}

export function childrenByParent(tasks: readonly Task[]): ReadonlyMap<string, Task[]> {
  const result = new Map<string, Task[]>();
  for (const task of tasks) {
    if (task.parentTaskId === null) continue;
    const children = result.get(task.parentTaskId) ?? [];
    children.push(task);
    result.set(task.parentTaskId, children);
  }
  return result;
}

export function visibleChildrenByParent(
  grouped: ReadonlyMap<string, readonly Task[]>,
  criteria: TaskMatchCriteria,
  sort: TaskSort,
): ReadonlyMap<string, Task[]> {
  const result = new Map<string, Task[]>();
  for (const [parentId, children] of grouped) {
    result.set(
      parentId,
      sortTasks(
        children.filter((child) => taskMatches(child, criteria)),
        sort,
      ),
    );
  }
  return result;
}

export function displayRows(
  rows: readonly Task[],
  criteria: TaskMatchCriteria,
  visibleChildren: ReadonlyMap<string, readonly Task[]>,
) {
  // A matching child can keep an unmatched parent visible. Decide its styling
  // and the match count here so neither counting nor scrolling repeats the search.
  const mutedParentIds = new Set<string>();
  if (!isFiltering(criteria)) return { tasks: rows, count: rows.length, mutedParentIds };
  const tasks: Task[] = [];
  let count = 0;
  for (const task of rows) {
    const childCount = visibleChildren.get(task.id)?.length ?? 0;
    if (taskMatches(task, criteria)) count++;
    else if (childCount > 0) mutedParentIds.add(task.id);
    else continue;
    tasks.push(task);
    count += childCount;
  }
  return { tasks, count, mutedParentIds };
}

/** Progress includes filtered-out children. Equal labels keep memoized rows stable across edits. */
export function subTaskProgress(all: ReadonlyMap<string, readonly Task[]>) {
  const progress = new Map<string, string>();
  for (const [parentId, children] of all) {
    let done = 0;
    for (const child of children) if (child.status === "done") done++;
    progress.set(parentId, `${done}/${children.length}`);
  }
  return progress;
}
