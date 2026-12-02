import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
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
export type TasksProject = z.infer<typeof projectSchema>;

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
export type TasksTask = z.infer<typeof taskSchema>;

const attachmentSchema = z.object({
  id: z.string(),
  fileName: z.string(),
});
export type TasksAttachment = z.infer<typeof attachmentSchema>;

const snapshotTaskSchema = taskSchema.extend({ statusChangedAt: z.string().optional() });
const fieldValueSchema = z.object({
  key: z.string(),
  value: z.string(),
  head: z.string().nullable(),
  writtenAt: z.string(),
});
export type TaskFieldValue = z.infer<typeof fieldValueSchema>;

/** One attached thread on one task, as `crewSnapshot` joins it. */
const crewRowSchema = z.object({
  threadId: z.string(),
  presetName: z.string(),
  liveStatus: z.string(),
  attachedAt: z.string(),
  updatedAt: z.string(),
  task: snapshotTaskSchema,
  parentTask: snapshotTaskSchema.nullable(),
  fields: z.array(fieldValueSchema),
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

/** Tasks' own cap on `crewSnapshot` thread ids and `taskFields` task ids per call. */
const SNAPSHOT_MAX_THREADS = 500;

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

/** Refusal codes of input Tasks will never take, however often it is sent. */
const INVALID_CODES = new Set(["invalid", "invalid_input"]);

/**
 * Whether Tasks refused for good: the task is gone (`not_found` carrying
 * Tasks' `task_not_found`), or the input fails its validation. The code is the
 * one bb's RPC route answered with, on the `BbHttpError` cause; the HTTP
 * status alone is not enough, as bb also answers 404 for a plugin that is not
 * running. A timeout, any other refusal and a codeless failure may pass.
 */
export function isPermanentTasksRefusal(error: unknown): error is TasksError {
  if (!(error instanceof TasksError) || error.timedOut) return false;
  const cause: unknown = error.cause;
  if (typeof cause !== "object" || cause === null || !("code" in cause)) return false;
  if (typeof cause.code !== "string") return false;
  if (INVALID_CODES.has(cause.code)) return true;
  // bb's SDK builds the message from the refusal's own: `HTTP 404: task_not_found: …`.
  return (
    cause.code === "not_found" &&
    cause instanceof Error &&
    /\btask_not_found\b/u.test(cause.message)
  );
}

export type TasksClient = ReturnType<typeof createTasksClient>;

/**
 * Crew-runtime RPCs still owned by `scott-tasks`. Attachments are mirrored in
 * Captain's `issue_threads`; `crewSnapshot` is read only by `issues.ts`.
 * Tracker CRUD lives behind `TrackerBackend` in `tracker.ts`.
 */
export type TasksCrewRuntime = Pick<
  TasksClient,
  "listPresets" | "createPreset" | "crewSnapshot" | "taskThreads" | "attachThread" | "detachThread"
>;

export function createTasksClient(
  bb: Pick<BbPluginApi, "sdk">,
  deadlineMs: number = TASKS_DEADLINE_MS,
) {
  async function call<T>(
    method: string,
    input: unknown,
    outputSchema: z.ZodType<T>,
    outer?: AbortSignal,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(deadlineMs);
    const signal = outer === undefined ? deadline : AbortSignal.any([deadline, outer]);
    try {
      return await bb.sdk.plugins.callRpc({
        pluginId: TASKS_PLUGIN_ID,
        method,
        input: input as never,
        outputSchema,
        signal,
      });
    } catch (error) {
      // What callRpc rejects with on abort is unverified, so the signal decides.
      const timedOut = deadline.aborted;
      const reason = timedOut
        ? `no answer in ${deadlineMs / 1000}s`
        : error instanceof Error
          ? error.message
          : String(error);
      throw new TasksError(`Tasks ${method} failed: ${reason}`, { cause: error, timedOut });
    }
  }

  /** Tasks' mutation envelope: `{ ok: false, error }` is a refusal, not a transport failure. */
  /** Several tasks' owned-field values, by task id, in calls of at most Tasks' cap; a task with none is absent. */
  async function fieldsOf(taskIds: readonly string[]): Promise<Map<string, TaskFieldValue[]>> {
    const fields = new Map<string, TaskFieldValue[]>();
    for (let start = 0; start < taskIds.length; start += SNAPSHOT_MAX_THREADS) {
      const { tasks } = await call(
        "taskFields",
        { taskIds: taskIds.slice(start, start + SNAPSHOT_MAX_THREADS) },
        z.object({
          tasks: z.array(z.object({ taskId: z.string(), fields: z.array(fieldValueSchema) })),
        }),
      );
      for (const row of tasks) fields.set(row.taskId, row.fields);
    }
    return fields;
  }

  /**
   * One page of tasks in Tasks' board order, at most `limit` (Tasks' cap is
   * 500); `nextCursor` reads the next page, null after the last. Narrow by
   * `projectId`, by `taskIds` (at most `TASK_IDS_MAX`) or both. Defaults to all
   * open statuses; pass `statuses` to narrow the query.
   */
  async function openTasksPage(
    query: TasksPageQuery,
  ): Promise<{ tasks: TasksTask[]; nextCursor: string | null }> {
    const { projectId, taskIds, limit, cursor, search, statuses = OPEN_STATUSES } = query;
    const page = await call(
      "listTasks",
      {
        ...(projectId === undefined ? {} : { projectId }),
        ...(taskIds === undefined ? {} : { taskIds }),
        statuses,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
        ...(search === undefined ? {} : { search }),
      },
      z.object({ tasks: z.array(taskSchema), nextCursor: z.string().nullable().optional() }),
    );
    return { tasks: page.tasks, nextCursor: page.nextCursor ?? null };
  }

  async function mutate(method: string, input: unknown): Promise<TasksTask> {
    const result = await call(
      method,
      input,
      z.union([
        z.object({ ok: z.literal(true), task: taskSchema }),
        z.object({ ok: z.literal(false), error: z.object({ message: z.string() }) }),
      ]),
    );
    if (!result.ok) {
      throw new TasksError(`Tasks ${method} refused: ${result.error.message}`, {
        cause: result.error,
        timedOut: false,
      });
    }
    return result.task;
  }

  return {
    async listProjects(): Promise<TasksProject[]> {
      return (await call("listProjects", {}, z.object({ projects: z.array(projectSchema) })))
        .projects;
    },
    async createProject(input: {
      name: string;
      prefix: string;
      linkedBbProjectId: string;
    }): Promise<TasksProject> {
      return (
        await call(
          "createProject",
          { ...input, color: DEFAULT_PROJECT_COLOR },
          z.object({ project: projectSchema }),
        )
      ).project;
    },
    async linkProject(projectId: string, linkedBbProjectId: string): Promise<TasksProject> {
      return (
        await call(
          "updateProject",
          { projectId, linkedBbProjectId },
          z.object({ project: projectSchema }),
        )
      ).project;
    },
    async listPresets(): Promise<TasksPreset[]> {
      return (await call("listPresets", null, z.object({ presets: z.array(presetSchema) })))
        .presets;
    },
    async createPreset(spec: PresetInput): Promise<TasksPreset> {
      return (await call("createPreset", { ...spec }, z.object({ preset: presetSchema }))).preset;
    },
    async getTaskByKey(taskKey: string): Promise<TasksTask | null> {
      return (await call("getTaskByKey", { taskKey }, z.object({ task: taskSchema.nullable() })))
        .task;
    },
    async getTask(taskId: string): Promise<TasksTask | null> {
      return (await call("getTask", { taskId }, z.object({ task: taskSchema.nullable() }))).task;
    },
    openTasksPage,
    /** Sub-tasks of one task, in Tasks' board order. */
    async listSubtasks(taskId: string): Promise<TasksTask[]> {
      return (
        await call(
          "listTasks",
          { parentTaskId: taskId, limit: SNAPSHOT_MAX_THREADS },
          z.object({ tasks: z.array(taskSchema) }),
        )
      ).tasks;
    },
    /** Attachments owned directly by one task. */
    async listAttachments(taskId: string): Promise<TasksAttachment[]> {
      return (
        await call(
          "listAttachments",
          { taskId },
          z.object({ attachments: z.array(attachmentSchema) }),
        )
      ).attachments;
    },
    /** The threads attached to one task, with their live status and preset name when present. */
    async taskThreads(
      taskId: string,
    ): Promise<{ threadId: string; liveStatus: string; presetName?: string }[]> {
      return (
        await call(
          "listTaskThreads",
          { taskId },
          z.object({
            taskThreads: z.array(
              z.object({
                threadId: z.string(),
                liveStatus: z.string(),
                presetName: z.string().optional(),
              }),
            ),
          }),
        )
      ).taskThreads;
    },
    /** Pull requests associated with a task's threads; throws when Tasks is unavailable. */
    async listTaskPullRequests(taskId: string): Promise<{
      pullRequests: {
        url: string;
        number: number;
        title: string;
        state: "open" | "draft" | "merged" | "closed";
        threadIds: string[];
      }[];
      unavailableThreadIds: string[];
    }> {
      return await call(
        "listTaskPullRequests",
        { taskId },
        z.object({
          pullRequests: z.array(
            z.object({
              url: z.string(),
              number: z.number().int().positive(),
              title: z.string(),
              state: z.enum(["open", "draft", "merged", "closed"]),
              threadIds: z.array(z.string()).default([]),
            }),
          ),
          unavailableThreadIds: z.array(z.string()).default([]),
        }),
      );
    },
    async createTask(input: {
      projectId: string;
      title: string;
      description: string;
      status: string;
      priority?: string;
    }): Promise<TasksTask> {
      return await mutate("createTask", input);
    },
    async updateTaskStatus(taskId: string, status: string, authorName: string): Promise<TasksTask> {
      return await mutate("updateTask", { taskId, status, authorName });
    },
    fieldsOf,
    async attachThread(
      input: {
        taskId: string;
        threadId: string;
        presetName: string;
      },
      signal?: AbortSignal,
    ): Promise<void> {
      await call("taskThreadsAttach", input, z.object({ threadId: z.string() }), signal);
    },
    /** Take a thread off a task, as a move to another Captain does with its old task. */
    async detachThread(input: { taskId: string; threadId: string }): Promise<void> {
      await call("taskThreadsDetach", input, z.object({ threadId: z.string() }));
    },
    /** Each thread's task rows, in calls of at most Tasks' cap; no call for no threads. `signal` cancels it. */
    async crewSnapshot(
      threadIds: readonly string[],
      changedSince?: string,
      signal?: AbortSignal,
    ): Promise<CrewRow[]> {
      const rows: CrewRow[] = [];
      for (let start = 0; start < threadIds.length; start += SNAPSHOT_MAX_THREADS) {
        signal?.throwIfAborted();
        const page = await call(
          "crewSnapshot",
          {
            threadIds: threadIds.slice(start, start + SNAPSHOT_MAX_THREADS),
            ...(changedSince === undefined ? {} : { changedSince }),
          },
          z.object({ rows: z.array(crewRowSchema) }),
          signal,
        );
        rows.push(...page.rows);
      }
      return rows;
    },
    async defineField(key: string, values: readonly string[]): Promise<void> {
      await call("defineField", { key, values: [...values] }, z.object({ field: z.unknown() }));
    },
    async setField(input: {
      taskId: string;
      key: string;
      value: string;
      head: string | null;
    }): Promise<TaskFieldValue | null> {
      return (
        await call(
          "setField",
          input,
          z.object({ field: fieldValueSchema.nullable(), taskUpdatedAt: z.string() }),
        )
      ).field;
    },
    /** A comment that reads as the Captain's own: an agent comment from its thread. */
    async createComment(input: {
      taskId: string;
      body: string;
      author: string;
      threadId: string;
    }): Promise<{ id: string }> {
      return (
        await call(
          "createComment",
          { ...input, notify: false, source: "agent" },
          z.object({ comment: z.object({ id: z.string() }) }),
        )
      ).comment;
    },
    /**
     * A task's comments. `kind` is Tasks' source kind (user, agent or system)
     * and `threadId` the thread that wrote an agent comment, else null.
     */
    async listComments(
      taskId: string,
      signal?: AbortSignal,
    ): Promise<
      {
        id: string;
        body: string;
        authorName: string;
        kind: string;
        threadId: string | null;
        createdAt: string;
        attachments: TasksAttachment[];
      }[]
    > {
      const { comments } = await call(
        "listComments",
        { taskId },
        z.object({
          comments: z.array(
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
          ),
        }),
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
    },
  };
}
