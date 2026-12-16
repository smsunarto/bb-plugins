import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { errorMessage } from "./deadline.ts";
import type { PresetSpec } from "./roles.ts";

/**
 * The only module that calls `scott-tasks`. Each call is an HTTP request with
 * a deadline. The schemas name only the fields Captain reads and are not
 * strict, so fields Tasks adds later pass through.
 */

export const TASKS_PLUGIN_ID = "scott-tasks";
export const TASKS_DEADLINE_MS = 10_000;

export const TASKS_PREFIX = /^[A-Z][A-Z0-9]{0,9}$/u;
const DEFAULT_PROJECT_COLOR = "blue";

const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  prefix: z.string(),
  linkedBbProjectId: z.string().nullable(),
});
export type TasksProject = z.infer<typeof projectSchema> & {
  // Keep the wire client usable by the ES2022 wrapper without importing Captain storage.
  native?: {
    captainId: string;
    repo: {
      bbProjectId: string;
      linearOrganizationId?: string | null;
      linearTeamId?: string | null;
    };
  };
};

const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
  reasoningLevel: z.string().optional(),
  serviceTier: z.string().nullable().optional(),
  permissionMode: z.string().optional(),
  environmentKind: z.string().optional(),
  baseBranch: z.string().nullable().optional(),
  machineId: z.string().nullable().optional(),
  instructions: z.string().optional(),
});
export type TasksPreset = z.infer<typeof presetSchema>;

/** What `createPreset` takes: a role's spec, or a later rung copied from rung 1's preset. */
export type PresetInput = Omit<PresetSpec, "permissionMode" | "environmentKind"> & {
  permissionMode: string;
  environmentKind: string;
  serviceTier?: string | null;
  baseBranch?: string | null;
  machineId?: string | null;
  instructions?: string;
};

const taskSchema = z.object({
  url: z.string().nullable().optional(),
  parentId: z.string().nullable().optional(),
  id: z.string(),
  projectId: z.string().optional(),
  key: z.string(),
  title: z.string(),
  description: z.string().optional(),
  status: z.string(),
  /** Tasks' `urgent`, `high`, `medium`, `low` or `none`; absent from an older Tasks. */
  priority: z.string().optional(),
  updatedAt: z.string(),
});
export type TasksTask = z.infer<typeof taskSchema> & { organizationId?: string; teamId?: string };

const attachmentSchema = z.object({
  owner: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("task"), taskId: z.string() }),
      z.object({ kind: z.literal("comment"), commentId: z.string() }),
    ])
    .optional(),
  mime: z.string().optional(),
  sizeBytes: z.number().nonnegative().optional(),
  isImage: z.boolean().optional(),
  id: z.string(),
  fileName: z.string(),
});
export type TasksAttachment = z.infer<typeof attachmentSchema> & { commentId?: string | null };

const snapshotTaskSchema = taskSchema.extend({ statusChangedAt: z.string().optional() });
export type TaskFieldValue = {
  key: string;
  value: string;
  head: string | null;
  writtenAt: string;
};

/** One attached thread on one task, as `crewSnapshot` joins it. */
const crewRowSchema = z.object({
  threadId: z.string(),
  presetName: z.string(),
  liveStatus: z.string(),
  attachedAt: z.string(),
  updatedAt: z.string(),
  task: snapshotTaskSchema,
  parentTask: snapshotTaskSchema.nullable(),
  lastNotifyingComment: z
    .object({
      id: z.string(),
      createdAt: z.string(),
      delivery: z.object({ state: z.string(), reason: z.string().optional() }),
    })
    .nullable(),
});
export type CrewRow = z.infer<typeof crewRowSchema>;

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

const taskPullRequestSchema = z.object({
  url: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
  threadIds: z.array(z.string()).default([]),
});
const taskPullRequestsSchema = z.object({
  pullRequests: z.array(taskPullRequestSchema),
  unavailableThreadIds: z.array(z.string()).default([]),
});
export type TasksTaskPullRequests = z.infer<typeof taskPullRequestsSchema>;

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

/** BB 0.50 serializes Tasks' thrown cursor error as a handler error with its message. */
export function isStaleTasksCursor(error: unknown): boolean {
  if (!(error instanceof TasksError) || error.timedOut) return false;
  const cause: unknown = error.cause;
  if (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "stale_cursor"
  ) {
    return true;
  }
  return (
    cause instanceof Error &&
    cause.message.endsWith(
      "task-list data changed after this cursor was issued; restart pagination without --cursor",
    )
  );
}

export type TasksClient = Pick<TasksRpcClient, keyof TasksRpcClient> & {
  setTaskDelegate?: (
    input: { taskId: string; delegate: "app" | null },
    signal?: AbortSignal,
  ) => Promise<void>;
  watchBinding?: (captainId: string, signal: AbortSignal, notify: () => void) => void;
  deniedProjects?: (captainId: string) => Map<string, string>;
  snapshotTask?: (id: string) => Promise<TasksTask | null>;
  snapshotTasks?: (
    ids: readonly string[],
    signal?: AbortSignal,
    deniedProjects?: Map<string, string>,
  ) => Promise<Map<string, TasksTask>>;
  issueUrl?: (captainId: string, id: string, stored?: string | null) => string | null;
  projectSnapshot?: (
    projectId: string,
    statuses: readonly string[],
  ) => Promise<{ tasks: TasksTask[]; truncated: boolean }>;
  allAttachments?: (taskId: string) => Promise<TasksAttachment[]>;
  reserveAskComment?: (
    kind: "asked" | "answered",
    task: Pick<TasksTask, "id" | "key" | "organizationId" | "teamId">,
    askId: string,
    body: string,
    author: string,
  ) => void;
  recoverWrites?: (signal?: AbortSignal) => Promise<void>;
  nativeCrew?: (
    threadIds: readonly string[],
    signal?: AbortSignal,
    deniedProjects?: Map<string, string>,
  ) => Promise<{ rows: CrewRow[]; complete: boolean }>;
  forCaptain?: (captainId: string, bbProjectId?: string) => TasksClient;
};

export function tasksFor(tasks: TasksClient, captainId: string, bbProjectId?: string) {
  return tasks.forCaptain?.(captainId, bbProjectId) ?? tasks;
}

export async function delegateTask(
  tasks: TasksClient,
  task: Pick<TasksTask, "id" | "key">,
  delegate: "app" | null,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    await tasks.setTaskDelegate?.({ taskId: task.id, delegate }, signal);
    return null;
  } catch (error) {
    if (signal?.aborted || !(error instanceof TasksError)) throw error;
    return `warning: could not ${delegate ? "delegate" : "clear delegation for"} ${task.key}: ${error.message}`;
  }
}

const threadIdSchema = z.object({ threadId: z.string() });
const taskListSchema = z.array(taskSchema);
const taskThreadListSchema = z.array(
  z.object({ threadId: z.string(), liveStatus: z.string(), presetName: z.string().optional() }),
);
const commentListSchema = z.array(
  z.object({
    id: z.string(),
    body: z.string(),
    authorName: z.string(),
    createdAt: z.string().optional(),
    attachments: z.array(attachmentSchema).optional(),
    source: z
      .object({ kind: z.string().optional(), threadId: z.string().optional() })
      .partial()
      .optional()
      .catch(undefined),
  }),
);
const mutateResultSchema = z.union([
  z.object({ ok: z.literal(true), task: taskSchema }),
  z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
]);

class TasksRpcClient {
  readonly #bb: Pick<BbPluginApi, "sdk">;
  readonly #deadlineMs: number;

  constructor(bb: Pick<BbPluginApi, "sdk">, deadlineMs: number) {
    this.#bb = bb;
    this.#deadlineMs = deadlineMs;
  }

  async #call<T>(
    method: string,
    input: unknown,
    outputSchema: z.ZodType<T>,
    outer?: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(this.#deadlineMs);
    const signal = outer === undefined ? deadline : AbortSignal.any([deadline, outer]);
    try {
      return await this.#bb.sdk.plugins.callRpc({
        pluginId: TASKS_PLUGIN_ID,
        method,
        input: input as never,
        outputSchema,
        signal,
      });
    } catch (error) {
      // What callRpc rejects with on abort is unverified, so the signal decides.
      const timedOut = deadline.aborted;
      const reason = timedOut ? `no answer in ${this.#deadlineMs / 1000}s` : errorMessage(error);
      throw new TasksError(`Tasks ${method} failed: ${reason}`, { cause: error, timedOut });
    }
  }

  /** Call a Tasks RPC returning `{ [field]: T }` and unwrap that field. */
  async #callField<K extends string, T>(
    method: string,
    input: unknown,
    field: K,
    schema: z.ZodType<T>,
    outer?: AbortSignal,
  ): Promise<T> {
    const result = await this.#call(
      method,
      input,
      z.object({ [field]: schema }) as unknown as z.ZodType<Record<K, T>>,
      outer,
    );
    return result[field];
  }

  /** Tasks' mutation envelope: `{ ok: false, error }` is a refusal, not a transport failure. */
  async #mutate(method: string, input: unknown): Promise<TasksTask> {
    const result = await this.#call(method, input, mutateResultSchema);
    if (!result.ok) {
      throw new TasksError(`Tasks ${method} refused: ${result.error.message}`, {
        cause: result.error,
        timedOut: false,
      });
    }
    return result.task;
  }

  listProjects = (): Promise<TasksProject[]> =>
    this.#callField("listProjects", {}, "projects", z.array(projectSchema));

  createProject = (input: { name: string; prefix: string; linkedBbProjectId: string }) =>
    this.#callField(
      "createProject",
      { ...input, color: DEFAULT_PROJECT_COLOR },
      "project",
      projectSchema,
    );

  linkProject = (projectId: string, linkedBbProjectId: string) =>
    this.#callField("updateProject", { projectId, linkedBbProjectId }, "project", projectSchema);

  listPresets = (): Promise<TasksPreset[]> =>
    this.#callField("listPresets", null, "presets", z.array(presetSchema));

  createPreset = (spec: PresetInput): Promise<TasksPreset> =>
    this.#callField("createPreset", { ...spec }, "preset", presetSchema);

  getTaskByKey = (taskKey: string): Promise<TasksTask | null> =>
    this.#callField("getTaskByKey", { taskKey }, "task", taskSchema.nullable());

  getTask = (taskId: string): Promise<TasksTask | null> =>
    this.#callField("getTask", { taskId }, "task", taskSchema.nullable());

  /**
   * One page of tasks in Tasks' board order, at most `limit` (Tasks' cap is
   * 500); `nextCursor` reads the next page, null after the last. Narrow by
   * `projectId`, by `taskIds` (at most `TASK_IDS_MAX`) or both. Defaults to all
   * open statuses; pass `statuses` to narrow the query.
   */
  async listOpenTasks(
    query: TasksPageQuery,
  ): Promise<{ tasks: TasksTask[]; nextCursor: string | null }> {
    const { projectId, taskIds, limit, cursor, search, statuses = OPEN_STATUSES } = query;
    const input = Object.fromEntries(
      Object.entries({ projectId, taskIds, statuses, limit, cursor, search }).filter(
        ([, v]) => v !== undefined,
      ),
    );
    const page = await this.#call(
      "listTasks",
      input,
      z.object({ tasks: taskListSchema, nextCursor: z.string().nullable().optional() }),
    );
    return { tasks: page.tasks, nextCursor: page.nextCursor ?? null };
  }

  /** Sub-tasks of one task, in Tasks' board order. */
  listSubtasks = (taskId: string): Promise<TasksTask[]> =>
    this.#callField(
      "listTasks",
      { parentTaskId: taskId, limit: SNAPSHOT_MAX_THREADS },
      "tasks",
      taskListSchema,
    );

  /** Attachments owned directly by one task. */
  listAttachments = (taskId: string): Promise<TasksAttachment[]> =>
    this.#callField("listAttachments", { taskId }, "attachments", z.array(attachmentSchema));

  /** The threads attached to one task, with their live status and preset name when present. */
  taskThreads = (taskId: string) =>
    this.#callField("listTaskThreads", { taskId }, "taskThreads", taskThreadListSchema);

  /** Pull requests associated with a task's threads; throws when Tasks is unavailable. */
  listTaskPullRequests = (taskId: string): Promise<TasksTaskPullRequests> =>
    this.#call("listTaskPullRequests", { taskId }, taskPullRequestsSchema);

  createTask = (input: CreateTasksTaskInput): Promise<TasksTask> =>
    this.#mutate("createTask", input);

  updateTaskStatus = ({
    delegate: _delegate,
    ...input
  }: {
    taskId: string;
    status: string;
    authorName: string;
    delegate?: "app" | null;
  }) => this.#mutate("updateTask", input);

  attachThread = async (
    input: { taskId: string; threadId: string; presetName: string },
    signal?: AbortSignal,
  ): Promise<void> => {
    await this.#call("taskThreadsAttach", input, threadIdSchema, signal);
  };

  /** Take a thread off a task, as a move to another Captain does with its old task. */
  detachThread = async (input: { taskId: string; threadId: string }): Promise<void> => {
    await this.#call("taskThreadsDetach", input, threadIdSchema);
  };

  /** Each thread's task rows, in calls of at most Tasks' cap; no call for no threads. `signal` cancels it. */
  async crewSnapshot(
    threadIds: readonly string[],
    changedSince?: string,
    signal?: AbortSignal,
  ): Promise<CrewRow[]> {
    const rows: CrewRow[] = [];
    for (let start = 0; start < threadIds.length; start += SNAPSHOT_MAX_THREADS) {
      signal?.throwIfAborted();
      const input = {
        threadIds: threadIds.slice(start, start + SNAPSHOT_MAX_THREADS),
        ...(changedSince === undefined ? {} : { changedSince }),
      };
      const page = await this.#call(
        "crewSnapshot",
        input,
        z.object({ rows: z.array(crewRowSchema) }),
        signal,
      );
      rows.push(...page.rows);
    }
    return rows;
  }

  /** A comment that reads as the Captain's own: an agent comment from its thread. */
  createComment = (input: {
    evidence?: Evidence;
    taskId: string;
    body: string;
    author: string;
    threadId: string;
  }): Promise<{ id: string }> =>
    this.#callField(
      "createComment",
      { ...input, notify: false, source: "agent" },
      "comment",
      z.object({ id: z.string() }),
    );

  /**
   * A task's comments. `kind` is Tasks' source kind (user, agent or system)
   * and `threadId` the thread that wrote an agent comment, else null.
   */
  async listComments(
    taskId: string,
    signal?: AbortSignal,
    _files?: TasksAttachment[],
  ): Promise<TasksComment[]> {
    const comments = await this.#callField(
      "listComments",
      { taskId },
      "comments",
      commentListSchema,
      signal,
    );
    return comments.map((comment) => ({
      id: comment.id,
      body: comment.body,
      authorName: comment.authorName,
      kind: comment.source?.kind ?? "",
      threadId: comment.source?.threadId ?? null,
      createdAt: comment.createdAt ?? "",
      attachments: comment.attachments ?? [],
    }));
  }
}

export function createTasksClient(
  bb: Pick<BbPluginApi, "sdk">,
  deadlineMs: number = TASKS_DEADLINE_MS,
): TasksClient {
  return new TasksRpcClient(bb, deadlineMs);
}
