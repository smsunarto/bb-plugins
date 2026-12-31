import { randomUUID } from "node:crypto";
import { dispatchRound, holdsSeveralRepos, roundSeed } from "./rounds.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../core/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewMetadataPayload,
  findCaptainRepo,
  memoOnce,
  taskPrefix,
  type CrewMetadata,
  type CrewThread,
  isPassing,
} from "./crew.ts";
import { errorMessage } from "../core/errors.ts";
import { createKeyedLock, mapLimit, withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import { setPushLevel } from "./push.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role, type RoleExecutionDefaults } from "../core/roles.ts";
import { findConnectedSource } from "./rung-checks.ts";
import { NOTICE, type Repo } from "./store.ts";
import { openStart, crewBindings, recordCrew, StartPendingError, startThread } from "./starts.ts";
import { delegateTask, tasksFor, TasksError } from "./tasks-client.ts";
import type { TasksAttachment, TasksComment, TasksProject, TasksTask } from "./tasks-client.ts";
import { truncateToWidth } from "../core/width.ts";

/**
 * Starting and reconciling crew threads directly through `bb.sdk.threads.spawn`,
 * shared by `dispatch`, `check`, and the rate-limit fallback. Every crew thread
 * carries its own binding (`taskId`, `taskKey`, `role`, `rung`, `baseBranch`) in
 * Captain's `pluginMetadata.crew` from the moment bb creates it.
 *
 * A start has three steps, and each one that is cut off is finished later by a
 * rerun of dispatch or by the background check:
 * 1. bb creates the thread. `crew_starts` holds the request until `settle`
 *    (`starts.ts`) sees the thread or knows that it will not come.
 * 2. `recordCrew` writes all Captain knows about it, before any call to Linear.
 * 3. `linkCrew` tells Linear: the link, then the status. `attachedAt` stays null
 *    until both are confirmed.
 */

export type TaskGuard = ReturnType<typeof createTaskGuard>;

type SpawnDeps = Pick<
  CommandDeps,
  | "bb"
  | "store"
  | "registry"
  | "tasks"
  | "issues"
  | "files"
  | "now"
  | "ship"
  | "drive"
  | "taskGuard"
  | "wakeCheck"
  | "spawnDeadlineMs"
>;

export type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

export type SpawnErrorCode = "spawn_target_invalid" | "spawn_failed" | "task_not_found";

/** A crew spawn could not start: wrong team, bad host/worktree target, or bb refusal. */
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
  project: Pick<TasksProject, "native">;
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
      `- Linear team: ${taskPrefix(input.task.key)}\n- bb project: ${input.bbProjectId ?? input.project.native.repo.bbProjectId}`,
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
  const running = new Map<string, Promise<unknown>>();
  const lock = createKeyedLock(running);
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
  return Object.assign(guard, {
    revision: () => revision,
    /** Whether work on this key runs, for a caller that would sooner come back later. */
    busy: (key: string) => running.has(key),
  });
}

export type OwnedProjectResult =
  | { ok: true; project: TasksProject }
  | { ok: false; code: SpawnErrorCode; reason: string };

/** Check that a task's Linear team is the one bound to `expectedRepo`. */
export function checkOwnedProject(
  expectedRepo: Repo,
  task: Pick<TasksTask, "projectId">,
  projects: readonly TasksProject[],
): OwnedProjectResult {
  const project = projects.find((p) => p.id === task.projectId);
  const bound = project?.native.repo;
  if (
    !expectedRepo.linearTeamId ||
    !project ||
    bound?.linearTeamId !== expectedRepo.linearTeamId ||
    bound.linearOrganizationId !== expectedRepo.linearOrganizationId ||
    bound.bbProjectId !== expectedRepo.bbProjectId
  )
    return {
      ok: false,
      code: "spawn_failed",
      reason: "Unbound or wrong team. Check bb captain repo list and bb tasks show <key> --json",
    };
  return { ok: true, project };
}

/** `checkOwnedProject`, thrown as a `SpawnError`. */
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
  const files = review ? undefined : await deps.tasks.allAttachments(input.taskId);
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
  const { project } = verifyOwnedProject(expectedRepo, task, projects);
  return {
    task,
    project,
    subtasks,
    attachments: review ? taskAttachments : collectAttachments(taskAttachments, comments),
    recentComments: comments.slice(-5),
  };
}

const NOT_STARTED: readonly string[] = ["backlog", "todo"];

/**
 * Move a task to `in_progress` when Linear says now that it is `backlog` or
 * `todo`: `task` can be older than a change by the user, whose word stands.
 */
async function advanceTaskToInProgress(
  deps: Pick<SpawnDeps, "tasks">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  signal?: AbortSignal,
): Promise<{ note: string | null; owed: TasksError | null }> {
  signal?.throwIfAborted();
  if (!NOT_STARTED.includes(task.status))
    return { note: await delegateTask(deps.tasks, task, "app", signal), owed: null };
  try {
    await deps.tasks.updateTaskStatus({
      delegate: "app",
      taskId: task.id,
      status: "in_progress",
      from: NOT_STARTED,
      authorName: `${captain.name} Captain`,
    });
    return { note: null, owed: null };
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof TasksError && isPassing(error)) return { note: null, owed: error };
    return {
      note: `warning: ${task.key} stayed ${task.status}: ${errorMessage(error)}`,
      owed: null,
    };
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

/**
 * True when a child carries this Captain's crew metadata and its link or its
 * task's status is not confirmed yet (and it is not mid-adoption). Once `attachedAt` is recorded,
 * Tasks detaches and manual status changes are respected. A thread that names its
 * start is recorded by `settle` alone: until then bb may still delete it. Nor is
 * a fork crew, which copies the metadata of its source.
 */
export function isNeverAttachedCrew(
  deps: Pick<SpawnDeps, "store">,
  captainId: string,
  { id: threadId, originKind }: Pick<CrewThread["thread"], "id" | "originKind">,
  meta: CrewMetadata | null,
): boolean {
  if (meta === null || meta.captainId !== captainId || !meta.issueId) return false;
  if (originKind !== null) return false;
  if (deps.store.pendingAdoption(threadId, captainId) !== null) return false;
  const existing = deps.store.crewRole(threadId);
  if (existing !== null) return existing.captainId === captainId && existing.attachedAt === null;
  return meta.start === undefined && !deps.store.hasCrewRow(threadId);
}

function attachedCrew(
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
  role: Role,
): CrewThread | undefined {
  const attached = attachedCrew(deps.store, captainId, crew, taskId, role);
  if (attached !== undefined) return attached;
  return crew
    .filter((member) => {
      if (!isNeverAttachedCrew(deps, captainId, member.thread, member.meta)) return false;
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

/** What Linear has not confirmed for a thread that runs, and why. */
export type Unfinished = { steps: ("link" | "status")[]; error: Error };
export type LinkResult = { notes: string[]; unfinished: Unfinished | null };

const LINKED: LinkResult = { notes: [], unfinished: null };
const notLinked = (error: Error): LinkResult => ({
  notes: [],
  unfinished: { steps: ["link", "status"], error },
});

/** Move the task on, and only then count the thread as attached: until then it is finished again. */
export async function finishCrew(
  deps: Pick<SpawnDeps, "tasks" | "store" | "now">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  threadId: string,
  signal?: AbortSignal,
): Promise<LinkResult> {
  const { note, owed } = await advanceTaskToInProgress(deps, captain, task, signal);
  if (owed) return { notes: [], unfinished: { steps: ["status"], error: owed } };
  signal?.throwIfAborted();
  deps.store.markCrewAttached(threadId, deps.now());
  return { notes: note === null ? [] : [note], unfinished: null };
}

/** Link a recorded thread to its task in Linear and move the task to `in_progress`. */
async function linkCrew(
  deps: Pick<SpawnDeps, "tasks" | "store" | "now">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  threadId: string,
  signal?: AbortSignal,
): Promise<LinkResult> {
  const { role, rung } = deps.store.crewRole(threadId)!;
  try {
    await deps.tasks.attachThread(
      {
        taskId: task.id,
        threadId,
        presetName: rung === null ? ROLE_SPECS[role].label : rungPresetName(role, rung),
      },
      signal,
    );
  } catch (error) {
    if (signal?.aborted || !(error instanceof TasksError)) throw error;
    return notLinked(error);
  }
  return finishCrew(deps, captain, task, threadId, signal);
}

export type ReconcileOptions = {
  knownTasks?: ReadonlyMap<string, TasksTask>;
  listProjects?: () => Promise<TasksProject[]>;
  signal?: AbortSignal;
};

/**
 * Finish what is left of one crew thread's start: link it, move its task to
 * `in_progress` (keeping `in_review`) and set its push level. Its task is the
 * one Captain recorded. A thread with no record, from before `crew_starts`, is
 * recorded from its metadata once Linear confirms the task is in this Captain's repos.
 */
export async function reconcileCrewMember(
  deps: SpawnDeps,
  captain: Captain,
  { meta, thread }: Pick<CrewThread, "meta" | "thread">,
  options: ReconcileOptions = {},
): Promise<LinkResult> {
  const { threadId: captainId } = captain;
  if (!isNeverAttachedCrew(deps, captainId, thread, meta) || meta === null) return LINKED;
  const { signal } = options;
  signal?.throwIfAborted();
  const bindings = crewBindings(deps.store, captainId, thread.id);
  const recorded = bindings.find((bound) => bound.taskId === meta.taskId) ?? bindings[0];
  const { taskId, taskKey } = recorded ?? meta;
  const link = async (): Promise<LinkResult> => {
    const issue = await deps.tasks.forCaptain(captainId).getTask(taskId);
    if (!issue) throw new SpawnError("task_not_found", `Task not found: ${taskId}`);
    const teamRepo = requireCaptainRepo(captain, taskKey, issue.projectId);
    const tasks = tasksFor(deps.tasks, captainId, teamRepo.bbProjectId);
    const task = options.knownTasks?.get(taskId) ?? issue;
    const projects = await (options.listProjects?.() ?? tasks.listProjects());
    signal?.throwIfAborted();
    verifyOwnedProject(teamRepo, task, projects);
    executionRepo(captain, thread.projectId);
    if (!recorded) deps.store.transaction(() => recordCrew(deps, thread, meta));
    return linkCrew({ ...deps, tasks }, captain, task, thread.id, signal);
  };
  const result = await link().catch((error: unknown) => {
    if (signal?.aborted || !(error instanceof TasksError)) throw error;
    return notLinked(error);
  });
  // Once, when it is finished: on each try it would undo the user's choice.
  const push = result.unfinished === null ? await applyPushLevel(deps.bb, thread.id, signal) : null;
  signal?.throwIfAborted();
  return { ...result, notes: [...result.notes, ...(push === null ? [] : [push])] };
}

/**
 * The background check's part: finish every start of this Captain that is not
 * finished, within a bounded time and concurrency. Left for a later pass: a
 * task another command works on, and crew the user stopped. Errors are logged per thread; an outer abort rethrows immediately.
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
  const todo = crew.filter(
    ({ thread, meta }) =>
      meta !== null &&
      isNeverAttachedCrew(deps, captain.threadId, thread, meta) &&
      thread.stopped === false &&
      !deps.taskGuard.busy(meta.taskId),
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
            const { taskId, taskKey } = member.meta!;
            const paused = (error: unknown) =>
              deps.bb.log.warn(
                `reconcile for ${member.thread.id} (${taskKey}) paused, next pass retries: ${errorMessage(error)}`,
              );
            try {
              const { notes, unfinished } = await deps.taskGuard(taskId, () =>
                reconcileCrewMember(deps, captain, member, { listProjects, signal: scoped }),
              );
              for (const note of notes) deps.bb.log.info(note);
              if (unfinished) paused(unfinished.error);
            } catch (error) {
              if (options.signal?.aborted) throw error;
              if (!scoped.aborted) paused(error);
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
 * Start one crew thread through bb, record it, link it to its task and set its
 * push level. Throws only when no thread is known to run: `StartPendingError`
 * while bb may still create one, anything else when it will not. What Linear
 * did not confirm for a thread that runs comes back as `unfinished`.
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
    /** Start even while bb may still create an earlier thread for this task and role. */
    again?: boolean;
    /** The user's answer that lets a final round move to another repo. */
    afterAsk?: string;
    /** Failed thread id this spawn restarts, when launched by rate-limit fallback. */
    restarts?: string;
    /** Optional memoized host/project reader shared with rung checks. */
    cache?: SpawnReadCache;
    /** Optional memoized Tasks project list shared across units in one dispatch or pass. */
    listProjects?: () => Promise<TasksProject[]>;
    /** Optional abort signal (from background fallback pass) checked before SDK and store writes. */
    signal?: AbortSignal;
  },
): Promise<LinkResult & { threadId: string }> {
  const { signal } = start;
  signal?.throwIfAborted();
  const teamRepo = requireCaptainRepo(captain, start.taskKey, start.task?.projectId);
  const { bbProjectId } = executionRepo(captain, start.bbProjectId ?? teamRepo.bbProjectId);
  deps = { ...deps, tasks: tasksFor(deps.tasks, captain.threadId, teamRepo.bbProjectId) };
  const open = start.again ? null : openStart(deps, captain.threadId, start.taskId, start.role);
  if (open) throw open;
  // Read before the spawn: the new session's CREW.md holds at least these rules.
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  // The task's branch may be in another repo than the worktree, so Review fetches it itself.
  const { defaults, baseBranch } =
    start.role === "review" && holdsSeveralRepos(deps, captain, bbProjectId)
      ? { defaults: { ...start.defaults, environmentKind: "new-worktree" as const } }
      : start;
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
      presetSpawnEnvironment(deps.bb, defaults, bbProjectId, baseBranch, start.cache, signal),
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
            { again: start.again, afterAsk: start.afterAsk },
          )
        : null;
    signal?.throwIfAborted();
    const crew = {
      captainId: captain.threadId,
      taskId: context.task.id,
      taskKey: context.task.key,
      role: start.role,
      rung: start.rung,
      baseBranch: start.baseBranch ?? null,
    };
    const { restarts } = start;
    const id = randomUUID();
    const row = { ...crew, id, ruleId: rulesInCrewMd, round, restarts: restarts ?? null };
    const thread = await startThread(deps, row, signal, () =>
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
          baseBranch: baseBranch ?? defaults.baseBranch ?? undefined,
          presetInstructions: start.defaults.instructions,
          extraInstructions:
            deps.files.read("crew-recovery", { role: ROLE_SPECS[start.role].label }) +
            (round ? "\n\n" + roundSeed(deps, round) : ""),
        }),
        pluginMetadata: crewMetadataPayload({
          ...crew,
          issueId: crew.taskId,
          issueKey: crew.taskKey,
          restarts,
          start: id,
        }),
      }),
    ).catch((error: unknown) => {
      if (error instanceof StartPendingError) throw error;
      return mapSpawnTargetError(deps.bb, error, environment, signal);
    });
    const [link, push] = await Promise.all([
      linkCrew(deps, captain, context.task, thread.id, signal).catch((error: unknown) => {
        // The thread runs, so not even an unforeseen fault may read as a failed start.
        if (signal?.aborted || !(error instanceof Error)) throw error;
        return notLinked(error);
      }),
      applyPushLevel(deps.bb, thread.id, signal),
    ]);
    return {
      threadId: thread.id,
      notes: [...link.notes, ...(push === null ? [] : [push])],
      unfinished: link.unfinished,
    };
  } finally {
    deps.registry.clearPending(captain.threadId, start.taskKey);
  }
}

/** Adopted threads need the role contract explicitly. */
export const roleContract = (deps: Pick<CommandDeps, "files">, role: Role): string =>
  deps.files.read(ROLE_SPECS[role].contract);
