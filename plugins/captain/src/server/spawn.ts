import { servedCrewContract } from "./served.ts";
import { dispatchRound, roundSeed, attachReviewer } from "./rounds.ts";
import { repoKey } from "./store/captains.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewMetadataPayload,
  crewOnTask,
  findCaptainRepo,
  memoOnce,
  taskPrefix,
  type CrewMetadata,
  type CrewThread,
  recordDispatched,
} from "./crew.ts";
import { createKeyedLock, errorMessage, mapLimit, withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import { setPushLevel } from "./push.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role, type RoleExecutionDefaults } from "./roles.ts";
import { findConnectedSource } from "./rung-checks.ts";
import { NOTICE, type Repo } from "./store.ts";
import { delegateTask, TasksError, tasksFor } from "./tasks-client.ts";
import type { TasksAttachment, TasksComment, TasksProject, TasksTask } from "./tasks-client.ts";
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
  "bb" | "store" | "registry" | "tasks" | "issues" | "files" | "now" | "ship" | "drive"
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

export const crewThreadTitle = (task: Pick<TasksTask, "key" | "title">): string =>
  truncateToWidth(`${task.key} · ${task.title}`, MAX_CREW_THREAD_TITLE_WIDTH);

type SeedOptions = {
  role: LadderRole;
  neutralAttachmentIds?: readonly string[];
  baseBranch?: string;
};

export type SeedPromptInput = SeedOptions & {
  task: Pick<TasksTask, "key" | "title" | "description">;
  bbProjectId?: string;
  project: Pick<TasksProject, "name" | "linkedBbProjectId" | "native">;
  subtasks: readonly Pick<TasksTask, "key" | "title" | "status">[];
  attachments: readonly TasksAttachment[];
  recentComments: readonly (Partial<TasksComment> &
    Pick<TasksComment, "authorName" | "kind" | "body" | "createdAt">)[];
  presetInstructions: string;
  extraInstructions?: string;
  reportContract?: string;
};

const joinOrNone = <T>(items: readonly T[], fmt: (item: T) => string, sep = "\n"): string =>
  items.length === 0 ? "None." : items.map(fmt).join(sep);

function reviewFixtures(attachments: readonly TasksAttachment[], ids?: readonly string[]) {
  const selected = new Set(ids);
  return attachments.filter((a) => a.commentId == null && selected.has(a.id));
}

/** Build the first prompt of a crew thread. */
export function buildSeedPrompt(input: SeedPromptInput): string {
  const review = input.role === "review";
  const attachments = review
    ? reviewFixtures(input.attachments, input.neutralAttachmentIds)
    : input.attachments;
  const sections: [string, string][] = [
    ["Description", (input.task.description ?? "").trim() || "No description provided."],
    [
      "Project context",
      input.project.native
        ? `- Linear team: ${taskPrefix(input.task.key)}\n- bb project: ${input.bbProjectId ?? input.project.native.repo.bbProjectId}`
        : `- Name: ${input.project.name}\n- Linked bb project: ${input.bbProjectId ?? input.project.linkedBbProjectId ?? "Not linked"}`,
    ],
    ["Sub-tasks", joinOrNone(input.subtasks, (s) => `- ${s.key} · ${s.title} (${s.status})`)],
    [
      "Attachments",
      joinOrNone(
        attachments,
        (a) =>
          `- ${a.fileName} · ${a.id}${a.commentId ? " (comment " + a.commentId + ")" : ""}\n  Fetch with: bb tasks attachment get ${a.id} --out <path>`,
      ),
    ],
  ];
  if (review) {
    sections.push([
      "Review checkout",
      `- Environment: $BB_ENVIRONMENT_ID\n- Worktree base: ${input.baseBranch ?? "project default"}`,
    ]);
  } else {
    sections.push([
      "Recent comments",
      joinOrNone(
        input.recentComments,
        (c) =>
          `### ${c.authorName} · ${c.kind}${c.parentId === undefined ? "" : ` · ${c.threadId ?? "external"} · ${c.id}${c.parentId ? " reply to " + c.parentId : ""}`} · ${c.createdAt ?? ""}\n\n${c.body}${c.parentId === undefined ? "" : (c.attachments ?? []).map((a) => "\n- " + a.fileName + " · " + a.id).join("")}`,
        "\n\n",
      ),
    ]);
  }
  sections.push(
    ["Report-back contract", input.reportContract?.trim() ?? ""],
    ["Preset instructions", input.presetInstructions.trim()],
    ["Additional instructions", input.extraInstructions?.trim() ?? ""],
  );
  const body = sections
    .filter(([, text]) => text !== "")
    .map(([title, text]) => `## ${title}\n\n${text}`);
  return `# ${input.task.key} · ${input.task.title}\n\n${body.join("\n\n")}\n`;
}

function collectAttachments(
  taskAttachments: readonly TasksAttachment[],
  comments: readonly TasksComment[],
): TasksAttachment[] {
  const byId = new Map(taskAttachments.map((a) => [a.id, a]));
  for (const comment of comments)
    for (const attachment of comment.attachments ?? [])
      byId.set(
        attachment.id,
        comment.parentId === undefined ? attachment : { ...attachment, commentId: comment.id },
      );
  return [...byId.values()];
}

export const managedWorktree = (hostId: string, baseBranch: string | null): SpawnEnvironment => ({
  type: "host",
  hostId,
  workspace: {
    type: "managed-worktree",
    baseBranch: baseBranch === null ? { kind: "default" } : { kind: "named", name: baseBranch },
  },
});

const sdkWithDeadline = <T>(
  what: string,
  sdkRead: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> =>
  withDeadline(sdkRead, SPAWN_SDK_DEADLINE_MS, signal).catch((error: unknown) => {
    if (signal?.aborted) throw error instanceof Error ? error : new Error(String(error));
    if (error instanceof SpawnError) throw error;
    throw new SpawnError("spawn_failed", `Could not ${what}: ${errorMessage(error)}`, {
      cause: error,
    });
  });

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

async function readCachedOrSdk<T>(
  what: string,
  cache: SpawnReadCache | undefined,
  fromCache: (cache: SpawnReadCache) => Promise<T | null>,
  sdkRead: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (cache === undefined) return sdkWithDeadline(what, sdkRead, signal);
  const cached = await fromCache(cache);
  signal?.throwIfAborted();
  if (cached === null) throw new SpawnError("spawn_failed", `Could not ${what}`);
  return cached;
}

async function resolveProjectDefaultOnHost(
  bb: Pick<BbPluginApi, "sdk">,
  bbProjectId: string,
  hostId: string,
  signal: AbortSignal | undefined,
): Promise<SpawnEnvironment> {
  const config = await sdkWithDeadline(
    "read bb server config",
    () => bb.sdk.system.config(),
    signal,
  );
  if (hostId === config.primaryHostId) return { type: "project-default" };
  const branchTarget: SpawnEnvironment = {
    type: "host",
    hostId,
    workspace: { type: "unmanaged", path: null },
  };
  const { defaultWorktreeBaseBranch } = await withDeadline(
    (sig) => bb.sdk.projects.branches({ projectId: bbProjectId, hostId, limit: "1", signal: sig }),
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

  const project = await readCachedOrSdk(
    `read bb project ${bbProjectId}`,
    cache,
    (c) => c.project(bbProjectId),
    (sig) => bb.sdk.projects.get({ projectId: bbProjectId, signal: sig }),
    signal,
  );
  const projectDefault =
    defaults.environmentKind === "project-default" && baseBranchOverride === undefined;
  if (projectDefault && project.kind === "personal") return { type: "project-default" };
  const hosts = await readCachedOrSdk(
    "read machine list",
    cache,
    (c) => c.hostList(),
    (sig) => bb.sdk.hosts.list({ signal: sig }),
    signal,
  );
  const source = findConnectedSource(project, hosts);
  if (!source) {
    const offline = project.sources.map(
      (candidate) => hosts.find((host) => host.id === candidate.hostId)?.name ?? candidate.hostId,
    );
    const reason =
      offline.length === 0
        ? `bb project "${project.name}" has no source folder on any machine`
        : `bb project "${project.name}" has no source folder on a connected machine; it lives on ${offline.join(", ")}`;
    throw new SpawnError("spawn_target_invalid", reason);
  }
  return projectDefault
    ? resolveProjectDefaultOnHost(bb, bbProjectId, source.hostId, signal)
    : managedWorktree(source.hostId, baseBranch);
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
  if (!(error instanceof Error) || !("code" in error) || !("status" in error)) return false;
  const { code, status } = error as { code: unknown; status: unknown };
  return (
    typeof code === "string" &&
    typeof status === "number" &&
    SPAWN_TARGET_ERROR_CODES.has(code) &&
    !(code === "invalid_request" && status === 400)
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
  throw new SpawnError("spawn_failed", errorMessage(error), { cause: error });
}

/** Per-task guard: runs on one task wait for each other; different tasks run in parallel. */
export function createTaskGuard() {
  const lock = createKeyedLock();
  // A free lock can still have run work since dispatch read crew. Track completions
  // even on failure (a lost spawn reply can leave a thread). One counter avoids
  // retaining task IDs. Unrelated completions only cause an extra validation.
  let revision = 0;
  const guard: typeof lock = (key, work) =>
    lock(key, async (waited) => {
      try {
        return await work(waited);
      } finally {
        revision++;
      }
    });
  return Object.assign(guard, { revision: () => revision });
}

export type OwnedProjectResult =
  | { ok: true; project: TasksProject; linkedBbProjectId: string }
  | { ok: false; code: SpawnErrorCode; reason: string };

/** Check that a task's Tasks project exists, belongs to `expectedRepo`, and links to its exact bb project. */
export function checkOwnedProject(
  expectedRepo: Repo,
  task: Pick<TasksTask, "key" | "projectId">,
  projects: readonly TasksProject[],
): OwnedProjectResult {
  const fail = (reason: string, code: SpawnErrorCode = "spawn_failed"): OwnedProjectResult => ({
    ok: false,
    code,
    reason,
  });
  if (expectedRepo.linearTeamKey !== undefined) {
    const project = projects.find((p) => p.id === task.projectId);
    const bound = project?.native?.repo;
    if (
      !expectedRepo.linearTeamId ||
      !project ||
      bound?.linearTeamId !== expectedRepo.linearTeamId ||
      bound.linearOrganizationId !== expectedRepo.linearOrganizationId ||
      bound.bbProjectId !== expectedRepo.bbProjectId
    )
      return fail(
        "Unbound or wrong team. Check bb captain repo list and bb tasks show <key> --json",
      );
    return { ok: true, project, linkedBbProjectId: expectedRepo.bbProjectId };
  }
  const project =
    (task.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === task.projectId)) ??
    projects.find((entry) => entry.prefix === taskPrefix(task.key));
  if (project === undefined) return fail(`Project not found for ${task.key}`);
  if (project.prefix !== repoKey(expectedRepo))
    return fail(
      `${task.key} (project ${project.prefix}) is not in this Captain's repo ${repoKey(expectedRepo)}`,
    );
  if (project.linkedBbProjectId === null)
    return fail(
      `Task project "${project.name}" is not linked to a bb project`,
      "project_not_linked",
    );
  if (project.linkedBbProjectId !== expectedRepo.bbProjectId)
    return fail(
      `Task project "${project.name}" is linked to ${project.linkedBbProjectId}, not this Captain's repo ${expectedRepo.bbProjectId}`,
    );
  return { ok: true, project, linkedBbProjectId: expectedRepo.bbProjectId };
}

/** Verify a task's Tasks project exists, belongs to `expectedRepo`, and links to its exact bb project. */
function verifyOwnedProject(
  expectedRepo: Repo,
  task: Pick<TasksTask, "key" | "projectId">,
  projects: readonly TasksProject[],
) {
  const result = checkOwnedProject(expectedRepo, task, projects);
  if (!result.ok) throw new SpawnError(result.code, result.reason);
  return result;
}

function executionRepo(captain: Captain, id: string) {
  const repo = captain.repos.find((r) => r.bbProjectId === id);
  if (!repo)
    throw new SpawnError(
      "spawn_failed",
      "Unregistered checkout project " + id + " (check bb captain repo list)",
    );
  return repo;
}
function requireCaptainRepo(captain: Captain, taskKey: string, projectId?: string): Repo {
  const repo = findCaptainRepo(captain, taskKey, projectId);
  if (!repo) throw new SpawnError("spawn_failed", `${taskKey} is not in this Captain's repos`);
  return repo;
}

async function readSpawnContext(
  deps: Pick<SpawnDeps, "tasks">,
  expectedRepo: Repo,
  input: SeedOptions & {
    taskId: string;
    task?: TasksTask;
    listProjects?: () => Promise<TasksProject[]>;
  },
) {
  const review = input.role === "review";
  const files = review ? undefined : await deps.tasks.allAttachments?.(input.taskId);
  const [task, projects, subtasks, taskAttachments, comments] = await Promise.all([
    input.task ?? deps.tasks.getTask(input.taskId),
    input.listProjects?.() ?? deps.tasks.listProjects(),
    deps.tasks.listSubtasks(input.taskId),
    review && !input.neutralAttachmentIds?.length
      ? []
      : (files?.filter((a) => !a.commentId) ?? deps.tasks.listAttachments(input.taskId)),
    review ? [] : deps.tasks.listComments(input.taskId, undefined, files),
  ]);
  if (task === null) throw new SpawnError("task_not_found", `Task not found: ${input.taskId}`);
  const { project, linkedBbProjectId } = verifyOwnedProject(expectedRepo, task, projects);
  return {
    task,
    project,
    linkedBbProjectId,
    subtasks,
    attachments: review ? taskAttachments : collectAttachments(taskAttachments, comments),
    recentComments: comments.slice(-5),
  };
}

/** Move a `backlog` or `todo` task to `in_progress`, leaving `in_review` and other statuses alone. */
export async function advanceTaskToInProgress(
  deps: Pick<SpawnDeps, "tasks">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  signal?: AbortSignal,
): Promise<string | null> {
  signal?.throwIfAborted();
  if (task.status !== "backlog" && task.status !== "todo")
    return delegateTask(deps.tasks, task, "app", signal);
  try {
    await deps.tasks.updateTaskStatus({
      delegate: "app",
      taskId: task.id,
      status: "in_progress",
      authorName: `${captain.name} Captain`,
    });
    return null;
  } catch (error) {
    if (signal?.aborted) throw error;
    return `warning: ${task.key} stayed ${task.status}: ${errorMessage(error)}`;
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
    return `warning: push level not set: ${errorMessage(error)}`;
  }
}

/** Who a crew attach binds, as `issue_threads` records it. */
export type CrewBinding = {
  bbProjectId?: string;
  captainId: string;
  role: Role;
  rung: number | null;
};

/** Record one thread's binding to its task in Captain's `issue_threads`. */
export function bindCrewIssue(
  deps: Pick<SpawnDeps, "issues" | "now">,
  input: CrewBinding & {
    threadId: string;
    task: Pick<TasksTask, "id" | "key">;
    presetName: string | null;
    liveStatus?: string | null;
    attachedAt?: number;
  },
): number {
  const now = deps.now();
  const attachedAt = input.attachedAt ?? now;
  deps.issues.bind({
    threadId: input.threadId,
    bbProjectId: input.bbProjectId,
    taskId: input.task.id,
    taskKey: input.task.key,
    captainId: input.captainId,
    role: input.role,
    rung: input.rung,
    presetName: input.presetName,
    liveStatus: input.liveStatus ?? null,
    source: "dispatch",
    attachedAt,
    updatedAt: now,
  });
  return attachedAt;
}

/**
 * Attach one known thread to `task` in Tasks, then bind it in Captain's
 * `issue_threads`. When the attach call times out, read ONLY that exact
 * thread's crew rows to see whether Tasks already committed the attachment
 * before timing out; that read binds it.
 */
export async function attachKnownThread(
  deps: Pick<SpawnDeps, "tasks" | "issues" | "now">,
  task: Pick<TasksTask, "id" | "key">,
  threadId: string,
  presetName: string,
  binding: CrewBinding,
  signal?: AbortSignal,
): Promise<string[]> {
  const bind = () => bindCrewIssue(deps, { ...binding, threadId, task, presetName });
  try {
    await deps.tasks.attachThread({ taskId: task.id, threadId, presetName }, signal);
    bind();
    return [];
  } catch (error) {
    if (signal?.aborted) throw error;
    if (deps.tasks.recoverWrites || !(error instanceof TasksError) || !error.timedOut) throw error;
    const rows = await deps.issues
      .read([threadId], undefined, signal, binding.captainId)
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
  if (meta === null || meta.captainId !== captainId || (deps.store.native && !meta.issueId))
    return false;
  if (deps.store.pendingAdoption(threadId, captainId) !== null) return false;
  const existing = deps.store.crewRole(threadId);
  if (existing !== null) return existing.captainId === captainId && existing.attachedAt === null;
  return !deps.store.hasCrewRow(threadId);
}

function nativeExisting(
  store: SpawnDeps["store"],
  captainId: string,
  crew: readonly CrewThread[],
  taskId: string,
  role: Role,
) {
  const local = new Set(
    store
      .threadsOnIssue(taskId)
      .filter((b) => b.captainId === captainId && b.role === role && b.liveStatus !== "detached")
      .map((b) => b.threadId),
  );
  return crew.find(
    ({ thread, meta, crewRole, held }) =>
      local.has(thread.id) &&
      thread.archivedAt == null &&
      thread.deletedAt == null &&
      thread.status !== "error" &&
      !held &&
      meta?.captainId === captainId &&
      meta.issueId === taskId &&
      meta.role === role &&
      crewRole?.captainId === captainId &&
      crewRole.role === role,
  );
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
  const attached = deps.store.native
    ? nativeExisting(deps.store, captainId, crew, taskId, role)
    : crewOnTask(crew, taskKey, role)[0];
  if (attached !== undefined) return attached;
  return crew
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
    .sort((a, b) => b.thread.createdAt - a.thread.createdAt)[0];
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
    contractSent: servedCrewContract(deps.store, thread.id, captain.threadId, meta.role),
    rung: meta.rung,
    baseBranch: meta.baseBranch,
    attachedAt,
  });
  if (wrote) deps.store.markRulesSeen(thread.id, rulesInCrewMd);
  else deps.store.markCrewAttached(thread.id, attachedAt);
  return wrote;
}

export type ReconcileOptions = {
  knownTasks?: ReadonlyMap<string, TasksTask>;
  listProjects?: () => Promise<TasksProject[]>;
  signal?: AbortSignal;
};

export async function finishAttachedCrew(
  deps: Pick<SpawnDeps, "bb" | "tasks" | "store" | "now">,
  captain: Pick<Captain, "name" | "threadId">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  threadId: string,
  notes: string[],
  setPush: boolean,
  signal?: AbortSignal,
): Promise<string[]> {
  // Publish ownership before the first remote delegation. A concurrent release must stay released.
  recordDispatched(deps, captain, task);
  const statusNote = await advanceTaskToInProgress(deps, captain, task, signal);
  if (statusNote !== null) notes.push(statusNote);
  if (setPush) {
    const pushNote = await applyPushLevel(deps.bb, threadId, signal);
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
  const { meta, thread } = member;
  if (!isNeverAttachedCrew(deps, captain.threadId, thread.id, meta) || meta === null) return [];
  const { signal } = options;
  signal?.throwIfAborted();
  const nativeTask = deps.store.native
    ? await deps.tasks.forCaptain?.(captain.threadId).getTask(meta.taskId)
    : undefined;
  if (deps.store.native && !nativeTask)
    throw new SpawnError("task_not_found", "Missing native issue");
  const teamRepo = requireCaptainRepo(captain, meta.taskKey, nativeTask?.projectId);
  deps = { ...deps, tasks: tasksFor(deps.tasks, captain.threadId, teamRepo.bbProjectId) };

  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  const attachedRow = member.rows.find((row) => row.task.id === meta.taskId);
  const [task, projects] = await Promise.all([
    attachedRow !== undefined
      ? Promise.resolve(options.knownTasks?.get(meta.taskId) ?? attachedRow.task)
      : (nativeTask ??
        (options.knownTasks?.has(meta.taskId)
          ? Promise.resolve(options.knownTasks.get(meta.taskId) ?? null)
          : deps.tasks.getTask(meta.taskId))),
    options.listProjects?.() ?? deps.tasks.listProjects(),
  ]);
  signal?.throwIfAborted();
  if (task === null) throw new SpawnError("task_not_found", `Task not found: ${meta.taskId}`);
  verifyOwnedProject(teamRepo, task, projects);

  const binding = {
    bbProjectId: executionRepo(captain, thread.projectId).bbProjectId,
    captainId: captain.threadId,
    role: meta.role,
    rung: meta.rung,
  };
  if (attachedRow !== undefined) {
    const wroteRole = recordReconciledRole(deps, captain, thread, meta, rulesInCrewMd, signal);
    // Tasks already holds the attachment; Captain's binding names who it is for.
    bindCrewIssue(deps, {
      ...binding,
      threadId: thread.id,
      task: attachedRow.task,
      presetName: attachedRow.presetName,
      liveStatus: attachedRow.liveStatus,
      attachedAt: Date.parse(attachedRow.attachedAt) || deps.now(),
    });
    return finishAttachedCrew(deps, captain, task, thread.id, [], wroteRole, signal);
  }
  const presetName =
    meta.rung === null ? ROLE_SPECS[meta.role].label : rungPresetName(meta.role, meta.rung);
  const notes = await attachKnownThread(deps, task, thread.id, presetName, binding, signal);
  recordReconciledRole(deps, captain, thread, meta, rulesInCrewMd, signal);
  await finishAttachedCrew(deps, captain, task, thread.id, notes, true, signal);
  signal?.throwIfAborted();
  return notes;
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
    listProjects?: () => Promise<TasksProject[]>;
    signal?: AbortSignal;
    budgetMs?: number;
    concurrency?: number;
  } = {},
): Promise<void> {
  const todo = crew.filter((member) =>
    isNeverAttachedCrew(deps, captain.threadId, member.thread.id, member.meta),
  );
  if (todo.length === 0) return;
  const listProjects = options.listProjects ?? memoOnce(() => deps.tasks.listProjects());
  const budgetMs = options.budgetMs ?? RECONCILE_BUDGET_MS;
  const concurrency = Math.max(1, options.concurrency ?? RECONCILE_CONCURRENCY);
  try {
    await withDeadline(
      (scoped) =>
        mapLimit(
          todo,
          concurrency,
          async (member) => {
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
                `reconcile for ${member.thread.id} (${member.meta?.taskKey ?? "?"}) paused, next pass retries: ${errorMessage(error)}`,
              );
            }
          },
          scoped,
        ),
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
    bbProjectId?: string;
    taskId: string;
    baseline?: string;
    taskKey: string;
    /** Validated task from `dispatch`, avoiding a redundant `getTask` RPC. */
    task?: TasksTask;
    role: LadderRole;
    neutralAttachmentIds?: readonly string[];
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
    listProjects?: () => Promise<TasksProject[]>;
    /** Optional abort signal (from background fallback pass) checked before SDK and store writes. */
    signal?: AbortSignal;
  },
): Promise<{ threadId: string; notes: string[] }> {
  const { signal } = start;
  signal?.throwIfAborted();
  const teamRepo = requireCaptainRepo(captain, start.taskKey, start.task?.projectId);
  const { bbProjectId } = executionRepo(captain, start.bbProjectId ?? teamRepo.bbProjectId);
  deps = { ...deps, tasks: tasksFor(deps.tasks, captain.threadId, teamRepo.bbProjectId) };
  // Read before the spawn: the new session's CREW.md holds at least these rules.
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  deps.registry.setPending(captain.threadId, start.taskKey, start.role, start.known);
  try {
    const [contextResult, envResult] = await Promise.allSettled([
      readSpawnContext(deps, teamRepo, {
        role: start.role,
        neutralAttachmentIds: start.neutralAttachmentIds,
        taskId: start.taskId,
        task: start.task,
        listProjects: start.listProjects,
      }),
      presetSpawnEnvironment(
        deps.bb,
        start.defaults,
        bbProjectId,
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
    const round =
      start.role === "review"
        ? await dispatchRound(
            deps,
            captain,
            context.task,
            start.baseBranch ?? "",
            start.baseline ?? null,
            reviewFixtures(context.attachments, start.neutralAttachmentIds).map((a) => a.id),
            environment.type === "host" ? (environment.hostId ?? null) : null,
            start.restarts,
            bbProjectId,
          )
        : null;
    signal?.throwIfAborted();
    const thread = await withDeadline(
      () =>
        deps.bb.sdk.threads.spawn({
          projectId: bbProjectId,
          environment,
          parentThreadId: captain.threadId,
          parentNotifications: "stuck",
          senderThreadId: captain.threadId,
          providerId: start.spec.providerId,
          model: start.spec.model,
          reasoningLevel: start.spec.reasoningLevel,
          ...(start.spec.serviceTier === undefined ? {} : { serviceTier: start.spec.serviceTier }),
          permissionMode: start.defaults.permissionMode,
          title: crewThreadTitle(context.task),
          prompt: buildSeedPrompt({
            ...context,
            bbProjectId,
            role: start.role,
            neutralAttachmentIds: start.neutralAttachmentIds,
            baseBranch: start.baseBranch ?? start.defaults.baseBranch ?? undefined,
            presetInstructions: start.defaults.instructions,
            extraInstructions:
              deps.files.read("crew-recovery", { role: ROLE_SPECS[start.role].label }) +
              (round ? "\n\n" + roundSeed(deps, round) : ""),
          }),
          pluginMetadata: crewMetadataPayload({
            captainId: captain.threadId,
            taskId: context.task.id,
            taskKey: context.task.key,
            ...(deps.store.native ? { issueId: context.task.id, issueKey: context.task.key } : {}),
            role: start.role,
            rung: start.rung,
            baseBranch: start.baseBranch ?? null,
            ...(start.restarts === undefined ? {} : { restarts: start.restarts }),
          }),
        }),
      SPAWN_THREAD_DEADLINE_MS,
      signal,
    ).catch((error: unknown) => mapSpawnTargetError(deps.bb, error, environment, signal));

    signal?.throwIfAborted();
    if (round) attachReviewer(deps, round, thread.id);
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

    const notes = await attachKnownThread(
      deps,
      context.task,
      thread.id,
      rungPresetName(start.role, start.rung),
      { bbProjectId, captainId: captain.threadId, role: start.role, rung: start.rung },
      signal,
    );
    signal?.throwIfAborted();
    deps.store.markCrewAttached(thread.id, deps.now());
    await finishAttachedCrew(deps, captain, context.task, thread.id, notes, true, signal);
    return { threadId: thread.id, notes };
  } finally {
    deps.registry.clearPending(captain.threadId, start.taskKey);
  }
}

/** Adopted threads need the role contract explicitly. */
export const roleContract = (deps: Pick<CommandDeps, "files">, role: Role): string =>
  deps.files.read(ROLE_SPECS[role].contract);
