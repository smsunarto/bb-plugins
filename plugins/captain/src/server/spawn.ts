import { Data, Effect, Option } from "effect";
import { randomUUID } from "node:crypto";
import { dispatchRound, holdsSeveralRepos, roundSeed } from "./rounds.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../core/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewMetadataPayload,
  findCaptainRepo,
  taskPrefix,
  type CrewMetadata,
  type CrewThread,
  isPassing,
  isTasksError,
} from "./crew.ts";
import { errorMessage } from "../core/errors.ts";
import { call, orFail, readOnce, supervised, within, type Work } from "./effects.ts";
import { keyedLock, type KeyedLock } from "./locks.ts";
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
  | "run"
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
export class SpawnError extends Data.TaggedError("SpawnError")<{
  readonly code: SpawnErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {
  constructor(code: SpawnErrorCode, message: string, options: { cause?: unknown } = {}) {
    super({ code, message, ...options });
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

const sdkRead = <A>(
  what: string,
  read: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, SpawnError> =>
  call(read).pipe(
    within(SPAWN_SDK_DEADLINE_MS),
    Effect.mapError(
      (cause) =>
        new SpawnError("spawn_failed", `Could not ${what}: ${errorMessage(cause)}`, { cause }),
    ),
  );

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
  hostList: Effect.Effect<Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>> | null>;
  project(
    projectId: string,
  ): Effect.Effect<Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["get"]>> | null>;
};

/** What the rung checks already read, or a read of its own. */
const readCachedOrSdk = <A>(
  what: string,
  cached: Effect.Effect<A | null> | undefined,
  read: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, SpawnError> =>
  cached === undefined
    ? sdkRead(what, read)
    : Effect.flatMap(cached, (known) =>
        known === null
          ? Effect.fail(new SpawnError("spawn_failed", `Could not ${what}`))
          : Effect.succeed(known),
      );

const resolveProjectDefaultOnHost = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  bbProjectId: string,
  hostId: string,
) {
  const config = yield* sdkRead("read bb server config", () => bb.sdk.system.config());
  if (hostId === config.primaryHostId) return PROJECT_DEFAULT;
  const branchTarget: SpawnEnvironment = {
    type: "host",
    hostId,
    workspace: { type: "unmanaged", path: null },
  };
  const { defaultWorktreeBaseBranch } = yield* call((signal) =>
    bb.sdk.projects.branches({ projectId: bbProjectId, hostId, limit: "1", signal }),
  ).pipe(
    within(SPAWN_SDK_DEADLINE_MS),
    Effect.catch((error) => spawnTargetError(bb, error, branchTarget)),
  );
  return defaultWorktreeBaseBranch === null
    ? branchTarget
    : managedWorktree(hostId, defaultWorktreeBaseBranch);
});

const PROJECT_DEFAULT: SpawnEnvironment = { type: "project-default" };

export const presetSpawnEnvironment = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  defaults: Pick<RoleExecutionDefaults, "machineId" | "environmentKind" | "baseBranch">,
  bbProjectId: string,
  baseBranchOverride: string | undefined,
  cache?: SpawnReadCache,
) {
  const baseBranch = baseBranchOverride ?? defaults.baseBranch;
  if (defaults.machineId !== null) return managedWorktree(defaults.machineId, baseBranch);

  const project = yield* readCachedOrSdk(
    `read bb project ${bbProjectId}`,
    cache?.project(bbProjectId),
    (signal) => bb.sdk.projects.get({ projectId: bbProjectId, signal }),
  );
  const projectDefault =
    defaults.environmentKind === "project-default" && baseBranchOverride === undefined;
  if (projectDefault && project.kind === "personal") return PROJECT_DEFAULT;
  const hosts = yield* readCachedOrSdk("read machine list", cache?.hostList, (signal) =>
    bb.sdk.hosts.list({ signal }),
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
    return yield* Effect.fail(new SpawnError("spawn_target_invalid", reason));
  }
  return projectDefault
    ? yield* resolveProjectDefaultOnHost(bb, bbProjectId, source.hostId)
    : managedWorktree(source.hostId, baseBranch);
});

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

/** bb's refusal of a spawn or its target as a `SpawnError` that names the machine. */
const spawnTargetError = Effect.fnUntraced(function* (
  bb: Pick<BbPluginApi, "sdk">,
  error: Error,
  environment: SpawnEnvironment,
): Effect.fn.Return<never, SpawnError> {
  if (
    environment.type === "host" &&
    environment.hostId !== undefined &&
    environment.workspace.type !== "personal" &&
    isSpawnTargetError(error)
  ) {
    const { hostId, workspace } = environment;
    const machine = yield* call((signal) => bb.sdk.hosts.get({ hostId, signal })).pipe(
      within(SPAWN_SDK_DEADLINE_MS),
      Effect.match({ onSuccess: (host) => host.name, onFailure: () => hostId }),
    );
    const target =
      workspace.type === "managed-worktree"
        ? `create a worktree on ${machine} from ${workspace.baseBranch.kind === "named" ? workspace.baseBranch.name : "the default branch"}`
        : `open the project folder on ${machine}`;
    const detail = error.message.replace(/^HTTP \d+:\s*/u, "");
    return yield* new SpawnError("spawn_target_invalid", `Could not ${target}: ${detail}`, {
      cause: error,
    });
  }
  if (error instanceof SpawnError) return yield* error;
  return yield* new SpawnError("spawn_failed", errorMessage(error), { cause: error });
});

/** Per-task guard: runs on one task wait for each other; different tasks run in parallel. */
export function createTaskGuard() {
  const running = new Map<string, Promise<unknown>>();
  const lock = keyedLock(running);
  // A free lock can still have run work since dispatch read crew. Track completions
  // even on failure (a lost spawn reply can leave a thread). One counter avoids
  // retaining task IDs. Unrelated completions only cause an extra validation.
  let revision = 0;
  const guard: KeyedLock = (key, work) =>
    lock(key, (waited) =>
      Effect.ensuring(
        Effect.suspend(() => work(waited)),
        Effect.sync(() => void revision++),
      ),
    );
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

/** `checkOwnedProject`, failing with a `SpawnError`. */
function ownedProject(
  expectedRepo: Repo,
  task: Pick<TasksTask, "key" | "projectId">,
  projects: readonly TasksProject[],
): Effect.Effect<TasksProject, SpawnError> {
  const result = checkOwnedProject(expectedRepo, task, projects);
  return result.ok
    ? Effect.succeed(result.project)
    : Effect.fail(new SpawnError(result.code, result.reason));
}

const repoOr = (repo: Repo | undefined, missing: string): Effect.Effect<Repo, SpawnError> =>
  repo ? Effect.succeed(repo) : Effect.fail(new SpawnError("spawn_failed", missing));

const executionRepo = (captain: Captain, id: string) =>
  repoOr(
    captain.repos.find((repo) => repo.bbProjectId === id),
    `Unregistered checkout project ${id} (check bb captain repo list)`,
  );

const captainRepo = (captain: Captain, taskKey: string, projectId?: string) =>
  repoOr(findCaptainRepo(captain, taskKey, projectId), `${taskKey} is not in this Captain's repos`);

/** The Captain's repos in Linear, listed once for whoever asks. */
export type ProjectList = Work<TasksProject[]>;

const readSpawnContext = Effect.fnUntraced(function* (
  deps: Pick<SpawnDeps, "tasks">,
  expectedRepo: Repo,
  input: SeedOptions & {
    taskId: string;
    task?: TasksTask;
    listProjects?: ProjectList;
  },
) {
  const review = input.role === "review";
  const files = review ? undefined : yield* call(() => deps.tasks.allAttachments(input.taskId));
  const [task, projects, subtasks, taskAttachments, comments] = yield* Effect.all(
    [
      input.task ? Effect.succeed(input.task) : call(() => deps.tasks.getTask(input.taskId)),
      input.listProjects ?? call(() => deps.tasks.listProjects()),
      call(() => deps.tasks.listSubtasks(input.taskId)),
      files
        ? Effect.succeed(files.filter((a) => !a.commentId))
        : input.neutralAttachmentIds?.length
          ? call(() => deps.tasks.listAttachments(input.taskId))
          : Effect.succeed([]),
      files
        ? call(() => deps.tasks.listComments(input.taskId, undefined, files))
        : Effect.succeed([]),
    ],
    { concurrency: "unbounded" },
  );
  if (task === null)
    return yield* new SpawnError("task_not_found", `Task not found: ${input.taskId}`);
  const project = yield* ownedProject(expectedRepo, task, projects);
  return {
    task,
    project,
    subtasks,
    attachments: review ? taskAttachments : collectAttachments(taskAttachments, comments),
    recentComments: comments.slice(-5),
  };
});

const NOT_STARTED: readonly string[] = ["backlog", "todo"];

/**
 * Move a task to `in_progress` when Linear says now that it is `backlog` or
 * `todo`: `task` can be older than a change by the user, whose word stands.
 */
const advanceTaskToInProgress = Effect.fnUntraced(function* (
  deps: Pick<SpawnDeps, "tasks">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
): Effect.fn.Return<{ note: string | null; owed: TasksError | null }, Error> {
  if (!NOT_STARTED.includes(task.status))
    return {
      note: yield* call((signal) => delegateTask(deps.tasks, task, "app", signal)),
      owed: null,
    };
  return yield* call(() =>
    deps.tasks.updateTaskStatus({
      delegate: "app",
      taskId: task.id,
      status: "in_progress",
      from: NOT_STARTED,
      authorName: `${captain.name} Captain`,
    }),
  ).pipe(
    Effect.match({
      onSuccess: () => ({ note: null, owed: null }),
      onFailure: (error) =>
        isTasksError(error) && isPassing(error)
          ? { note: null, owed: error }
          : {
              note: `warning: ${task.key} stayed ${task.status}: ${errorMessage(error)}`,
              owed: null,
            },
    }),
  );
});

/** Set a crew thread's push level with a deadline, answering with a warning line when it is not set. */
export const applyPushLevel = (
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
): Effect.Effect<string | null> =>
  call((signal) => setPushLevel(bb, threadId, signal)).pipe(
    within(SPAWN_SDK_DEADLINE_MS),
    Effect.match({
      onSuccess: (warning) => (warning === null ? null : `warning: ${warning}`),
      onFailure: (error) => `warning: push level not set: ${errorMessage(error)}`,
    }),
  );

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
export const finishCrew = Effect.fnUntraced(function* (
  deps: Pick<SpawnDeps, "tasks" | "store" | "now">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  threadId: string,
): Effect.fn.Return<LinkResult, Error> {
  const { note, owed } = yield* advanceTaskToInProgress(deps, captain, task);
  if (owed) return { notes: [], unfinished: { steps: ["status"], error: owed } };

  deps.store.markCrewAttached(threadId, deps.now());
  return { notes: note === null ? [] : [note], unfinished: null };
});

/** Link a recorded thread to its task in Linear and move the task to `in_progress`. */
const linkCrew = Effect.fnUntraced(function* (
  deps: Pick<SpawnDeps, "tasks" | "store" | "now">,
  captain: Pick<Captain, "name">,
  task: Pick<TasksTask, "id" | "key" | "status">,
  threadId: string,
) {
  const { role, rung } = deps.store.crewRole(threadId)!;
  const presetName = rung === null ? ROLE_SPECS[role].label : rungPresetName(role, rung);
  return yield* call((signal) =>
    deps.tasks.attachThread({ taskId: task.id, threadId, presetName }, signal),
  ).pipe(
    Effect.andThen(finishCrew(deps, captain, task, threadId)),
    Effect.catchIf(isTasksError, (error) => Effect.succeed(notLinked(error))),
  );
});

export type ReconcileOptions = {
  knownTasks?: ReadonlyMap<string, TasksTask>;
  listProjects?: ProjectList;
};

/**
 * Finish what is left of one crew thread's start: link it, move its task to
 * `in_progress` (keeping `in_review`) and set its push level. Its task is the
 * one Captain recorded. A thread with no record, from before `crew_starts`, is
 * recorded from its metadata once Linear confirms the task is in this Captain's repos.
 */
export const reconcileCrewMember = Effect.fnUntraced(function* (
  deps: SpawnDeps,
  captain: Captain,
  { meta, thread }: Pick<CrewThread, "meta" | "thread">,
  options: ReconcileOptions = {},
) {
  const { threadId: captainId } = captain;
  if (!isNeverAttachedCrew(deps, captainId, thread, meta) || meta === null) return LINKED;
  const bindings = crewBindings(deps.store, captainId, thread.id);
  const recorded = bindings.find((bound) => bound.taskId === meta.taskId) ?? bindings[0];
  const { taskId, taskKey } = recorded ?? meta;
  const link = Effect.gen(function* () {
    const issue = yield* call(() => deps.tasks.forCaptain(captainId).getTask(taskId));
    if (!issue) return yield* new SpawnError("task_not_found", `Task not found: ${taskId}`);
    const teamRepo = yield* captainRepo(captain, taskKey, issue.projectId);
    const tasks = tasksFor(deps.tasks, captainId, teamRepo.bbProjectId);
    const task = options.knownTasks?.get(taskId) ?? issue;
    const projects = yield* options.listProjects ?? call(() => tasks.listProjects());
    yield* ownedProject(teamRepo, task, projects);
    yield* executionRepo(captain, thread.projectId);
    if (!recorded) deps.store.transaction(() => recordCrew(deps, thread, meta));
    return yield* linkCrew({ ...deps, tasks }, captain, task, thread.id);
  });
  const result = yield* link.pipe(
    Effect.catchIf(isTasksError, (error) => Effect.succeed(notLinked(error))),
  );
  // Once, when it is finished: on each try it would undo the user's choice.
  const push = result.unfinished === null ? yield* applyPushLevel(deps.bb, thread.id) : null;
  return { ...result, notes: [...result.notes, ...(push === null ? [] : [push])] };
});

/**
 * The background check's part: finish every start of this Captain that is not
 * finished, within a bounded time and concurrency. Left for a later pass: a
 * task another command works on, and crew the user stopped. Errors are logged per thread.
 */
export const reconcileCrew = Effect.fnUntraced(function* (
  deps: SpawnDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  options: {
    listProjects?: ProjectList;
    budgetMs?: number;
    concurrency?: number;
  } = {},
) {
  const todo = crew.filter(
    ({ thread, meta }) =>
      meta !== null &&
      isNeverAttachedCrew(deps, captain.threadId, thread, meta) &&
      thread.stopped === false &&
      !deps.taskGuard.busy(meta.taskId),
  );
  if (todo.length === 0) return;
  const listProjects = options.listProjects ?? readOnce(call(() => deps.tasks.listProjects()));
  const reconcile = (member: CrewThread) => {
    const { taskId, taskKey } = member.meta!;
    const paused = (error: Error) =>
      deps.bb.log.warn(
        `reconcile for ${member.thread.id} (${taskKey}) paused, next pass retries: ${errorMessage(error)}`,
      );
    return deps
      .taskGuard(taskId, () => reconcileCrewMember(deps, captain, member, { listProjects }))
      .pipe(
        Effect.map(({ notes, unfinished }) => {
          for (const note of notes) deps.bb.log.info(note);
          if (unfinished) paused(unfinished.error);
        }),
        supervised(paused),
      );
  };
  const finished = yield* Effect.forEach(todo, reconcile, {
    concurrency: Math.max(1, options.concurrency ?? RECONCILE_CONCURRENCY),
  }).pipe(Effect.timeoutOption(options.budgetMs ?? RECONCILE_BUDGET_MS));
  if (Option.isNone(finished))
    deps.bb.log.warn(
      `reconcile for ${captain.threadId} reached its time budget; next pass continues`,
    );
});

/**
 * Start one crew thread through bb, record it, link it to its task and set its
 * push level. Fails only when no thread is known to run: `StartPendingError`
 * while bb may still create one, anything else when it will not. What Linear
 * did not confirm for a thread that runs comes back as `unfinished`.
 */
export const spawnCrew = Effect.fnUntraced(function* (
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
    listProjects?: ProjectList;
  },
): Effect.fn.Return<{ threadId: string } & LinkResult, Error> {
  const teamRepo = yield* captainRepo(captain, start.taskKey, start.task?.projectId);
  const { bbProjectId } = yield* executionRepo(captain, start.bbProjectId ?? teamRepo.bbProjectId);
  deps = { ...deps, tasks: tasksFor(deps.tasks, captain.threadId, teamRepo.bbProjectId) };
  const open = start.again ? null : openStart(deps, captain.threadId, start.taskId, start.role);
  if (open) return yield* open;
  // Read before the spawn: the new session's CREW.md holds at least these rules.
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  // The task's branch may be in another repo than the worktree, so Review fetches it itself.
  const { defaults, baseBranch } =
    start.role === "review" && holdsSeveralRepos(deps, captain, bbProjectId)
      ? { defaults: { ...start.defaults, environmentKind: "new-worktree" as const } }
      : start;
  deps.registry.setPending(captain.threadId, start.taskKey, start.role, start.known);
  const launch = Effect.gen(function* () {
    // Both to their end: what is wrong with the task is told before what is wrong with the machine.
    const [read, target] = yield* Effect.all(
      [
        readSpawnContext(deps, teamRepo, {
          role: start.role,
          neutralAttachmentIds: start.neutralAttachmentIds,
          taskId: start.taskId,
          task: start.task,
          listProjects: start.listProjects,
        }).pipe(Effect.result),
        presetSpawnEnvironment(deps.bb, defaults, bbProjectId, baseBranch, start.cache).pipe(
          Effect.result,
        ),
      ],
      { concurrency: "unbounded" },
    );
    const context = yield* Effect.fromResult(read);
    const environment = yield* Effect.fromResult(target);
    const round =
      start.role === "review"
        ? yield* call(() =>
            dispatchRound(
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
            ),
          )
        : null;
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
    const thread = yield* startThread(
      deps,
      row,
      call(() =>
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
      ),
    ).pipe(
      Effect.catch((error): Effect.Effect<never, Error> =>
        error instanceof StartPendingError
          ? Effect.fail(error)
          : spawnTargetError(deps.bb, error, environment),
      ),
    );
    const [link, push] = yield* Effect.all(
      [
        // The thread runs, so not even an unforeseen fault may read as a failed start.
        linkCrew(deps, captain, context.task, thread.id).pipe(
          orFail,
          Effect.catch((error) => Effect.succeed(notLinked(error))),
        ),
        applyPushLevel(deps.bb, thread.id),
      ],
      { concurrency: "unbounded" },
    );
    return {
      threadId: thread.id,
      notes: [...link.notes, ...(push === null ? [] : [push])],
      unfinished: link.unfinished,
    };
  });
  return yield* launch.pipe(
    Effect.ensuring(Effect.sync(() => deps.registry.clearPending(captain.threadId, start.taskKey))),
  );
});

/** Adopted threads need the role contract explicitly. */
export const roleContract = (deps: Pick<CommandDeps, "files">, role: Role): string =>
  deps.files.read(ROLE_SPECS[role].contract);
