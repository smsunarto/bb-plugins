import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewMetadataPayload,
  crewOnTask,
  taskPrefix,
  type CrewMetadata,
  type CrewThread,
} from "./crew.ts";
import { withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import { recordDispatched } from "./owners.ts";
import { setPushLevel } from "./push.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role, type RoleExecutionDefaults } from "./roles.ts";
import { NOTICE, type Repo } from "./store.ts";
import { TasksError } from "./tasks-client.ts";
import type { TrackerAttachment, TrackerComment, TrackerProject, TrackerTask } from "./tracker.ts";
import { truncateToWidth } from "./width.ts";

/**
 * Starting and reconciling crew threads directly through `bb.sdk.threads.spawn`,
 * shared by `dispatch`, `check`, and the rate-limit fallback. Every crew thread
 * carries its own binding (`taskId`, `taskKey`, `role`, `rung`, `baseBranch`) in
 * Captain's `pluginMetadata.crew` from the moment bb creates it, so attach,
 * status advancement, and `crew_roles` converge idempotently across timeouts,
 * outages, and restarts without a secondary pending-attach table.
 */

export type TaskGuard = ReturnType<typeof createTaskGuard>;

type SpawnDeps = Pick<
  CommandDeps,
  "bb" | "store" | "registry" | "tracker" | "tasks" | "files" | "now"
>;

export type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

export type SpawnErrorCode = "project_not_linked" | "spawn_target_invalid" | "spawn_failed";

/** A crew spawn could not start: unlinked project, bad host/worktree target, or bb refusal. */
export class SpawnError extends Error {
  readonly code: SpawnErrorCode;
  constructor(code: SpawnErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SpawnError";
    this.code = code;
  }
}

const MAX_CREW_THREAD_TITLE_WIDTH = 120;
export const SPAWN_SDK_DEADLINE_MS = 10_000;
const SPAWN_THREAD_DEADLINE_MS = 30_000;

export function crewThreadTitle(task: Pick<TrackerTask, "key" | "title">): string {
  return truncateToWidth(`${task.key} · ${task.title}`, MAX_CREW_THREAD_TITLE_WIDTH);
}

export type SeedPromptInput = {
  task: Pick<TrackerTask, "key" | "title" | "description">;
  project: Pick<TrackerProject, "name" | "linkedBbProjectId">;
  subtasks: readonly Pick<TrackerTask, "key" | "title" | "status">[];
  attachments: readonly TrackerAttachment[];
  recentComments: readonly Pick<TrackerComment, "authorName" | "kind" | "body" | "createdAt">[];
  presetInstructions: string;
  extraInstructions?: string;
  reportContract: string;
};

function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function formatSubtasks(
  subtasks: readonly Pick<TrackerTask, "key" | "title" | "status">[],
): string {
  if (subtasks.length === 0) return "None.";
  return subtasks
    .map((subtask) => `- ${subtask.key} · ${subtask.title} (${subtask.status})`)
    .join("\n");
}

function formatAttachments(attachments: readonly TrackerAttachment[]): string {
  if (attachments.length === 0) return "None.";
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
}

function formatComments(
  comments: readonly Pick<TrackerComment, "authorName" | "kind" | "body" | "createdAt">[],
): string {
  if (comments.length === 0) return "None.";
  return comments
    .map(
      (comment) =>
        `### ${comment.authorName} · ${comment.kind} · ${comment.createdAt ?? ""}\n\n${comment.body}`,
    )
    .join("\n\n");
}

/** Build the first prompt of a crew thread. */
export function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    markdownSection(
      "Description",
      (input.task.description ?? "").trim() || "No description provided.",
    ),
    markdownSection(
      "Project context",
      `- Name: ${input.project.name}\n- Linked bb project: ${input.project.linkedBbProjectId ?? "Not linked"}`,
    ),
    markdownSection("Sub-tasks", formatSubtasks(input.subtasks)),
    markdownSection("Attachments", formatAttachments(input.attachments)),
    markdownSection("Recent comments", formatComments(input.recentComments)),
  ];
  const reportContract = input.reportContract.trim();
  if (reportContract) {
    sections.push(markdownSection("Report-back contract", reportContract));
  }
  if (input.presetInstructions.trim()) {
    sections.push(markdownSection("Preset instructions", input.presetInstructions.trim()));
  }
  if (input.extraInstructions?.trim()) {
    sections.push(markdownSection("Additional instructions", input.extraInstructions.trim()));
  }
  return `${sections.join("\n\n")}\n`;
}

function collectAttachments(
  taskAttachments: readonly TrackerAttachment[],
  comments: readonly TrackerComment[],
): TrackerAttachment[] {
  const byId = new Map<string, TrackerAttachment>();
  for (const attachment of taskAttachments) {
    byId.set(attachment.id, attachment);
  }
  for (const comment of comments) {
    for (const attachment of comment.attachments ?? []) {
      byId.set(attachment.id, attachment);
    }
  }
  return [...byId.values()];
}

export function managedWorktree(hostId: string, baseBranch: string | null): SpawnEnvironment {
  return {
    type: "host",
    hostId,
    workspace: {
      type: "managed-worktree",
      baseBranch: baseBranch === null ? { kind: "default" } : { kind: "named", name: baseBranch },
    },
  };
}

function toSpawnSdkError(what: string, error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted) return error instanceof Error ? error : new Error(String(error));
  if (error instanceof SpawnError) return error;
  const detail = error instanceof Error ? error.message : String(error);
  return new SpawnError("spawn_failed", `Could not ${what}: ${detail}`, { cause: error });
}

/**
 * A role without a pinned machine runs where the linked bb project lives: its
 * default source, else its first source, on a connected machine. Core's
 * `project-default` always targets the server's primary host, so off that host
 * Captain applies core's rule itself: a worktree from the default base branch,
 * or the source folder when it is not a git checkout.
 *
 * A dispatch's `baseBranchOverride` always means a new worktree from that
 * branch, on the role's pinned machine or where the project lives.
 */
export type SpawnReadCache = {
  hostList(): Promise<Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>> | null>;
  project(
    projectId: string,
  ): Promise<Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>> | null>;
};

async function readProjectForSpawn(
  bb: Pick<BbPluginApi, "sdk">,
  bbProjectId: string,
  cache: SpawnReadCache | undefined,
  signal: AbortSignal | undefined,
) {
  if (cache !== undefined) {
    const cached = await cache.project(bbProjectId);
    signal?.throwIfAborted();
    if (cached === null) {
      throw new SpawnError("spawn_failed", `Could not read bb project ${bbProjectId}`);
    }
    return cached;
  }
  return withDeadline(
    (sig) => bb.sdk.projects.get({ projectId: bbProjectId, signal: sig }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  ).catch((error: unknown) => {
    throw toSpawnSdkError(`read bb project ${bbProjectId}`, error, signal);
  });
}

async function readHostsForSpawn(
  bb: Pick<BbPluginApi, "sdk">,
  cache: SpawnReadCache | undefined,
  signal: AbortSignal | undefined,
) {
  if (cache !== undefined) {
    const cached = await cache.hostList();
    signal?.throwIfAborted();
    if (cached === null) {
      throw new SpawnError("spawn_failed", "Could not read machine list");
    }
    return cached;
  }
  return withDeadline(
    (sig) => bb.sdk.hosts.list({ signal: sig }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  ).catch((error: unknown) => {
    throw toSpawnSdkError("read machine list", error, signal);
  });
}

async function resolveProjectDefaultOnHost(
  bb: Pick<BbPluginApi, "sdk">,
  bbProjectId: string,
  hostId: string,
  signal: AbortSignal | undefined,
): Promise<SpawnEnvironment> {
  const config = await withDeadline(
    () => bb.sdk.system.config(),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  ).catch((error: unknown) => {
    throw toSpawnSdkError("read bb server config", error, signal);
  });
  if (hostId === config.primaryHostId) {
    return { type: "project-default" };
  }
  const branchTarget: SpawnEnvironment = {
    type: "host",
    hostId,
    workspace: { type: "unmanaged", path: null },
  };
  const { defaultWorktreeBaseBranch } = await withDeadline(
    (sig) =>
      bb.sdk.projects.branches({
        projectId: bbProjectId,
        hostId,
        limit: "1",
        signal: sig,
      }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  ).catch((error: unknown) => mapSpawnTargetError(bb, error, branchTarget, signal));
  return defaultWorktreeBaseBranch === null
    ? branchTarget
    : managedWorktree(hostId, defaultWorktreeBaseBranch);
}

export async function presetSpawnEnvironment(
  bb: Pick<BbPluginApi, "sdk">,
  defaults: Pick<RoleExecutionDefaults, "machineId" | "environmentKind" | "baseBranch">,
  bbProjectId: string,
  baseBranchOverride: string | undefined,
  cache?: SpawnReadCache,
  signal?: AbortSignal,
): Promise<SpawnEnvironment> {
  const baseBranch = baseBranchOverride ?? defaults.baseBranch;
  if (defaults.machineId !== null) return managedWorktree(defaults.machineId, baseBranch);

  const project = await readProjectForSpawn(bb, bbProjectId, cache, signal);
  const projectDefault =
    defaults.environmentKind === "project-default" && baseBranchOverride === undefined;
  if (projectDefault && project.kind === "personal") return { type: "project-default" };
  const hosts = await readHostsForSpawn(bb, cache, signal);
  const connected = new Set(
    hosts.filter((host) => host.status === "connected").map((host) => host.id),
  );
  const sources = project.sources.filter((candidate) => connected.has(candidate.hostId));
  const source = sources.find((candidate) => candidate.isDefault) ?? sources[0];
  if (!source) {
    const offline = project.sources.map(
      (candidate) => hosts.find((host) => host.id === candidate.hostId)?.name ?? candidate.hostId,
    );
    throw new SpawnError(
      "spawn_target_invalid",
      offline.length === 0
        ? `bb project "${project.name}" has no source folder on any machine`
        : `bb project "${project.name}" has no source folder on a connected machine; it lives on ${offline.join(", ")}`,
    );
  }
  if (!projectDefault) return managedWorktree(source.hostId, baseBranch);
  return resolveProjectDefaultOnHost(bb, bbProjectId, source.hostId, signal);
}

function isBbHttpError(error: unknown): error is Error & { code: string | null; status: number } {
  return (
    error instanceof Error &&
    "code" in error &&
    (typeof error.code === "string" || error.code === null) &&
    "status" in error &&
    typeof error.status === "number"
  );
}

const SPAWN_TARGET_ERROR_CODES = new Set([
  "host_not_found",
  "host_unavailable",
  "invalid_request",
  "project_unavailable",
  "unsupported_host",
  "workspace_unavailable",
]);

/** Core answers a malformed request (model, options) with 400 invalid_request; those pass through. */
function isSpawnTargetError(error: unknown): error is Error {
  return (
    isBbHttpError(error) &&
    error.code !== null &&
    SPAWN_TARGET_ERROR_CODES.has(error.code) &&
    !(error.code === "invalid_request" && error.status === 400)
  );
}

async function mapSpawnTargetError(
  bb: Pick<BbPluginApi, "sdk">,
  error: unknown,
  environment: SpawnEnvironment,
  signal?: AbortSignal,
): Promise<never> {
  if (signal?.aborted) throw error;
  if (
    environment.type === "host" &&
    environment.hostId !== undefined &&
    environment.workspace.type !== "personal" &&
    isSpawnTargetError(error)
  ) {
    const { hostId, workspace } = environment;
    const machine = await withDeadline(
      (sig) => bb.sdk.hosts.get({ hostId, signal: sig }),
      SPAWN_SDK_DEADLINE_MS,
      signal,
    )
      .then((host) => host.name)
      .catch(() => hostId);
    const target =
      workspace.type === "managed-worktree"
        ? `create a worktree on ${machine} from ${workspace.baseBranch.kind === "named" ? workspace.baseBranch.name : "the default branch"}`
        : `open the project folder on ${machine}`;
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    throw new SpawnError("spawn_target_invalid", `Could not ${target}: ${detail}`, {
      cause: error,
    });
  }
  if (error instanceof SpawnError) throw error;
  throw new SpawnError("spawn_failed", error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

/** Per-task guard: runs on one task wait for each other; different tasks run in parallel. */
export function createTaskGuard() {
  const guards = new Map<string, Promise<void>>();
  return async function withTaskGuard<T>(
    key: string,
    run: (waited: boolean) => Promise<T>,
  ): Promise<T> {
    const previous = guards.get(key);
    let release = () => {};
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chained = (previous ?? Promise.resolve()).then(() => mine);
    guards.set(key, chained);
    if (previous !== undefined) await previous;
    try {
      return await run(previous !== undefined);
    } finally {
      release();
      if (guards.get(key) === chained) guards.delete(key);
    }
  };
}

/** Verify a task's Tasks project exists, belongs to `expectedRepo`, and links to its exact bb project. */
function verifyOwnedProject(
  expectedRepo: Repo,
  task: Pick<TrackerTask, "key" | "projectId">,
  projects: readonly TrackerProject[],
): { project: TrackerProject; linkedBbProjectId: string } {
  const project =
    (task.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === task.projectId)) ??
    projects.find((entry) => entry.prefix === taskPrefix(task.key));
  if (project === undefined) {
    throw new SpawnError("spawn_failed", `Project not found for ${task.key}`);
  }
  if (project.prefix !== expectedRepo.tasksProjectKey) {
    throw new SpawnError(
      "spawn_failed",
      `${task.key} (project ${project.prefix}) is not in this Captain's repo ${expectedRepo.tasksProjectKey}`,
    );
  }
  if (project.linkedBbProjectId === null) {
    throw new SpawnError(
      "project_not_linked",
      `Task project "${project.name}" is not linked to a bb project`,
    );
  }
  if (project.linkedBbProjectId !== expectedRepo.bbProjectId) {
    throw new SpawnError(
      "spawn_failed",
      `Task project "${project.name}" is linked to ${project.linkedBbProjectId}, not this Captain's repo ${expectedRepo.bbProjectId}`,
    );
  }
  return { project, linkedBbProjectId: expectedRepo.bbProjectId };
}

async function readSpawnContext(
  deps: Pick<SpawnDeps, "tracker">,
  expectedRepo: Repo,
  input: {
    taskId: string;
    task?: TrackerTask;
    listProjects?: () => Promise<TrackerProject[]>;
  },
): Promise<{
  task: TrackerTask;
  project: TrackerProject;
  linkedBbProjectId: string;
  subtasks: TrackerTask[];
  attachments: TrackerAttachment[];
  recentComments: TrackerComment[];
}> {
  const [task, projects, subtasks, taskAttachments, comments] = await Promise.all([
    input.task === undefined ? deps.tracker.getTask(input.taskId) : Promise.resolve(input.task),
    input.listProjects === undefined ? deps.tracker.listProjects() : input.listProjects(),
    deps.tracker.listSubtasks(input.taskId),
    deps.tracker.listAttachments(input.taskId),
    deps.tracker.listComments(input.taskId),
  ]);
  if (task === null) {
    throw new SpawnError("spawn_failed", `Task not found: ${input.taskId}`);
  }
  const { project, linkedBbProjectId } = verifyOwnedProject(expectedRepo, task, projects);
  return {
    task,
    project,
    linkedBbProjectId,
    subtasks,
    attachments: collectAttachments(taskAttachments, comments),
    recentComments: comments.slice(-5),
  };
}

/** Move a `backlog` or `todo` task to `in_progress`, leaving `in_review` and other statuses alone. */
export async function advanceTaskToInProgress(
  deps: Pick<SpawnDeps, "tracker">,
  captain: Pick<Captain, "name">,
  task: Pick<TrackerTask, "id" | "key" | "status">,
): Promise<string | null> {
  if (task.status !== "backlog" && task.status !== "todo") return null;
  try {
    await deps.tracker.updateTaskStatus({
      taskId: task.id,
      status: "in_progress",
      authorName: `${captain.name} Captain`,
    });
    return null;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return `warning: ${task.key} stayed ${task.status}: ${detail}`;
  }
}

/** Set a crew thread's push level with a deadline, returning a warning line instead of throwing. */
export async function applyPushLevel(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const warning = await withDeadline(
      () => setPushLevel(bb, threadId),
      SPAWN_SDK_DEADLINE_MS,
      signal,
    );
    return warning === null ? null : `warning: ${warning}`;
  } catch (error) {
    if (signal?.aborted) throw error;
    return `warning: push level not set: ${(error as Error).message}`;
  }
}

/**
 * Attach one known thread to `task` in Tasks. When the attach call times out,
 * check ONLY that exact thread id via `crewSnapshot([threadId])` to see whether
 * Tasks already committed the attachment before timing out.
 */
async function attachKnownThread(
  deps: Pick<SpawnDeps, "tasks">,
  task: Pick<TrackerTask, "id" | "key">,
  threadId: string,
  presetName: string,
  signal?: AbortSignal,
): Promise<string[]> {
  try {
    await deps.tasks.attachThread({ taskId: task.id, threadId, presetName });
    return [];
  } catch (error) {
    if (!(error instanceof TasksError) || !error.timedOut) throw error;
    const rows = await deps.tasks
      .crewSnapshot([threadId], undefined, signal)
      .catch((snapshotError: unknown) => {
        if (signal?.aborted) throw snapshotError;
        return null;
      });
    if (rows !== null && rows.some((row) => row.task.id === task.id)) {
      return [`${task.key}: Tasks did not answer in time; found its new thread ${threadId}`];
    }
    throw new TasksError(`${error.message}, and no new thread is on ${task.key} yet`, {
      cause: error,
      timedOut: true,
    });
  }
}

/**
 * Dedupe before spawning: return an existing crew thread for `(taskId, role)`
 * from either live Tasks attachments or Captain's `pluginMetadata.crew`. An
 * unattached or errored thread that fallback has not yet handled counts as
 * existing so dispatch converges/attaches it instead of spawning a duplicate.
 */
export function findExistingCrewForTask(
  deps: Pick<SpawnDeps, "store">,
  crew: readonly CrewThread[],
  taskId: string,
  taskKey: string,
  role: Role,
): CrewThread | undefined {
  const attached = crewOnTask(crew, taskKey, role)[0];
  if (attached !== undefined) return attached;
  const matched = crew
    .filter((member) => {
      if (member.meta?.taskId !== taskId || member.meta.role !== role) return false;
      if (member.thread.status !== "error") return true;
      return (
        deps.store.fallback(member.thread.id) === null &&
        deps.store.noticeSeenAt(NOTICE.noFallback(member.thread.id, member.thread.updatedAt)) ===
          null
      );
    })
    .sort((a, b) => b.thread.createdAt - a.thread.createdAt);
  return matched[0];
}

function syncCrewRoleFromMetadata(
  deps: Pick<SpawnDeps, "store">,
  captain: Captain,
  thread: CrewThread["thread"],
  meta: CrewMetadata,
  rulesInCrewMd: number,
  signal?: AbortSignal,
): boolean {
  signal?.throwIfAborted();
  if (deps.store.pendingAdoption(thread.id, captain.threadId) !== null) return false;
  const existing = deps.store.crewRole(thread.id);
  if (existing === null) {
    if (deps.store.hasCrewRow(thread.id)) return false;
    deps.store.putCrewRole({
      threadId: thread.id,
      captainId: captain.threadId,
      role: meta.role,
      reportDueSince: thread.createdAt,
      contractSent: true,
      rung: meta.rung,
      baseBranch: meta.baseBranch,
    });
    deps.store.markRulesSeen(thread.id, rulesInCrewMd);
    return true;
  }
  const missingRung = existing.rung === null && meta.rung !== null;
  const missingBranch = existing.baseBranch === null && meta.baseBranch !== null;
  if (
    existing.captainId === captain.threadId &&
    existing.role === meta.role &&
    (missingRung || missingBranch)
  ) {
    deps.store.putCrewRole({
      ...existing,
      rung: existing.rung ?? meta.rung,
      baseBranch: existing.baseBranch ?? meta.baseBranch,
    });
    return true;
  }
  return false;
}

export type ReconcileOptions = {
  knownTasks?: ReadonlyMap<string, TrackerTask>;
  listProjects?: () => Promise<TrackerProject[]>;
  signal?: AbortSignal;
};

/**
 * Idempotently reconcile one child thread carrying Captain's `pluginMetadata.crew`:
 * validate `captain.repos`, write `crew_roles` from metadata, attach in Tasks
 * when missing, advance `backlog`/`todo` to `in_progress` (keeping `in_review`),
 * and set push level.
 */
export async function reconcileCrewMember(
  deps: SpawnDeps,
  captain: Captain,
  member: CrewThread,
  options: ReconcileOptions = {},
): Promise<string[]> {
  const meta = member.meta;
  if (meta === null) return [];
  const { signal } = options;
  signal?.throwIfAborted();
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(meta.taskKey));
  if (repo === undefined) {
    throw new SpawnError("spawn_failed", `${meta.taskKey} is not in this Captain's repos`);
  }

  const notes: string[] = [];
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  const wroteRole = syncCrewRoleFromMetadata(
    deps,
    captain,
    member.thread,
    meta,
    rulesInCrewMd,
    signal,
  );
  const attachedRow = member.rows.find((row) => row.task.id === meta.taskId);
  if (attachedRow !== undefined) {
    const taskForStatus = options.knownTasks?.get(meta.taskId) ?? attachedRow.task;
    const statusNote = await advanceTaskToInProgress(deps, captain, taskForStatus);
    if (statusNote !== null) notes.push(statusNote);
    if (wroteRole) {
      const pushNote = await applyPushLevel(deps.bb, member.thread.id, signal);
      if (pushNote !== null) notes.push(pushNote);
    }
    return notes;
  }

  const [task, projects] = await Promise.all([
    options.knownTasks?.has(meta.taskId)
      ? Promise.resolve(options.knownTasks.get(meta.taskId) ?? null)
      : deps.tracker.getTask(meta.taskId),
    options.listProjects === undefined ? deps.tracker.listProjects() : options.listProjects(),
  ]);
  signal?.throwIfAborted();
  if (task === null) {
    throw new SpawnError("spawn_failed", `Task not found: ${meta.taskId}`);
  }
  verifyOwnedProject(repo, task, projects);

  const presetName =
    meta.rung === null
      ? ROLE_SPECS[meta.role].label
      : rungPresetName(meta.role as LadderRole, meta.rung);
  notes.push(...(await attachKnownThread(deps, task, member.thread.id, presetName, signal)));
  const statusNote = await advanceTaskToInProgress(deps, captain, task);
  if (statusNote !== null) notes.push(statusNote);
  const pushNote = await applyPushLevel(deps.bb, member.thread.id, signal);
  if (pushNote !== null) notes.push(pushNote);
  signal?.throwIfAborted();
  recordDispatched(deps, captain, task);
  return notes;
}

function memberNeedsReconcile(deps: Pick<SpawnDeps, "store">, member: CrewThread): boolean {
  const meta = member.meta;
  if (meta === null) return false;
  const attached = member.rows.find((row) => row.task.id === meta.taskId);
  if (attached === undefined) return true;
  if (attached.task.status === "backlog" || attached.task.status === "todo") return true;
  const existing = deps.store.crewRole(member.thread.id);
  if (existing === null) return !deps.store.hasCrewRow(member.thread.id);
  return (
    (existing.rung === null && meta.rung !== null) ||
    (existing.baseBranch === null && meta.baseBranch !== null)
  );
}

/**
 * Reconcile every child with Captain metadata that is unattached, missing its
 * role record, or still `backlog`/`todo`. Errors are logged per thread and
 * retried on the next pass; aborts rethrow immediately.
 */
export async function reconcileCrew(
  deps: SpawnDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  options: { listProjects?: () => Promise<TrackerProject[]>; signal?: AbortSignal } = {},
): Promise<void> {
  const todo = crew.filter((member) => memberNeedsReconcile(deps, member));
  if (todo.length === 0) return;
  let projects: Promise<TrackerProject[]> | undefined;
  const listProjects = options.listProjects ?? (() => (projects ??= deps.tracker.listProjects()));
  for (const member of todo) {
    options.signal?.throwIfAborted();
    try {
      const notes = await reconcileCrewMember(deps, captain, member, {
        listProjects,
        signal: options.signal,
      });
      for (const note of notes) deps.bb.log.info(note);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      deps.bb.log.warn(
        `reconcile for ${member.thread.id} (${member.meta?.taskKey ?? "?"}) paused, next pass retries: ${(error as Error).message}`,
      );
    }
  }
}

/**
 * Spawn one crew thread directly through bb with its binding stamped in
 * Captain's `pluginMetadata.crew`, record its role row, attach it to its task
 * in Tasks, move backlog/todo tasks to `in_progress`, and set its push level.
 */
export async function spawnCrew(
  deps: SpawnDeps,
  captain: Captain,
  start: {
    taskId: string;
    taskKey: string;
    /** Validated task from `dispatch`, avoiding a redundant `getTask` RPC. */
    task?: TrackerTask;
    role: LadderRole;
    rung: number;
    spec: Rung;
    defaults: RoleExecutionDefaults;
    baseBranch: string | undefined;
    /** Crew thread ids before the spawn. */
    known: ReadonlySet<string>;
    /** Failed thread id this spawn restarts, when launched by rate-limit fallback. */
    restarts?: string;
    /** Optional memoized host/project reader shared with rung checks. */
    cache?: SpawnReadCache;
    /** Optional memoized Tasks project list shared across units in one dispatch or pass. */
    listProjects?: () => Promise<TrackerProject[]>;
    /** Optional abort signal (from background fallback pass) checked before SDK and store writes. */
    signal?: AbortSignal;
  },
): Promise<{ threadId: string; notes: string[] }> {
  const { signal } = start;
  signal?.throwIfAborted();
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(start.taskKey));
  if (repo === undefined) {
    throw new SpawnError("spawn_failed", `${start.taskKey} is not in this Captain's repos`);
  }
  // Read before the spawn: the new session's CREW.md holds at least these rules.
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  deps.registry.setPending(captain.threadId, start.taskKey, start.role, start.known);
  try {
    const [contextResult, envResult] = await Promise.allSettled([
      readSpawnContext(deps, repo, {
        taskId: start.taskId,
        task: start.task,
        listProjects: start.listProjects,
      }),
      presetSpawnEnvironment(
        deps.bb,
        start.defaults,
        repo.bbProjectId,
        start.baseBranch,
        start.cache,
        signal,
      ),
    ]);
    signal?.throwIfAborted();
    if (contextResult.status === "rejected") throw contextResult.reason;
    if (envResult.status === "rejected") throw envResult.reason;
    const context = contextResult.value;
    const environment = envResult.value;

    const title = crewThreadTitle(context.task);
    const prompt = buildSeedPrompt({
      task: context.task,
      project: context.project,
      subtasks: context.subtasks,
      attachments: context.attachments,
      recentComments: context.recentComments,
      presetInstructions: start.defaults.instructions,
      extraInstructions: roleContract(deps, start.role),
      reportContract: deps.files.read("report"),
    });
    const metadata = crewMetadataPayload({
      taskId: context.task.id,
      taskKey: context.task.key,
      role: start.role,
      rung: start.rung,
      baseBranch: start.baseBranch ?? null,
      ...(start.restarts === undefined ? {} : { restarts: start.restarts }),
    });
    const thread = await withDeadline(
      () =>
        deps.bb.sdk.threads.spawn({
          projectId: context.linkedBbProjectId,
          environment,
          parentThreadId: captain.threadId,
          parentNotifications: "stuck",
          senderThreadId: captain.threadId,
          providerId: start.spec.providerId,
          model: start.spec.model,
          reasoningLevel: start.spec.reasoningLevel,
          ...(start.spec.serviceTier === undefined ? {} : { serviceTier: start.spec.serviceTier }),
          permissionMode: start.defaults.permissionMode,
          title,
          prompt,
          pluginMetadata: metadata,
        }),
      SPAWN_THREAD_DEADLINE_MS,
      signal,
    ).catch((error: unknown) => mapSpawnTargetError(deps.bb, error, environment, signal));

    signal?.throwIfAborted();
    deps.store.putCrewRole({
      threadId: thread.id,
      captainId: captain.threadId,
      role: start.role,
      reportDueSince: deps.now(),
      contractSent: true,
      rung: start.rung,
      baseBranch: start.baseBranch ?? null,
    });
    deps.store.markRulesSeen(thread.id, rulesInCrewMd);

    const presetName = rungPresetName(start.role, start.rung);
    const notes = await attachKnownThread(deps, context.task, thread.id, presetName, signal);
    const statusNote = await advanceTaskToInProgress(deps, captain, context.task);
    if (statusNote !== null) notes.push(statusNote);
    const pushNote = await applyPushLevel(deps.bb, thread.id, signal);
    if (pushNote !== null) notes.push(pushNote);
    return { threadId: thread.id, notes };
  } finally {
    deps.registry.clearPending(captain.threadId, start.taskKey);
  }
}

/** The role's contract, carried into the first prompt whatever the session timing. */
export function roleContract(deps: Pick<CommandDeps, "files">, role: Role): string {
  const contract = ROLE_SPECS[role].contract;
  return contract === null ? "" : deps.files.read(contract);
}
