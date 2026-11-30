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
import type { CrewRow } from "./issues.ts";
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
  "bb" | "store" | "registry" | "tracker" | "tasks" | "issues" | "files" | "now"
>;

export type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

export type SpawnErrorCode =
  | "project_not_linked"
  | "spawn_target_invalid"
  | "spawn_failed"
  | "task_not_found";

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
export const RECONCILE_BUDGET_MS = 5_000;
const RECONCILE_CONCURRENCY = 2;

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

export type OwnedProjectResult =
  | { ok: true; project: TrackerProject; linkedBbProjectId: string }
  | { ok: false; code: SpawnErrorCode; reason: string };

/** Check that a task's Tasks project exists, belongs to `expectedRepo`, and links to its exact bb project. */
export function checkOwnedProject(
  expectedRepo: Repo,
  task: Pick<TrackerTask, "key" | "projectId">,
  projects: readonly TrackerProject[],
): OwnedProjectResult {
  const project =
    (task.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === task.projectId)) ??
    projects.find((entry) => entry.prefix === taskPrefix(task.key));
  if (project === undefined) {
    return { ok: false, code: "spawn_failed", reason: `Project not found for ${task.key}` };
  }
  if (project.prefix !== expectedRepo.tasksProjectKey) {
    return {
      ok: false,
      code: "spawn_failed",
      reason: `${task.key} (project ${project.prefix}) is not in this Captain's repo ${expectedRepo.tasksProjectKey}`,
    };
  }
  if (project.linkedBbProjectId === null) {
    return {
      ok: false,
      code: "project_not_linked",
      reason: `Task project "${project.name}" is not linked to a bb project`,
    };
  }
  if (project.linkedBbProjectId !== expectedRepo.bbProjectId) {
    return {
      ok: false,
      code: "spawn_failed",
      reason: `Task project "${project.name}" is linked to ${project.linkedBbProjectId}, not this Captain's repo ${expectedRepo.bbProjectId}`,
    };
  }
  return { ok: true, project, linkedBbProjectId: expectedRepo.bbProjectId };
}

/** Verify a task's Tasks project exists, belongs to `expectedRepo`, and links to its exact bb project. */
function verifyOwnedProject(
  expectedRepo: Repo,
  task: Pick<TrackerTask, "key" | "projectId">,
  projects: readonly TrackerProject[],
): { project: TrackerProject; linkedBbProjectId: string } {
  const result = checkOwnedProject(expectedRepo, task, projects);
  if (!result.ok) throw new SpawnError(result.code, result.reason);
  return { project: result.project, linkedBbProjectId: result.linkedBbProjectId };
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
    throw new SpawnError("task_not_found", `Task not found: ${input.taskId}`);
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
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  if (task.status !== "backlog" && task.status !== "todo") return null;
  try {
    await deps.tracker.updateTaskStatus({
      taskId: task.id,
      status: "in_progress",
      authorName: `${captain.name} Captain`,
    });
    return null;
  } catch (error) {
    if (signal?.aborted) throw error;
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
      (sig) => setPushLevel(bb, threadId, sig),
      SPAWN_SDK_DEADLINE_MS,
      signal,
    );
    return warning === null ? null : `warning: ${warning}`;
  } catch (error) {
    if (signal?.aborted) throw error;
    return `warning: push level not set: ${(error as Error).message}`;
  }
}

/** Who a crew attach binds, as `issue_threads` records it. */
export type CrewBinding = { captainId: string; role: Role; rung: number | null };

/**
 * Attach one known thread to `task` in Tasks, then bind it in Captain's
 * `issue_threads`. When the attach call times out, read ONLY that exact
 * thread's crew rows to see whether Tasks already committed the attachment
 * before timing out; that read binds it.
 */
export async function attachKnownThread(
  deps: Pick<SpawnDeps, "tasks" | "issues" | "now">,
  task: Pick<TrackerTask, "id" | "key">,
  threadId: string,
  presetName: string,
  binding: CrewBinding,
  signal?: AbortSignal,
): Promise<string[]> {
  const bind = () => {
    const at = deps.now();
    deps.issues.bind({
      threadId,
      taskId: task.id,
      taskKey: task.key,
      captainId: binding.captainId,
      role: binding.role,
      rung: binding.rung,
      presetName,
      liveStatus: null,
      source: "dispatch",
      attachedAt: at,
      updatedAt: at,
    });
  };
  try {
    await deps.tasks.attachThread({ taskId: task.id, threadId, presetName }, signal);
    bind();
    return [];
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!(error instanceof TasksError) || !error.timedOut) throw error;
    const rows = await deps.issues
      .read([threadId], undefined, signal)
      .catch((snapshotError: unknown) => {
        if (signal?.aborted) throw snapshotError;
        return null;
      });
    if (rows !== null && rows.some((row) => row.task.id === task.id)) {
      bind();
      return [`${task.key}: Tasks did not answer in time; found its new thread ${threadId}`];
    }
    throw new TasksError(`${error.message}, and no new thread is on ${task.key} yet`, {
      cause: error,
      timedOut: true,
    });
  }
}

/**
 * True when a child carries this Captain's crew metadata and has never finished
 * its first attach (and is not mid-adoption). Once `attachedAt` is recorded,
 * Tasks detaches and manual status changes are respected.
 */
export function isNeverAttachedCrew(
  deps: Pick<SpawnDeps, "store">,
  captainId: string,
  threadId: string,
  meta: CrewMetadata | null,
): boolean {
  if (meta === null || meta.captainId !== captainId) return false;
  if (deps.store.pendingAdoption(threadId, captainId) !== null) return false;
  const existing = deps.store.crewRole(threadId);
  if (existing !== null) return existing.captainId === captainId && existing.attachedAt === null;
  return !deps.store.hasCrewRow(threadId);
}

/**
 * Dedupe before spawning: return an existing crew thread for `(taskId, role)`
 * from either live Tasks attachments or a never-attached thread carrying this
 * Captain's `pluginMetadata.crew`. Once a thread has been attached, a detach in
 * Tasks is respected and it no longer counts as live crew.
 */
export function findExistingCrewForTask(
  deps: Pick<SpawnDeps, "store">,
  captainId: string,
  crew: readonly CrewThread[],
  taskId: string,
  taskKey: string,
  role: Role,
): CrewThread | undefined {
  const attached = crewOnTask(crew, taskKey, role)[0];
  if (attached !== undefined) return attached;
  const matched = crew
    .filter((member) => {
      if (!isNeverAttachedCrew(deps, captainId, member.thread.id, member.meta)) return false;
      if (member.meta?.taskId !== taskId || member.meta.role !== role) return false;
      // An errored or held thread is taken back only when no fallback has it.
      if (member.thread.status !== "error" && !member.held) return true;
      return (
        deps.store.fallback(member.thread.id) === null &&
        deps.store.noticeSeenAt(NOTICE.noFallback(member.thread.id, member.thread.updatedAt)) ===
          null
      );
    })
    .sort((a, b) => b.thread.createdAt - a.thread.createdAt);
  return matched[0];
}

function recordReconciledRole(
  deps: Pick<SpawnDeps, "store" | "now">,
  captain: Captain,
  thread: CrewThread["thread"],
  meta: CrewMetadata,
  rulesInCrewMd: number,
  signal?: AbortSignal,
): boolean {
  signal?.throwIfAborted();
  const attachedAt = deps.now();
  // Never overwrite spawn-written fields from metadata; only backfill missing rows and stamp first attach.
  const wrote = deps.store.backfillCrewRole({
    threadId: thread.id,
    captainId: captain.threadId,
    role: meta.role,
    reportDueSince: thread.createdAt,
    contractSent: true,
    rung: meta.rung,
    baseBranch: meta.baseBranch,
    attachedAt,
  });
  if (wrote) {
    deps.store.markRulesSeen(thread.id, rulesInCrewMd);
  } else {
    deps.store.markCrewAttached(thread.id, attachedAt);
  }
  return wrote;
}

export type ReconcileOptions = {
  knownTasks?: ReadonlyMap<string, TrackerTask>;
  listProjects?: () => Promise<TrackerProject[]>;
  signal?: AbortSignal;
};

async function reconcileAttachedMember(
  deps: SpawnDeps,
  captain: Captain,
  repo: Repo,
  member: CrewThread,
  meta: CrewMetadata,
  attached: { row: CrewRow; task: Pick<TrackerTask, "id" | "key" | "status" | "projectId"> },
  projects: readonly TrackerProject[],
  rulesInCrewMd: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const { row, task: taskForStatus } = attached;
  verifyOwnedProject(repo, taskForStatus, projects);
  const notes: string[] = [];
  const wroteRole = recordReconciledRole(deps, captain, member.thread, meta, rulesInCrewMd, signal);
  // Tasks already holds the attachment; Captain's binding names who it is for.
  deps.issues.bind({
    threadId: member.thread.id,
    taskId: row.task.id,
    taskKey: row.task.key,
    captainId: captain.threadId,
    role: meta.role,
    rung: meta.rung,
    presetName: row.presetName,
    liveStatus: row.liveStatus,
    source: "dispatch",
    attachedAt: Date.parse(row.attachedAt) || deps.now(),
    updatedAt: deps.now(),
  });
  const statusNote = await advanceTaskToInProgress(deps, captain, taskForStatus, signal);
  if (statusNote !== null) notes.push(statusNote);
  if (wroteRole) {
    const pushNote = await applyPushLevel(deps.bb, member.thread.id, signal);
    if (pushNote !== null) notes.push(pushNote);
  }
  return notes;
}

/**
 * Idempotently complete the first attach for one never-attached child carrying
 * this Captain's `pluginMetadata.crew`: verify `captain.repos`, attach in Tasks
 * when missing, record `crew_roles` + `attachedAt`, advance `backlog`/`todo` to
 * `in_progress` once (keeping `in_review`), and set push level.
 */
export async function reconcileCrewMember(
  deps: SpawnDeps,
  captain: Captain,
  member: CrewThread,
  options: ReconcileOptions = {},
): Promise<string[]> {
  const meta = member.meta;
  if (!isNeverAttachedCrew(deps, captain.threadId, member.thread.id, meta) || meta === null) {
    return [];
  }
  const { signal } = options;
  signal?.throwIfAborted();
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(meta.taskKey));
  if (repo === undefined) {
    throw new SpawnError("spawn_failed", `${meta.taskKey} is not in this Captain's repos`);
  }

  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  const readProjects = () =>
    options.listProjects === undefined ? deps.tracker.listProjects() : options.listProjects();
  const attachedRow = member.rows.find((row) => row.task.id === meta.taskId);
  if (attachedRow !== undefined) {
    const projects = await readProjects();
    signal?.throwIfAborted();
    const taskForStatus = options.knownTasks?.get(meta.taskId) ?? attachedRow.task;
    return reconcileAttachedMember(
      deps,
      captain,
      repo,
      member,
      meta,
      { row: attachedRow, task: taskForStatus },
      projects,
      rulesInCrewMd,
      signal,
    );
  }

  const [task, projects] = await Promise.all([
    options.knownTasks?.has(meta.taskId)
      ? Promise.resolve(options.knownTasks.get(meta.taskId) ?? null)
      : deps.tracker.getTask(meta.taskId),
    readProjects(),
  ]);
  signal?.throwIfAborted();
  if (task === null) {
    throw new SpawnError("task_not_found", `Task not found: ${meta.taskId}`);
  }
  verifyOwnedProject(repo, task, projects);

  const presetName =
    meta.rung === null
      ? ROLE_SPECS[meta.role].label
      : rungPresetName(meta.role as LadderRole, meta.rung);
  const notes = await attachKnownThread(
    deps,
    task,
    member.thread.id,
    presetName,
    { captainId: captain.threadId, role: meta.role, rung: meta.rung },
    signal,
  );
  recordReconciledRole(deps, captain, member.thread, meta, rulesInCrewMd, signal);
  const statusNote = await advanceTaskToInProgress(deps, captain, task, signal);
  if (statusNote !== null) notes.push(statusNote);
  const pushNote = await applyPushLevel(deps.bb, member.thread.id, signal);
  if (pushNote !== null) notes.push(pushNote);
  signal?.throwIfAborted();
  recordDispatched(deps, captain, task);
  return notes;
}

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const item = items[next++];
      if (item !== undefined) await run(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

/**
 * Reconcile never-attached children carrying this Captain's metadata within a
 * bounded time budget and concurrency. Errors are logged per thread and retried
 * on the next pass; an outer abort rethrows immediately.
 */
export async function reconcileCrew(
  deps: SpawnDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  options: {
    listProjects?: () => Promise<TrackerProject[]>;
    signal?: AbortSignal;
    budgetMs?: number;
    concurrency?: number;
  } = {},
): Promise<void> {
  const todo = crew.filter((member) =>
    isNeverAttachedCrew(deps, captain.threadId, member.thread.id, member.meta),
  );
  if (todo.length === 0) return;
  let projects: Promise<TrackerProject[]> | undefined;
  const listProjects = options.listProjects ?? (() => (projects ??= deps.tracker.listProjects()));
  const budgetMs = options.budgetMs ?? RECONCILE_BUDGET_MS;
  const concurrency = Math.max(1, options.concurrency ?? RECONCILE_CONCURRENCY);
  try {
    await withDeadline(
      (scoped) =>
        runBounded(todo, concurrency, async (member) => {
          if (scoped.aborted) return;
          try {
            const notes = await reconcileCrewMember(deps, captain, member, {
              listProjects,
              signal: scoped,
            });
            for (const note of notes) deps.bb.log.info(note);
          } catch (error) {
            if (options.signal?.aborted) throw error;
            if (scoped.aborted) return;
            deps.bb.log.warn(
              `reconcile for ${member.thread.id} (${member.meta?.taskKey ?? "?"}) paused, next pass retries: ${(error as Error).message}`,
            );
          }
        }),
      budgetMs,
      options.signal,
    );
  } catch (error) {
    if (options.signal?.aborted) throw error;
    deps.bb.log.warn(
      `reconcile for ${captain.threadId} reached its time budget; next pass continues`,
    );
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
      captainId: captain.threadId,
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
      attachedAt: null,
    });
    deps.store.markRulesSeen(thread.id, rulesInCrewMd);

    const presetName = rungPresetName(start.role, start.rung);
    const notes = await attachKnownThread(
      deps,
      context.task,
      thread.id,
      presetName,
      { captainId: captain.threadId, role: start.role, rung: start.rung },
      signal,
    );
    signal?.throwIfAborted();
    deps.store.markCrewAttached(thread.id, deps.now());
    const statusNote = await advanceTaskToInProgress(deps, captain, context.task, signal);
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
