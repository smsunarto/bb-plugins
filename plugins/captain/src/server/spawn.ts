import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { crewOnTask, readCrew, taskPrefix } from "./crew.ts";
import { withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import { setPushLevel } from "./push.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role, type RoleExecutionDefaults } from "./roles.ts";
import type { PendingAttach } from "./store.ts";
import { TasksError } from "./tasks-client.ts";
import type { TrackerAttachment, TrackerComment, TrackerProject, TrackerTask } from "./tracker.ts";
import { truncateToWidth } from "./width.ts";

/**
 * Starting one crew thread directly through `bb.sdk.threads.spawn`, shared by
 * `dispatch` and the rate-limit fallback: build the seed prompt from the task,
 * pick the host and worktree from the role defaults, spawn the thread, durably
 * record its role and pending-attach marker, attach it to its Tasks task, move
 * backlog/todo tasks to `in_progress`, and clear the pending-attach marker.
 * Both callers hold the task's guard, so two starts of one task never race.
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
const SPAWN_SDK_DEADLINE_MS = 10_000;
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
    () =>
      bb.sdk.projects.branches({
        projectId: bbProjectId,
        hostId,
        limit: "1",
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
      () => bb.sdk.hosts.get({ hostId }),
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

async function readSpawnContext(
  deps: Pick<SpawnDeps, "tracker">,
  captain: Captain,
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
  const project =
    (task.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === task.projectId)) ??
    projects.find((entry) => entry.prefix === taskPrefix(task.key));
  if (project === undefined) {
    throw new SpawnError("spawn_failed", `Project not found for ${task.key}`);
  }
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === project.prefix);
  if (repo === undefined) {
    throw new SpawnError(
      "spawn_failed",
      `${task.key} (project ${project.prefix}) is not in this Captain's repos`,
    );
  }
  if (project.linkedBbProjectId === null) {
    throw new SpawnError(
      "project_not_linked",
      `Task project "${project.name}" is not linked to a bb project`,
    );
  }
  if (project.linkedBbProjectId !== repo.bbProjectId) {
    throw new SpawnError(
      "spawn_failed",
      `Task project "${project.name}" is linked to ${project.linkedBbProjectId}, not this Captain's repo ${repo.bbProjectId}`,
    );
  }
  return {
    task,
    project,
    linkedBbProjectId: project.linkedBbProjectId,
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

async function applyPushLevel(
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

async function attachAndAdvanceTask(
  deps: SpawnDeps,
  captain: Captain,
  task: Pick<TrackerTask, "id" | "key" | "status">,
  spawnedThreadId: string,
  start: {
    taskKey: string;
    role: LadderRole;
    rung: number;
    presetName?: string;
    known: ReadonlySet<string>;
  },
  signal?: AbortSignal,
): Promise<{ threadId: string; notes: string[] }> {
  let threadId = spawnedThreadId;
  const notes: string[] = [];
  const presetName = start.presetName ?? rungPresetName(start.role, start.rung);
  try {
    await deps.tasks.attachThread({
      taskId: task.id,
      threadId,
      presetName,
    });
  } catch (error) {
    if (!(error instanceof TasksError) || !error.timedOut) throw error;
    const late = await findLateThread(
      deps,
      captain,
      { taskKey: start.taskKey, role: start.role, known: start.known, spawnedThreadId },
      signal,
    );
    if (late === null) {
      throw new TasksError(`${error.message}, and no new thread is on ${start.taskKey} yet`, {
        cause: error,
        timedOut: true,
      });
    }
    threadId = late;
    notes.push(`${start.taskKey}: Tasks did not answer in time; found its new thread ${late}`);
  }

  signal?.throwIfAborted();
  deps.store.clearPendingAttach(spawnedThreadId);
  if (threadId !== spawnedThreadId) deps.store.clearPendingAttach(threadId);

  const statusNote = await advanceTaskToInProgress(deps, captain, task);
  if (statusNote !== null) notes.push(statusNote);
  return { threadId, notes };
}

/**
 * Retry attaching a previously spawned crew thread whose Tasks attach failed or
 * timed out, advancing `backlog`/`todo` to `in_progress` and setting push level.
 */
export async function retryPendingAttach(
  deps: SpawnDeps,
  captain: Captain,
  pending: PendingAttach,
  task: Pick<TrackerTask, "id" | "key" | "status">,
  known: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<{ threadId: string; notes: string[] }> {
  const attached = await attachAndAdvanceTask(
    deps,
    captain,
    task,
    pending.threadId,
    {
      taskKey: task.key,
      role: pending.role as LadderRole,
      rung: pending.rung,
      presetName: pending.presetName,
      known,
    },
    signal,
  );
  const pushNote = await applyPushLevel(deps.bb, attached.threadId, signal);
  if (pushNote !== null) attached.notes.push(pushNote);
  return attached;
}

/**
 * Spawn one crew thread directly through bb, durably record its role row and
 * pending-attach marker, attach it to its task in Tasks, move backlog/todo
 * tasks to `in_progress`, and set its push level.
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
      readSpawnContext(deps, captain, {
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
        }),
      SPAWN_THREAD_DEADLINE_MS,
      signal,
    ).catch((error: unknown) => mapSpawnTargetError(deps.bb, error, environment, signal));

    signal?.throwIfAborted();
    const now = deps.now();
    deps.store.beginCrewAttach(
      {
        threadId: thread.id,
        captainId: captain.threadId,
        role: start.role,
        reportDueSince: now,
        contractSent: true,
        rung: start.rung,
        baseBranch: start.baseBranch ?? null,
      },
      {
        threadId: thread.id,
        captainId: captain.threadId,
        taskId: context.task.id,
        taskKey: context.task.key,
        role: start.role,
        rung: start.rung,
        presetName: rungPresetName(start.role, start.rung),
      },
      rulesInCrewMd,
      now,
    );

    const attached = await attachAndAdvanceTask(
      deps,
      captain,
      context.task,
      thread.id,
      start,
      signal,
    );
    const pushNote = await applyPushLevel(deps.bb, attached.threadId, signal);
    if (pushNote !== null) attached.notes.push(pushNote);
    return attached;
  } finally {
    deps.registry.clearPending(captain.threadId, start.taskKey);
  }
}

/**
 * After an attach deadline: prefer the exact `spawnedThreadId` if Tasks
 * attached it, otherwise only a fresh child of this Captain that already carries
 * `start.role` — never bind a thread with a null or different role.
 */
async function findLateThread(
  deps: SpawnDeps,
  captain: Captain,
  start: { taskKey: string; role: Role; known: ReadonlySet<string>; spawnedThreadId: string },
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const crew = await readCrew(deps, captain.threadId, signal);
    const attached = crewOnTask(crew, start.taskKey);
    const exact = attached.find((member) => member.thread.id === start.spawnedThreadId);
    if (exact !== undefined) return exact.thread.id;
    const fresh = attached.find(
      (member) => !start.known.has(member.thread.id) && member.role === start.role,
    );
    return fresh?.thread.id ?? null;
  } catch (error) {
    if (error instanceof TasksError) return null;
    throw error;
  }
}

/** The role's contract, carried into the first prompt whatever the session timing. */
export function roleContract(deps: Pick<CommandDeps, "files">, role: Role): string {
  const contract = ROLE_SPECS[role].contract;
  return contract === null ? "" : deps.files.read(contract);
}
