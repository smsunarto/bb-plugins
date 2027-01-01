/**
 * Captain's view of its tasks: Linear issues, read and written through the
 * `linear-agent` plugin. `native-tasks.ts` implements it over `tasks-v2.ts`,
 * the only module that calls the plugin.
 */

export const TASKS_PLUGIN_ID = "linear-agent";
export const TASKS_DEADLINE_MS = 10_000;

/** One bound repo of one Captain, as the project its tasks live in. */
export type TasksProject = {
  id: string;
  name: string;
  /** The Linear team key, such as `BBP`. */
  prefix: string;
  // Keep the wire client usable by the ES2022 wrapper without importing Captain storage.
  native: {
    captainId: string;
    repo: {
      bbProjectId: string;
      linearOrganizationId?: string | null;
      linearTeamId?: string | null;
    };
  };
};

export type TasksTask = {
  id: string;
  key: string;
  title: string;
  status: string;
  updatedAt: string;
  projectId?: string;
  parentId?: string | null;
  url?: string | null;
  description?: string;
  /** `urgent`, `high`, `medium`, `low` or `none`. */
  priority?: string;
  statusChangedAt?: string | null;
  organizationId?: string;
  teamId?: string;
};

export type TasksAttachment = {
  id: string;
  fileName: string;
  commentId?: string | null;
  mime?: string;
  sizeBytes?: number;
  isImage?: boolean;
};

export type TaskFieldValue = {
  key: string;
  value: string;
  head: string | null;
  writtenAt: string;
  /** When Captain last recorded it, in ms. */
  recordedAt?: number;
};

/** One attached thread on one task, as `nativeCrew` joins it. */
export type CrewRow = {
  threadId: string;
  presetName: string;
  liveStatus: string;
  attachedAt: string;
  updatedAt: string;
  task: TasksTask;
  parentTask: TasksTask | null;
};

/** The statuses of a task still open to work: not done or canceled. */
export const OPEN_STATUSES = ["backlog", "todo", "in_progress", "in_review"] as const;
export const ALL_STATUSES = [...OPEN_STATUSES, "done", "canceled"] as const;
/** The statuses of a task currently under way, as the Captain banner lists them. */
export const ACTIVE_STATUSES = ["in_progress", "in_review"] as const;

/** Tasks' own cap on `listTasks` task ids per call. */
export const TASK_IDS_MAX = 500;

/** A `listTasks` read: one project's tasks, the given tasks, or the given tasks in one project. */
export type TasksPageQuery = {
  projectId?: string;
  /** At most `TASK_IDS_MAX`. */
  taskIds?: readonly string[];
  limit: number;
  cursor?: string;
  search?: string;
  statuses?: readonly string[];
};

export type Evidence =
  | { kind: "asked" | "answered" | "superseded"; askId: string }
  | { kind: "done" | "canceled"; reason: string }
  | { kind: "verdict"; field: string; value: string; head: string | null; reason: string }
  | {
      kind: "report" | "milestone";
      role: string;
      obligationSeq?: number;
      token?: string;
      wake: string | null;
    };

export type TasksComment = {
  parentId?: string | null;
  id: string;
  body: string;
  authorName: string;
  kind: string;
  threadId: string | null;
  createdAt: string;
  attachments: TasksAttachment[];
};

export type TasksTaskPullRequests = {
  pullRequests: {
    url: string;
    number: number;
    title: string;
    state: "open" | "draft" | "merged" | "closed";
    threadIds: string[];
  }[];
  unavailableThreadIds: string[];
};

export type CreateTasksTaskInput = {
  adoptThread?: string;
  projectId: string;
  title: string;
  description: string;
  status: string;
  priority?: string;
};

/** Tasks' own cap on `crewSnapshot` thread ids per call. */
export const SNAPSHOT_MAX_THREADS = 500;

/** Tasks did not answer, or refused: the message says which. */
export class TasksError extends Error {
  /** The deadline fired: Tasks may still have done the work. */
  readonly timedOut: boolean;
  constructor(message: string, options: { cause: unknown; timedOut: boolean }) {
    super(message, { cause: options.cause });
    this.timedOut = options.timedOut;
  }
}

export type TasksClient = {
  /** The client narrowed to one Captain's bound repos, or to one of them. */
  forCaptain: (captainId: string, bbProjectId?: string) => TasksClient;
  listProjects: () => Promise<TasksProject[]>;
  getTaskByKey: (taskKey: string) => Promise<TasksTask | null>;
  getTask: (taskId: string) => Promise<TasksTask | null>;
  /** One page of tasks, open ones unless `statuses` narrows it; `nextCursor` is null after the last. */
  listOpenTasks: (
    query: TasksPageQuery,
  ) => Promise<{ tasks: TasksTask[]; nextCursor: string | null }>;
  listSubtasks: (taskId: string) => Promise<TasksTask[]>;
  /** Attachments owned directly by one task. */
  listAttachments: (taskId: string) => Promise<TasksAttachment[]>;
  /** A task's attachments and its comments'. */
  allAttachments: (taskId: string) => Promise<TasksAttachment[]>;
  taskThreads: (
    taskId: string,
  ) => Promise<{ threadId: string; liveStatus: string; presetName?: string | undefined }[]>;
  /** Pull requests associated with a task's threads. */
  listTaskPullRequests: (taskId: string) => Promise<TasksTaskPullRequests>;
  listComments: (
    taskId: string,
    signal?: AbortSignal,
    files?: TasksAttachment[],
  ) => Promise<TasksComment[]>;
  createTask: (input: CreateTasksTaskInput) => Promise<TasksTask>;
  updateTaskStatus: (input: {
    taskId: string;
    status: string;
    /** Leave the task alone when a fresh read shows it in no such status. */
    from?: readonly string[];
    authorName: string;
    delegate?: "app" | null;
  }) => Promise<TasksTask>;
  setTaskDelegate: (
    input: { taskId: string; delegate: "app" | null },
    signal?: AbortSignal,
  ) => Promise<void>;
  attachThread: (
    input: { taskId: string; threadId: string; presetName: string },
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Take a thread off a task, as a move to another Captain does with its old task. */
  detachThread: (input: { taskId: string; threadId: string }) => Promise<void>;
  createComment: (input: {
    evidence?: Evidence;
    taskId: string;
    body: string;
    author: string;
    threadId: string;
  }) => Promise<{ id: string }>;
  reserveAskComment: (
    kind: "asked" | "answered",
    task: Pick<TasksTask, "id" | "key" | "organizationId" | "teamId">,
    askId: string,
    body: string,
    author: string,
  ) => void;
  /** Keep a report durably, without a call to Linear, for `recoverWrites` to post once. */
  reserveReport: (
    task: Pick<TasksTask, "id" | "key" | "organizationId" | "teamId">,
    comment: { body: string; evidence: Evidence; author: string; threadId: string },
  ) => void;
  recoverWrites: (signal?: AbortSignal) => Promise<void>;
  /** Each thread's task rows; `complete` is false when a team could not be read in full. */
  nativeCrew: (
    threadIds: readonly string[],
    signal?: AbortSignal,
    deniedProjects?: Map<string, string>,
  ) => Promise<{ rows: CrewRow[]; complete: boolean }>;
  watchBinding: (captainId: string, signal: AbortSignal, notify: () => void) => void;
  deniedProjects: (captainId: string) => Map<string, string>;
  snapshotTask: (id: string) => Promise<TasksTask | null>;
  snapshotTasks: (
    ids: readonly string[],
    signal?: AbortSignal,
    deniedProjects?: Map<string, string>,
  ) => Promise<Map<string, TasksTask>>;
  issueUrl: (captainId: string, id: string, stored?: string | null) => string | null;
  /** Whether a failed read of a project's tasks only means that Tasks is still loading them. */
  stillLoading: (projectId: string, error: unknown) => boolean;
  /** The same for a failed read of this Captain's crew. */
  crewLoading: (error: unknown) => boolean;
  projectSnapshot: (
    projectId: string,
    statuses: readonly string[],
  ) => Promise<{ tasks: TasksTask[]; truncated: boolean }>;
};

export const tasksFor = (tasks: TasksClient, captainId: string, bbProjectId?: string) =>
  tasks.forCaptain(captainId, bbProjectId);

/** Every task of a query, page by page. Rejects when any page fails, so a partial list never looks complete. */
export async function readTaskPages(
  client: Pick<TasksClient, "listOpenTasks">,
  query: Omit<TasksPageQuery, "limit" | "cursor">,
): Promise<TasksTask[]> {
  const tasks: TasksTask[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listOpenTasks({
      ...query,
      limit: TASK_IDS_MAX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    tasks.push(...page.tasks);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return tasks;
}

/** The given tasks that are in `statuses`, in batches of `TASK_IDS_MAX`. No ids, no call. */
export async function readTasksById(
  client: Pick<TasksClient, "listOpenTasks">,
  ids: readonly string[],
  statuses: readonly string[],
): Promise<TasksTask[]> {
  const tasks: TasksTask[] = [];
  for (let start = 0; start < ids.length; start += TASK_IDS_MAX) {
    const taskIds = ids.slice(start, start + TASK_IDS_MAX);
    tasks.push(...(await readTaskPages(client, { taskIds, statuses })));
  }
  return tasks;
}

export async function delegateTask(
  tasks: TasksClient,
  task: Pick<TasksTask, "id" | "key">,
  delegate: "app" | null,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    await tasks.setTaskDelegate({ taskId: task.id, delegate }, signal);
    return null;
  } catch (error) {
    if (signal?.aborted || !(error instanceof TasksError)) throw error;
    return `warning: could not ${delegate ? "delegate" : "clear delegation for"} ${task.key}: ${error.message}`;
  }
}
