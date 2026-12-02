import {
  experimental_PluginRpcRefusal,
  type BbPluginApi,
  type ExperimentalPluginRpcCaller,
  type PluginRpcHandlers,
} from "@get-bb/plugin-sdk";
import {
  createTasksStore,
  TasksStoreError,
  type Attachment as StoredAttachment,
  type Comment as StoredComment,
  type Folder,
  type ParentNotification,
  type Project,
  type Task as StoredTask,
  type TaskThread as StoredTaskThread,
  type TaskThreadLiveStatus,
  type TasksStore,
  type UpdateFolderInput,
  type UpdateProjectInput,
} from "../db";
import {
  AttachmentReferencedError,
  deleteAttachmentById,
  publishAttachmentChanged,
  removeAttachmentBlobs,
  saveAttachmentFromBytes,
  sizeMarkdownImages,
} from "../attachments";
import { deliverCommentToLatestAgent, deliverParentNotification } from "../steer";
import { labelChangeBody, labelsChanged, taskChangeBodies } from "../shared/activity";
import { displayName } from "../shared/display-name";
import { errorMessage } from "../shared/errors";
import { isSideChatShapedThread } from "../shared/side-chat";
import {
  tasksRpcContract,
  type Attachment as AttachmentMetadata,
  type CommentProvider,
  type CommentSource,
  type CommentsChangedEvent,
  type DisplayComment,
  type ProjectsChangedEvent,
  type Task,
  type TaskPullRequest,
  type TasksChangedEvent,
  type TasksDomainError,
} from "../shared/contract";
import {
  SOURCE_CONTROL_KEYS_PER_READ,
  SOURCE_CONTROL_PLUGIN_ID,
  refreshDue,
  sourceControlContract,
  threadPullRequest,
  type ThreadPullRequest,
} from "../shared/source-control";

const MAX_THREAD_SEARCH_RESULTS = 10;

export interface TasksApiStore {
  readonly tasks: TasksStore;
  transaction<T>(operation: () => T): T;
}

export function createStore(bb: BbPluginApi): TasksApiStore {
  const database = bb.storage.database();
  const tasks = createTasksStore(database);

  return {
    tasks,
    transaction<T>(operation: () => T): T {
      return database.transaction(operation)();
    },
  };
}

function storeFailure(error: TasksStoreError): { ok: false; error: TasksDomainError } {
  return { ok: false as const, error: { code: error.code, message: error.message } };
}

export function publishTasksChanged(bb: BbPluginApi, taskId: string, projectId: string): void {
  const payload: TasksChangedEvent = { taskId, projectId };
  bb.realtime.publish("tasks:changed", payload);
}

export function publishProjectsChanged(
  bb: BbPluginApi,
  projectId: string | null,
  options: { taskKeysChanged?: boolean } = {},
): void {
  const payload: ProjectsChangedEvent = options.taskKeysChanged
    ? { projectId, taskKeysChanged: true }
    : { projectId };
  bb.realtime.publish("projects:changed", payload);
}

export function publishCommentsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: CommentsChangedEvent = { taskId };
  bb.realtime.publish("comments:changed", payload);
}

export function updateFolder(
  bb: BbPluginApi,
  store: TasksApiStore,
  folderId: string,
  changes: UpdateFolderInput,
): Folder {
  const folder = store.transaction(() => store.tasks.updateFolder(folderId, changes));
  publishProjectsChanged(bb, null);
  return folder;
}

export function updateProject(
  bb: BbPluginApi,
  store: TasksApiStore,
  projectId: string,
  changes: UpdateProjectInput,
): Project {
  const project = store.transaction(() => {
    if (
      changes.prefix !== undefined &&
      store.tasks.projectPrefixExists(changes.prefix, projectId)
    ) {
      throw new TasksStoreError(
        "project_prefix_conflict",
        `Project prefix is already in use: ${changes.prefix}`,
      );
    }
    return store.tasks.updateProject(projectId, changes);
  });
  // A new prefix re-keys every task in the project.
  publishProjectsChanged(bb, project.id, { taskKeysChanged: changes.prefix !== undefined });
  return project;
}

function apiTask(store: TasksApiStore, task: StoredTask): Task {
  return apiTasks(store, [task])[0]!;
}

/** Tasks as the API returns them, the same text from every read, list or single. */
function apiTasks(store: TasksApiStore, tasks: StoredTask[]): Task[] {
  const labelsByTask = store.tasks.taskLabels(tasks.map((task) => task.id));
  const descriptions = sizeMarkdownImages(
    store.tasks,
    tasks.map((task) => task.description),
  );
  return tasks.map((task, index) => ({
    ...task,
    description: descriptions[index]!,
    labelIds: (labelsByTask.get(task.id) ?? []).map((label) => label.id),
    // The names and colours come with the task, so its chips draw with it, not a labels read later.
    labels: labelsByTask.get(task.id) ?? [],
  }));
}

function replaceTaskLabels(
  store: TasksApiStore,
  taskId: string,
  labelIds: readonly string[],
): void {
  const current = new Set(store.tasks.listTaskLabels(taskId).map((link) => link.labelId));
  const next = new Set(labelIds);
  for (const labelId of current) {
    if (!next.has(labelId)) store.tasks.removeTaskLabel(taskId, labelId);
  }
  for (const labelId of next) {
    if (!current.has(labelId)) store.tasks.addTaskLabel(taskId, labelId);
  }
}

/** Write activity lines, with the caller's chosen ids in order where given; returns their ids. */
function writeSystemComments(
  store: TasksApiStore,
  taskId: string,
  authorName: string,
  bodies: readonly string[],
  ids: readonly string[] = [],
): string[] {
  return bodies.map(
    (body, index) =>
      store.tasks.createComment({
        ...(ids[index] === undefined ? {} : { id: ids[index] }),
        taskId,
        source: { kind: "system", origin: null },
        authorName,
        body,
      }).id,
  );
}

function attachmentMetadata(attachment: StoredAttachment): AttachmentMetadata {
  return {
    id: attachment.id,
    owner: attachment.owner,
    fileName: attachment.fileName,
    mime: attachment.mime,
    sizeBytes: attachment.sizeBytes,
    isImage: attachment.isImage,
    createdAt: attachment.createdAt,
  };
}

function attachmentsForTasks(store: TasksStore, taskIds: readonly string[]): StoredAttachment[] {
  return taskIds.flatMap((taskId) => [
    ...store.listAttachmentsForTask(taskId),
    ...[...store.listCommentAttachmentsForTask(taskId).values()].flat(),
  ]);
}

interface AgentThreadInfo {
  title: string | null;
  providerId: string;
}

async function resolveAgentThreadInfo(
  bb: BbPluginApi,
  comments: readonly StoredComment[],
): Promise<Map<string, AgentThreadInfo>> {
  const threadIds = new Set<string>();
  for (const comment of comments) {
    if (comment.source.kind === "agent") threadIds.add(comment.source.threadId);
  }
  const infos = new Map<string, AgentThreadInfo>();
  await Promise.all(
    [...threadIds].map(async (threadId) => {
      try {
        const thread = await bb.sdk.threads.get({ threadId });
        const isSideChat = isSideChatShapedThread(thread);
        const title = isSideChat
          ? undefined
          : [thread.title, thread.titleFallback].find(
              (candidate) => candidate !== null && candidate.trim() !== "",
            );
        infos.set(threadId, {
          title: title ?? null,
          providerId: thread.providerId,
        });
      } catch {}
    }),
  );
  return infos;
}

async function resolveProviderBadges(
  bb: BbPluginApi,
  threadInfo: ReadonlyMap<string, AgentThreadInfo>,
): Promise<Map<string, CommentProvider>> {
  const providerIds = new Set([...threadInfo.values()].map((info) => info.providerId));
  const badges = new Map<string, CommentProvider>();
  if (providerIds.size === 0) return badges;
  let providers: Awaited<ReturnType<typeof bb.sdk.providers.list>>;
  try {
    providers = await bb.sdk.providers.list();
  } catch {
    return badges;
  }
  for (const provider of providers) {
    if (providerIds.has(provider.id)) {
      badges.set(provider.id, {
        id: provider.id,
        name: provider.displayName,
        logoUrl: provider.logoUrl,
        icon: provider.icon ?? null,
        strings: { iconTint: provider.strings?.iconTint ?? null },
      });
    }
  }
  return badges;
}

/** An agent comment's source with its thread's resolved title and provider badge. */
function displayCommentSource(
  source: CommentSource,
  threadInfo: ReadonlyMap<string, AgentThreadInfo>,
  providerBadges: ReadonlyMap<string, CommentProvider>,
): DisplayComment["source"] {
  if (source.kind !== "agent") return source;
  const info = threadInfo.get(source.threadId);
  return {
    ...source,
    threadTitle: info?.title ?? null,
    provider:
      info === undefined
        ? null
        : (providerBadges.get(info.providerId) ?? {
            id: info.providerId,
            name: info.providerId,
            logoUrl: null,
            icon: null,
            strings: { iconTint: null },
          }),
  };
}

interface CreateCommentInput {
  taskId: string;
  source: CommentSource;
  authorName: string;
  body: string;
  notify: boolean;
  /** Wait for agent delivery before returning. The CLI waits so it can report the notified count; the app returns the saved comment at once. */
  awaitDelivery: boolean;
  /** Files saved onto the comment before any notification is sent. */
  attachments?: readonly { fileName: string; bytes: Uint8Array }[];
  /** Wake the commenting agent thread's parent with a one-line summary, retried until delivered. */
  notifyParent?: boolean;
}

export interface PostedComment {
  comment: StoredComment;
  attachments: StoredAttachment[];
  /** `index` is the file's position in the input `attachments`. */
  failedAttachments: { index: number; fileName: string; error: string }[];
  /** The wake's delivery record; with `awaitDelivery`, after the first attempt. */
  parentNotification: ParentNotification | null;
}

export async function createComment(
  bb: BbPluginApi,
  store: TasksApiStore,
  input: CreateCommentInput,
): Promise<PostedComment> {
  if (input.notifyParent && input.source.kind !== "agent") {
    throw new Error("notifying a parent needs a comment from an agent thread");
  }
  const created = store.transaction(() =>
    store.tasks.createComment({
      taskId: input.taskId,
      source: input.source,
      authorName: input.authorName,
      body: input.body,
    }),
  );
  publishCommentsChanged(bb, input.taskId);

  const attachments: StoredAttachment[] = [];
  const failedAttachments: PostedComment["failedAttachments"] = [];
  for (const [index, file] of (input.attachments ?? []).entries()) {
    try {
      const attachment = await saveAttachmentFromBytes(store.tasks, file.bytes, {
        owner: { kind: "comment", commentId: created.id },
        fileName: file.fileName,
      });
      publishAttachmentChanged(bb, store.tasks, attachment);
      attachments.push(attachment);
    } catch (error) {
      failedAttachments.push({ index, fileName: file.fileName, error: errorMessage(error) });
    }
  }

  // Recorded only once the attachments exist, so no attempt can send a wake
  // line without them.
  let parentNotification: ParentNotification | null = null;
  if (input.notifyParent) {
    parentNotification = store.tasks.startParentNotification(created.id, null);
    const deliverParent = () => deliverParentNotification(bb, store.tasks, created.id);
    if (input.awaitDelivery) parentNotification = (await deliverParent()) ?? parentNotification;
    else
      void deliverParent().catch((error: unknown) => {
        bb.log.warn(`failed to wake the parent for comment ${created.id}: ${errorMessage(error)}`);
      });
  }

  const posted = (comment: StoredComment): PostedComment => ({
    comment,
    attachments,
    failedAttachments,
    parentNotification,
  });
  if (!input.notify) return posted(created);

  const deliver = async (): Promise<StoredComment> => {
    const notifiedCount = await deliverCommentToLatestAgent(bb, store.tasks, {
      taskId: created.taskId,
      commentId: created.id,
      body: created.body,
      authorName: created.authorName,
    });
    const updated = store.transaction(() =>
      store.tasks.updateComment(created.id, { notifiedCount }),
    );
    publishCommentsChanged(bb, input.taskId);
    return updated;
  };

  if (input.awaitDelivery) return posted(await deliver());
  void deliver().catch((error: unknown) => {
    bb.log.warn(`failed to update comment notification ${created.id}: ${errorMessage(error)}`);
  });
  return posted(created);
}

interface TaskPullRequestsResult {
  pullRequests: TaskPullRequest[];
  unavailableThreadIds: string[];
}

const PULL_REQUEST_REFRESH_CONCURRENCY = 8;
/** One refresh's deadline: a sleeping host gives up its slot after this. */
const PULL_REQUEST_REFRESH_DEADLINE_MS = 8_000;
/** No refresh starts after this; threads still queued keep their stored row. */
const PULL_REQUEST_REFRESH_BUDGET_MS = 20_000;
/** Terminal or archived threads keep their stored PR row without waking hosts. */
const SKIP_PR_REFRESH_STATUSES = new Set<TaskThreadLiveStatus>(["archived", "completed"]);

const inFlightPullRequestRefreshes = new WeakMap<BbPluginApi, Map<string, Promise<void>>>();

function refreshThreadCoalesced(bb: BbPluginApi, threadId: string): Promise<void> {
  let inFlight = inFlightPullRequestRefreshes.get(bb);
  if (inFlight === undefined) {
    inFlight = new Map();
    inFlightPullRequestRefreshes.set(bb, inFlight);
  }
  const existing = inFlight.get(threadId);
  if (existing !== undefined) return existing;

  const activeMap = inFlight;
  const run = bb.sdk.plugins
    .callRpc({
      pluginId: SOURCE_CONTROL_PLUGIN_ID,
      method: "refreshThread",
      input: { threadId },
      outputSchema: sourceControlContract.refreshThread.output,
      signal: AbortSignal.timeout(PULL_REQUEST_REFRESH_DEADLINE_MS),
    })
    .then(
      () => undefined,
      (error: unknown) => {
        bb.log.debug(`pull request refresh failed for ${threadId}: ${errorMessage(error)}`);
      },
    )
    .finally(() => {
      activeMap.delete(threadId);
    });
  activeMap.set(threadId, run);
  return run;
}

/** Each thread's stored `statusForThread` row; a failed read leaves its threads out. */
async function readThreadRows(
  bb: BbPluginApi,
  threadIds: readonly string[],
): Promise<Map<string, unknown>> {
  const rows = new Map<string, unknown>();
  for (let start = 0; start < threadIds.length; start += SOURCE_CONTROL_KEYS_PER_READ) {
    const keys = threadIds.slice(start, start + SOURCE_CONTROL_KEYS_PER_READ);
    try {
      const read = await bb.sdk.plugins.callRpc({
        pluginId: SOURCE_CONTROL_PLUGIN_ID,
        method: "statusForThread",
        input: { keys },
        outputSchema: sourceControlContract.statusForThread.output,
      });
      for (const threadId of keys) rows.set(threadId, read[threadId]);
    } catch (error) {
      bb.log.debug(`pull request lookup failed: ${errorMessage(error)}`);
    }
  }
  return rows;
}

// Source Control (source-control) owns pull request data, keyed by thread.
// It serves stored rows and keeps one current only while something watches
// it, so an active thread whose GitHub read is missing or over a minute old is
// read again with `refreshThread` first. Archived and completed threads keep
// their stored row without waking hosts. Concurrent refreshes for the same
// thread coalesce onto one in-flight call, and each refresh has its own
// deadline, so a sleeping host costs one slot, not the whole read.
async function readThreadPullRequests(
  bb: BbPluginApi,
  taskThreads: readonly Pick<StoredTaskThread, "threadId" | "liveStatus">[],
): Promise<Map<string, ThreadPullRequest>> {
  const threadIds = taskThreads.map((taskThread) => taskThread.threadId);
  const rows = await readThreadRows(bb, threadIds);
  const startedAt = Date.now();
  const stale = taskThreads
    .filter(
      (taskThread) =>
        !SKIP_PR_REFRESH_STATUSES.has(taskThread.liveStatus) &&
        rows.has(taskThread.threadId) &&
        refreshDue(rows.get(taskThread.threadId), startedAt),
    )
    .map((taskThread) => taskThread.threadId);
  const queue = [...stale];
  const refreshNext = async (): Promise<void> => {
    const threadId = queue.shift();
    if (threadId === undefined) return;
    if (Date.now() - startedAt >= PULL_REQUEST_REFRESH_BUDGET_MS) return;
    await refreshThreadCoalesced(bb, threadId);
    return refreshNext();
  };
  if (stale.length > 0) {
    await Promise.all(Array.from({ length: PULL_REQUEST_REFRESH_CONCURRENCY }, refreshNext));
    for (const [threadId, row] of await readThreadRows(bb, stale)) rows.set(threadId, row);
  }
  return new Map([...rows].map(([threadId, row]) => [threadId, threadPullRequest(row)]));
}

async function listTaskPullRequests(
  bb: BbPluginApi,
  store: TasksApiStore,
  taskId: string,
): Promise<TaskPullRequestsResult> {
  const taskThreads = store.tasks.listTaskThreads(taskId);
  const threadIds = taskThreads.map((taskThread) => taskThread.threadId);
  const statuses = await readThreadPullRequests(bb, taskThreads);

  // Task threads come in attach order, so each pull request lists its threads
  // in that order and the pull requests follow their first thread.
  const byUrl = new Map<string, TaskPullRequest>();
  const unavailableThreadIds: string[] = [];
  for (const threadId of threadIds) {
    const status = statuses.get(threadId);
    if (status === undefined || status.kind === "unavailable" || status.kind === "pending") {
      unavailableThreadIds.push(threadId);
      continue;
    }
    if (status.kind === "absent") continue;
    const existing = byUrl.get(status.pullRequest.url);
    if (existing) existing.threadIds.push(threadId);
    else byUrl.set(status.pullRequest.url, { ...status.pullRequest, threadIds: [threadId] });
  }
  return { pullRequests: [...byUrl.values()], unavailableThreadIds };
}

type TasksRpcHandlers = PluginRpcHandlers<typeof tasksRpcContract>;

/**
 * bb's project names by id, read in-process and kept for a few seconds so a burst of reads
 * shares one. A failed read names nothing, and the app falls back to its own bb-projects read.
 */
const bbProjectNamesCache = new WeakMap<
  BbPluginApi,
  { at: number; names: Promise<Map<string, string>> }
>();
const BB_PROJECT_NAMES_TTL_MS = 5_000;

function bbProjectNames(bb: BbPluginApi): Promise<Map<string, string>> {
  const now = Date.now();
  const cached = bbProjectNamesCache.get(bb);
  if (cached && now - cached.at < BB_PROJECT_NAMES_TTL_MS) return cached.names;
  const names = Promise.resolve()
    .then(() => bb.sdk.projects.list({ includePersonal: true }))
    .then((projects) => new Map(projects.map((project) => [project.id, project.name])))
    .catch(() => new Map<string, string>());
  bbProjectNamesCache.set(bb, { at: now, names });
  return names;
}

function folderAndProjectHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): Pick<
  TasksRpcHandlers,
  | "createFolder"
  | "renameFolder"
  | "moveFolder"
  | "deleteFolder"
  | "listFolders"
  | "createProject"
  | "updateProject"
  | "renameProjectPrefix"
  | "deleteProject"
  | "listProjects"
> {
  return {
    createFolder(input) {
      const folder = store.tasks.createFolder(input);
      publishProjectsChanged(bb, null);
      return { folder };
    },
    renameFolder(input) {
      return { folder: updateFolder(bb, store, input.folderId, { name: input.name }) };
    },
    moveFolder(input) {
      return {
        folder: updateFolder(bb, store, input.folderId, { parentFolderId: input.parentFolderId }),
      };
    },
    deleteFolder(input) {
      const result = store.tasks.deleteFolder(input.folderId);
      if (result.deleted) publishProjectsChanged(bb, null);
      return result;
    },
    listFolders() {
      return { folders: store.tasks.listFolders() };
    },
    createProject(input) {
      const project = store.tasks.createProject(input);
      publishProjectsChanged(bb, project.id);
      if (project.linkedBbProjectId !== null) refreshLinkedBbProjectNames(bb, store);
      return { project };
    },
    updateProject(input) {
      const { projectId, ...changes } = input;
      const project = updateProject(bb, store, projectId, changes);
      if (changes.linkedBbProjectId) refreshLinkedBbProjectNames(bb, store);
      return { project };
    },
    renameProjectPrefix(input) {
      try {
        const project = updateProject(bb, store, input.projectId, { prefix: input.prefix });
        return { ok: true, project };
      } catch (error) {
        if (error instanceof TasksStoreError) return storeFailure(error);
        throw error;
      }
    },
    async deleteProject(input) {
      if (!input.force && store.tasks.projectTaskCount(input.projectId) > 0) {
        return storeFailure(
          new TasksStoreError(
            "project_not_empty",
            "A project must be empty before it can be deleted; pass force: true to delete its tasks",
          ),
        );
      }
      const taskIds = store.tasks.listTasks({ projectId: input.projectId }).map((task) => task.id);
      const attachments = attachmentsForTasks(store.tasks, taskIds);
      const deleted = store.tasks.deleteProject(input.projectId);
      if (deleted) {
        await removeAttachmentBlobs(bb, store.tasks, attachments);
        publishProjectsChanged(bb, input.projectId, { taskKeysChanged: true });
      }
      return { ok: true, deleted };
    },
    listProjects(input) {
      const projects = store.tasks.listProjects(input.folderId);
      // Local rows answer at once, with the linked names stored last time; bb's current names are
      // looked up after, and a change is published so readers fetch the projects again.
      if (projects.some((project) => project.linkedBbProjectId !== null)) {
        refreshLinkedBbProjectNames(bb, store);
      }
      return { projects };
    },
  };
}

/** Look up bb's names for linked projects in the background and store any that changed. */
export function refreshLinkedBbProjectNames(bb: BbPluginApi, store: TasksApiStore): void {
  // Off the read path; a failure, as when the plugin stops mid-lookup, keeps the stored names.
  bbProjectNames(bb)
    .then(recordNames)
    .catch((error: unknown) => {
      bb.log.warn(`failed to store linked bb project names: ${errorMessage(error)}`);
    });
  function recordNames(names: Map<string, string>): void {
    if (names.size === 0) return;
    if (store.transaction(() => store.tasks.recordLinkedBbProjectNames(names))) {
      publishProjectsChanged(bb, null);
    }
  }
}

function buildUpdateSystemComments(
  store: TasksApiStore,
  current: StoredTask,
  updated: StoredTask,
  beforeLabelIds: readonly string[],
  nextLabelIds: readonly string[] | undefined,
  authorName: string,
): string[] {
  const bodies = taskChangeBodies(current, updated, authorName);
  if (nextLabelIds && labelsChanged(beforeLabelIds, nextLabelIds)) {
    const names = store.tasks.listLabelsForTask(current.id).map((label) => label.name);
    bodies.push(labelChangeBody(names, authorName));
  }
  return bodies;
}

function taskHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): Pick<
  TasksRpcHandlers,
  | "createTask"
  | "getTask"
  | "getTaskByKey"
  | "updateTask"
  | "moveTaskToProject"
  | "deleteTask"
  | "listTasks"
  | "boardMove"
> {
  return {
    createTask(input) {
      try {
        const task = store.transaction(() => {
          const created = store.tasks.createTask({
            projectId: input.projectId,
            title: input.title,
            description: input.description,
            status: input.status,
            priority: input.priority,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
          });
          replaceTaskLabels(store, created.id, input.labelIds);
          return apiTask(store, created);
        });
        publishTasksChanged(bb, task.id, task.projectId);
        return { ok: true, task };
      } catch (error) {
        if (error instanceof TasksStoreError) return storeFailure(error);
        throw error;
      }
    },
    getTask(input) {
      const task = store.tasks.getTask(input.taskId);
      return { task: task ? apiTask(store, task) : null };
    },
    getTaskByKey(input) {
      const task = store.tasks.getTaskByKey(input.taskKey);
      if (!task) return { task: null };
      if (!input.withRelated) return { task: apiTask(store, task) };
      const parent =
        task.parentTaskId === null ? undefined : store.tasks.getTask(task.parentTaskId);
      const related = [...(parent ? [parent] : []), ...store.tasks.listSubtasks(task.id)];
      return { task: apiTask(store, task), related: apiTasks(store, related) };
    },
    updateTask(input) {
      try {
        const current = store.tasks.getTask(input.taskId);
        if (!current) throw new Error(`Task not found: ${input.taskId}`);
        const result = store.transaction(() => {
          const beforeLabelIds = store.tasks.listTaskLabels(current.id).map((link) => link.labelId);
          const updated = store.tasks.updateTask(current.id, {
            title: input.title,
            description: input.description,
            status: input.status,
            priority: input.priority,
            dueDate: input.dueDate,
            parentTaskId: input.parentTaskId,
          });
          if (input.labelIds) replaceTaskLabels(store, current.id, input.labelIds);
          const bodies = buildUpdateSystemComments(
            store,
            current,
            updated,
            beforeLabelIds,
            input.labelIds,
            input.authorName,
          );
          const activityIds = writeSystemComments(
            store,
            current.id,
            input.authorName,
            bodies,
            input.activityIds,
          );
          return { task: apiTask(store, updated), activityIds };
        });

        publishTasksChanged(bb, result.task.id, result.task.projectId);
        if (result.activityIds.length > 0) publishCommentsChanged(bb, result.task.id);
        return { ok: true, task: result.task, activityIds: result.activityIds };
      } catch (error) {
        if (error instanceof TasksStoreError) return storeFailure(error);
        throw error;
      }
    },
    moveTaskToProject(input) {
      const current = store.tasks.getTask(input.taskId);
      if (!current) throw new Error(`Task not found: ${input.taskId}`);
      const result = store.transaction(() => {
        const outcome = store.tasks.moveTaskToProject(current.id, input.projectId);
        for (const { previousKey, task } of outcome.moved) {
          writeSystemComments(store, task.id, input.authorName, [
            `Moved from ${previousKey} to ${task.key} by ${input.authorName}`,
          ]);
        }
        return { task: apiTask(store, outcome.task), moved: outcome.moved };
      });
      for (const { task } of result.moved) {
        publishTasksChanged(bb, task.id, current.projectId);
        publishTasksChanged(bb, task.id, task.projectId);
        publishCommentsChanged(bb, task.id);
      }
      if (result.moved.length > 0) {
        publishProjectsChanged(bb, result.task.projectId, { taskKeysChanged: true });
      }
      return { ok: true, task: result.task };
    },
    async deleteTask(input) {
      const task = store.tasks.getTask(input.taskId);
      const subtasks = task ? store.tasks.listSubtasks(task.id) : [];
      const attachments = attachmentsForTasks(store.tasks, [input.taskId]);
      const deleted = store.tasks.deleteTask(input.taskId);
      if (deleted && task) {
        await removeAttachmentBlobs(bb, store.tasks, attachments);
        publishTasksChanged(bb, task.id, task.projectId);
        for (const subtask of subtasks) {
          publishTasksChanged(bb, subtask.id, subtask.projectId);
        }
      }
      return { deleted };
    },
    listTasks(input) {
      const page = store.tasks.listTasksPage({
        taskIds: input.taskIds,
        projectId: input.projectId,
        statuses: input.statuses,
        priorities: input.priorities,
        labelIds: input.labelIds,
        activeOnly: input.activeOnly,
        parentTaskId: input.parentTaskId,
        search: input.search,
        sort: input.sort,
        limit: input.limit,
        cursor: input.cursor,
      });
      return {
        tasks: apiTasks(store, page.tasks),
        nextCursor: page.nextCursor,
      };
    },
    boardMove(input) {
      const current = store.tasks.getTask(input.taskId);
      if (!current) throw new Error(`Task not found: ${input.taskId}`);
      const result = store.transaction(() => {
        const { task: moved, renumberedTaskIds } = store.tasks.updatePosition(current.id, {
          status: input.status,
          beforeTaskId: input.beforeTaskId,
          afterTaskId: input.afterTaskId,
        });
        const statusChanged = moved.status !== current.status;
        if (statusChanged) {
          writeSystemComments(store, current.id, input.authorName, [
            `Status changed to ${displayName(moved.status)} by ${input.authorName}`,
          ]);
        }
        return { task: apiTask(store, moved), statusChanged, renumberedTaskIds };
      });
      publishTasksChanged(bb, result.task.id, result.task.projectId);
      for (const taskId of result.renumberedTaskIds) {
        publishTasksChanged(bb, taskId, result.task.projectId);
      }
      if (result.statusChanged) publishCommentsChanged(bb, result.task.id);
      return { ok: true, task: result.task };
    },
  };
}

function labelCommentAndAttachmentHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): Pick<
  TasksRpcHandlers,
  | "createLabel"
  | "updateLabel"
  | "deleteLabel"
  | "listLabels"
  | "createComment"
  | "listComments"
  | "listAttachments"
  | "countTaskAttachments"
  | "deleteAttachment"
> {
  return {
    createLabel(input) {
      const label = store.tasks.createLabel(input);
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    updateLabel(input) {
      const label = store.tasks.updateLabel(input.labelId, {
        name: input.name,
        color: input.color,
      });
      publishProjectsChanged(bb, label.projectId);
      return { label };
    },
    deleteLabel(input) {
      const label = store.tasks.getLabel(input.labelId);
      const deleted = store.tasks.deleteLabel(input.labelId);
      if (deleted && label) publishProjectsChanged(bb, label.projectId);
      return { deleted };
    },
    listLabels(input) {
      return { labels: store.tasks.listLabels(input.projectId) };
    },
    async createComment(input) {
      const { comment } = await createComment(bb, store, {
        taskId: input.taskId,
        ...rpcCommentAuthor(input, { kind: "client" }),
        body: input.body,
        notify: input.notify,
        awaitDelivery: false,
      });
      return { comment };
    },
    async listComments(input) {
      const comments = store.tasks.listComments(input.taskId);
      const attachmentsByComment = store.tasks.listCommentAttachmentsForTask(input.taskId);
      const threadInfo = await resolveAgentThreadInfo(bb, comments);
      const providerBadges = await resolveProviderBadges(bb, threadInfo);
      const bodies = sizeMarkdownImages(
        store.tasks,
        comments.map((comment) => comment.body),
      );
      return {
        comments: comments.map((comment, index) => ({
          ...comment,
          body: bodies[index]!,
          source: displayCommentSource(comment.source, threadInfo, providerBadges),
          attachments:
            comment.source.kind === "system"
              ? []
              : (attachmentsByComment.get(comment.id) ?? []).map(attachmentMetadata),
        })),
      };
    },
    listAttachments(input) {
      return {
        attachments: store.tasks.listAttachmentsForTask(input.taskId).map(attachmentMetadata),
      };
    },
    countTaskAttachments(input) {
      const counts = store.tasks.countAttachmentsForTasks([...new Set(input.taskIds)]);
      return { counts: [...counts].map(([taskId, count]) => ({ taskId, count })) };
    },
    async deleteAttachment(input) {
      try {
        const attachment = await deleteAttachmentById(bb, store.tasks, input.attachmentId, {
          removeDescriptionReferences: input.removeDescriptionReferences,
        });
        return attachment
          ? { ok: true, deleted: true, attachment: attachmentMetadata(attachment) }
          : { ok: true, deleted: false, attachment: null };
      } catch (error) {
        if (error instanceof AttachmentReferencedError) {
          return {
            ok: false,
            error: { code: "attachment_referenced", message: error.message },
          };
        }
        throw error;
      }
    },
  };
}

function threadPresetAndSummaryHandlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): Pick<
  TasksRpcHandlers,
  | "listTaskThreads"
  | "listActiveTaskThreads"
  | "listTaskThreadsByThread"
  | "listTaskPullRequests"
  | "createPreset"
  | "updatePreset"
  | "deletePreset"
  | "listPresets"
  | "listMachines"
  | "searchThreads"
  | "listBbProjects"
  | "sidebarOpenTaskCount"
  | "sidebarSummary"
> {
  return {
    listTaskThreads(input) {
      return { taskThreads: store.tasks.listTaskThreads(input.taskId) };
    },
    listActiveTaskThreads() {
      return { taskThreads: store.tasks.listActiveTaskThreads() };
    },
    listTaskThreadsByThread(input) {
      return { taskThreads: store.tasks.listTaskThreadsByThreadId(input.threadId) };
    },
    async listTaskPullRequests(input) {
      return listTaskPullRequests(bb, store, input.taskId);
    },
    createPreset(input) {
      const preset = store.tasks.createPreset({ ...input, builtin: false });
      publishProjectsChanged(bb, null);
      return { preset };
    },
    updatePreset(input) {
      const { presetId, ...changes } = input;
      const preset = store.tasks.updatePreset(
        presetId,
        changes.environmentKind === "project-default"
          ? { ...changes, baseBranch: null, machineId: null }
          : changes,
      );
      publishProjectsChanged(bb, null);
      return { preset };
    },
    deletePreset(input) {
      const deleted = store.tasks.deletePreset(input.presetId);
      if (deleted) publishProjectsChanged(bb, null);
      return { deleted };
    },
    listPresets() {
      return { presets: store.tasks.listPresets() };
    },
    async listMachines() {
      const machines = await bb.sdk.hosts.list();
      return {
        machines: machines.map((machine) => ({ id: machine.id, name: machine.name })),
      };
    },
    async searchThreads(input) {
      const query = input.query.trim();
      const limit = Math.min(input.limit ?? MAX_THREAD_SEARCH_RESULTS, 10);
      const candidates =
        query.length >= 2
          ? await bb.sdk.threads.search({
              query,
              limitPerGroup: String(MAX_THREAD_SEARCH_RESULTS),
            })
          : null;
      const threads = candidates
        ? [...candidates.active.results, ...candidates.archived.results].map(
            (result) => result.thread,
          )
        : (await bb.sdk.threads.list({ limit: MAX_THREAD_SEARCH_RESULTS })).filter((thread) => {
            if (query.length === 0) return true;
            const title = thread.title ?? thread.titleFallback ?? "";
            return title.toLocaleLowerCase().includes(query.toLocaleLowerCase());
          });
      return {
        threads: threads
          .sort((left, right) => right.updatedAt - left.updatedAt)
          .slice(0, limit)
          .map((thread) => ({
            id: thread.id,
            title: thread.title ?? thread.titleFallback ?? "Untitled thread",
            status: thread.status,
          })),
      };
    },
    async listBbProjects() {
      const projects = await bb.sdk.projects.list({ includePersonal: true });
      return {
        bbProjects: projects.map((project) => ({ id: project.id, name: project.name })),
      };
    },
    sidebarOpenTaskCount() {
      return { openTaskCount: store.tasks.openTaskCount() };
    },
    sidebarSummary() {
      return {
        projects: store.tasks.sidebarSummary(),
        presetCount: store.tasks.listPresets().length,
      };
    },
  };
}

export function registerHandlers(bb: BbPluginApi, store: TasksApiStore): TasksRpcHandlers {
  return {
    ...folderAndProjectHandlers(bb, store),
    ...taskHandlers(bb, store),
    ...labelCommentAndAttachmentHandlers(bb, store),
    ...threadPresetAndSummaryHandlers(bb, store),
  };
}

type CreateCommentRpcInput = Parameters<TasksRpcHandlers["createComment"]>[0];

/**
 * Who an RPC comment reads as. Only a plugin caller may name an author or an
 * agent or system source; the app, the CLI and agents write as "You".
 */
function rpcCommentAuthor(
  input: CreateCommentRpcInput,
  caller: ExperimentalPluginRpcCaller,
): { source: CommentSource; authorName: string } {
  const named = input.author !== undefined || input.source !== undefined;
  if (named && caller.kind !== "plugin") {
    throw new experimental_PluginRpcRefusal({
      code: "forbidden",
      message: "plugin_caller_required: only a plugin can set a comment's author or source",
    });
  }
  const source: CommentSource =
    input.source === "agent" && input.threadId !== undefined
      ? { kind: "agent", threadId: input.threadId }
      : input.source === "system"
        ? { kind: "system", origin: null }
        : { kind: "user" };
  return { source, authorName: input.author ?? "You" };
}

export function registerTasksApi(bb: BbPluginApi, store: TasksApiStore): void {
  bb.rpc.register(tasksRpcContract, {
    ...registerHandlers(bb, store),
    async createComment(input, { experimental_caller }) {
      const { comment } = await createComment(bb, store, {
        taskId: input.taskId,
        ...rpcCommentAuthor(input, experimental_caller),
        body: input.body,
        notify: input.notify,
        awaitDelivery: false,
      });
      return { comment };
    },
  });
}
