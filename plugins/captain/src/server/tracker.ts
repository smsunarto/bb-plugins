import type { TasksClient } from "./tasks-client.ts";

/**
 * Narrow tracker CRUD seam for Captain's server modules. Today
 * `TasksTrackerBackend` wraps `tasks-client.ts`; a later `LinearTrackerBackend`
 * plugs into this same interface without changing tracker callers.
 *
 * Every `TrackerBackend` implementation must throw `TrackerError` for tracker
 * transport, timeout, and refusal failures so callers can handle backend errors
 * uniformly without knowing which implementation is active.
 *
 * Crew-runtime operations (`listPresets`, `createPreset`, `crewSnapshot`,
 * `taskThreads`, and `attachThread`) remain outside `TrackerBackend` on
 * `TasksCrewRuntime`. Crew bindings, verdicts and reports live in Captain's
 * own tables (`issues.ts`), which read `crewSnapshot` only to carry the old
 * `bb tasks comment --notify-parent` path across and for the one-time backfill.
 */

export {
  isPermanentTasksRefusal as isPermanentTrackerRefusal,
  isStaleTasksCursor as isStaleTrackerCursor,
  TasksError as TrackerError,
} from "./tasks-client.ts";

export type TrackerProject = {
  id: string;
  name: string;
  prefix: string;
  linkedBbProjectId: string | null;
};

export type TrackerTask = {
  id: string;
  projectId?: string;
  key: string;
  title: string;
  description?: string;
  status: string;
  priority?: string;
  updatedAt: string;
};

export type TrackerAttachment = {
  id: string;
  fileName: string;
};

export type TrackerFieldValue = {
  key: string;
  value: string;
  head: string | null;
  writtenAt: string;
};

export type TrackerTaskPage = {
  tasks: TrackerTask[];
  nextCursor: string | null;
};

export type TrackerComment = {
  id: string;
  body: string;
  authorName: string;
  kind: string;
  threadId: string | null;
  createdAt?: string;
  attachments?: readonly TrackerAttachment[];
};

export type TrackerTaskPullRequest = {
  url: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  threadIds: string[];
};

export type TrackerTaskPullRequests = {
  pullRequests: TrackerTaskPullRequest[];
  unavailableThreadIds: string[];
};

export type CreateTrackerProjectInput = {
  name: string;
  prefix: string;
  linkedBbProjectId: string;
};

export type ListOpenTasksInput = {
  projectId: string;
  limit: number;
  cursor?: string;
  search?: string;
  statuses?: readonly string[];
};

export type CreateTrackerTaskInput = {
  projectId: string;
  title: string;
  description: string;
  status: string;
  priority?: string;
};

export type UpdateTaskStatusInput = {
  taskId: string;
  status: string;
  authorName: string;
};

export type SetTrackerFieldInput = {
  taskId: string;
  key: string;
  value: string;
  head: string | null;
};

export type CreateTrackerCommentInput = {
  taskId: string;
  body: string;
  author: string;
  threadId: string;
};

export interface TrackerBackend {
  // Projects
  listProjects(): Promise<TrackerProject[]>;
  createProject(input: CreateTrackerProjectInput): Promise<TrackerProject>;
  linkProject(projectId: string, linkedBbProjectId: string): Promise<TrackerProject>;

  // Tasks & status
  getTask(taskId: string): Promise<TrackerTask | null>;
  getTaskByKey(taskKey: string): Promise<TrackerTask | null>;
  listOpenTasks(input: ListOpenTasksInput): Promise<TrackerTaskPage>;
  listSubtasks(taskId: string): Promise<TrackerTask[]>;
  createTask(input: CreateTrackerTaskInput): Promise<TrackerTask>;
  updateTaskStatus(input: UpdateTaskStatusInput): Promise<TrackerTask>;

  // Verdict fields
  defineField(key: string, values: readonly string[]): Promise<void>;
  setField(input: SetTrackerFieldInput): Promise<TrackerFieldValue | null>;
  getTaskFields(taskIds: readonly string[]): Promise<Map<string, TrackerFieldValue[]>>;

  // Comments
  createComment(input: CreateTrackerCommentInput): Promise<{ id: string }>;
  listComments(taskId: string, signal?: AbortSignal): Promise<TrackerComment[]>;

  // Attachments
  listAttachments(taskId: string): Promise<TrackerAttachment[]>;
  listTaskPullRequests(taskId: string): Promise<TrackerTaskPullRequests>;
}

/** `TrackerBackend` implementation backed by `scott-tasks` via `createTasksClient`. */
export class TasksTrackerBackend implements TrackerBackend {
  readonly #client: TasksClient;

  constructor(client: TasksClient) {
    this.#client = client;
  }

  listProjects(): Promise<TrackerProject[]> {
    return this.#client.listProjects();
  }

  createProject(input: CreateTrackerProjectInput): Promise<TrackerProject> {
    return this.#client.createProject(input);
  }

  linkProject(projectId: string, linkedBbProjectId: string): Promise<TrackerProject> {
    return this.#client.linkProject(projectId, linkedBbProjectId);
  }

  getTask(taskId: string): Promise<TrackerTask | null> {
    return this.#client.getTask(taskId);
  }

  getTaskByKey(taskKey: string): Promise<TrackerTask | null> {
    return this.#client.getTaskByKey(taskKey);
  }

  listOpenTasks(input: ListOpenTasksInput): Promise<TrackerTaskPage> {
    return this.#client.openTasksPage(
      input.projectId,
      input.limit,
      input.cursor,
      input.search,
      input.statuses,
    );
  }

  listSubtasks(taskId: string): Promise<TrackerTask[]> {
    return this.#client.listSubtasks(taskId);
  }

  createTask(input: CreateTrackerTaskInput): Promise<TrackerTask> {
    return this.#client.createTask(input);
  }

  updateTaskStatus(input: UpdateTaskStatusInput): Promise<TrackerTask> {
    return this.#client.updateTaskStatus(input.taskId, input.status, input.authorName);
  }

  defineField(key: string, values: readonly string[]): Promise<void> {
    return this.#client.defineField(key, values);
  }

  setField(input: SetTrackerFieldInput): Promise<TrackerFieldValue | null> {
    return this.#client.setField(input);
  }

  getTaskFields(taskIds: readonly string[]): Promise<Map<string, TrackerFieldValue[]>> {
    return this.#client.fieldsOf(taskIds);
  }

  createComment(input: CreateTrackerCommentInput): Promise<{ id: string }> {
    return this.#client.createComment(input);
  }

  listComments(taskId: string, signal?: AbortSignal): Promise<TrackerComment[]> {
    return this.#client.listComments(taskId, signal);
  }

  listAttachments(taskId: string): Promise<TrackerAttachment[]> {
    return this.#client.listAttachments(taskId);
  }

  listTaskPullRequests(taskId: string): Promise<TrackerTaskPullRequests> {
    return this.#client.listTaskPullRequests(taskId);
  }
}
