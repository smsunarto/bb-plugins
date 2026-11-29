import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { LadderRole, Rung } from "../contract/ladder.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { crewOnTask, readCrew, taskPrefix } from "./crew.ts";
import { rungPresetName } from "./ladder.ts";
import { setPushLevel } from "./push.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role, type RoleExecutionDefaults } from "./roles.ts";
import { TasksError } from "./tasks-client.ts";
import type { TrackerAttachment, TrackerComment, TrackerProject, TrackerTask } from "./tracker.ts";

/**
 * Starting one crew thread directly through `bb.sdk.threads.spawn`, shared by
 * `dispatch` and the rate-limit fallback: build the seed prompt from the task,
 * pick the host and worktree from the role defaults, spawn the thread, attach
 * it to its Tasks task, move backlog/todo tasks to `in_progress`, and record
 * the role row. Both callers hold the task's guard, so two starts of one task
 * never race.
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

const WIDE_SCRIPT_PATTERN =
  /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Bopomofo}\p{Script=Yi}⺀-〾㈀-㏿︰-﹯！-｠￠-￦]/u;
const EMOJI_PATTERN = /^(?:\p{Emoji_Presentation}|\p{Emoji}\uFE0F|[#*0-9]\uFE0F?\u20E3)/u;
const graphemeSegmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

function graphemeWidth(grapheme: string): number {
  if (grapheme.length === 0) return 0;
  if (EMOJI_PATTERN.test(grapheme)) return 2;
  return WIDE_SCRIPT_PATTERN.test(grapheme) ? 2 : 1;
}

export function displayWidth(text: string): number {
  let width = 0;
  for (const segment of graphemeSegmenter.segment(text)) {
    width += graphemeWidth(segment.segment);
  }
  return width;
}

export function truncateToWidth(text: string, maxWidth: number): string {
  let width = 0;
  let end = 0;
  for (const segment of graphemeSegmenter.segment(text)) {
    const next = width + graphemeWidth(segment.segment);
    if (next > maxWidth) break;
    width = next;
    end = segment.index + segment.segment.length;
  }
  return text.slice(0, end);
}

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
  reportContract?: string;
  parentNotifications?: "auto" | "stuck" | "off";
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

/** A dispatch's own contract, else none under `stuck` (its parent sets one), else the built-in. */
function reportContractBody(input: SeedPromptInput): string | null {
  const override = input.reportContract?.trim();
  if (override) return override;
  if (input.parentNotifications === "stuck") return null;
  return `You are working on task ${input.task.key}. Use the bb tasks CLI: comment substantive updates (bb tasks comment ${input.task.key} --body ...), attach result artifacts, set status when done (bb tasks update ${input.task.key} --status in_review) or explain blockage in a comment. Your thread is already attached to the task.`;
}

/** Build the first prompt of a crew thread, matching scott-tasks' seed format. */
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
  const reportContract = reportContractBody(input);
  if (reportContract !== null) {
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

export async function presetSpawnEnvironment(
  bb: Pick<BbPluginApi, "sdk">,
  defaults: Pick<RoleExecutionDefaults, "machineId" | "environmentKind" | "baseBranch">,
  bbProjectId: string,
  baseBranchOverride: string | undefined,
  cache?: SpawnReadCache,
): Promise<SpawnEnvironment> {
  const baseBranch = baseBranchOverride ?? defaults.baseBranch;
  if (defaults.machineId !== null) return managedWorktree(defaults.machineId, baseBranch);

  const project =
    (await cache?.project(bbProjectId)) ?? (await bb.sdk.projects.get({ projectId: bbProjectId }));
  const projectDefault =
    defaults.environmentKind === "project-default" && baseBranchOverride === undefined;
  if (projectDefault && project.kind === "personal") return { type: "project-default" };
  const hosts = (await cache?.hostList()) ?? (await bb.sdk.hosts.list());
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
  if (source.hostId === (await bb.sdk.system.config()).primaryHostId) {
    return { type: "project-default" };
  }
  const { defaultWorktreeBaseBranch } = await bb.sdk.projects.branches({
    projectId: bbProjectId,
    hostId: source.hostId,
    limit: "1",
  });
  return defaultWorktreeBaseBranch === null
    ? { type: "host", hostId: source.hostId, workspace: { type: "unmanaged", path: null } }
    : managedWorktree(source.hostId, defaultWorktreeBaseBranch);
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
): Promise<never> {
  if (
    environment.type === "host" &&
    environment.hostId !== undefined &&
    environment.workspace.type !== "personal" &&
    isSpawnTargetError(error)
  ) {
    const { hostId, workspace } = environment;
    const machine = await bb.sdk.hosts
      .get({ hostId })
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
  taskId: string,
): Promise<{
  task: TrackerTask;
  project: TrackerProject;
  linkedBbProjectId: string;
  subtasks: TrackerTask[];
  attachments: TrackerAttachment[];
  recentComments: TrackerComment[];
}> {
  const [task, projects, subtasks, taskAttachments, comments] = await Promise.all([
    deps.tracker.getTask(taskId),
    deps.tracker.listProjects(),
    deps.tracker.listSubtasks(taskId),
    deps.tracker.listAttachments(taskId),
    deps.tracker.listComments(taskId),
  ]);
  if (task === null) {
    throw new SpawnError("spawn_failed", `Task not found: ${taskId}`);
  }
  const project =
    (task.projectId === undefined
      ? undefined
      : projects.find((entry) => entry.id === task.projectId)) ??
    projects.find((entry) => entry.prefix === taskPrefix(task.key));
  if (project === undefined) {
    throw new SpawnError("spawn_failed", `Project not found for ${task.key}`);
  }
  if (project.linkedBbProjectId === null) {
    throw new SpawnError(
      "project_not_linked",
      `Task project "${project.name}" is not linked to a bb project`,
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

async function attachAndAdvanceTask(
  deps: SpawnDeps,
  captain: Captain,
  task: TrackerTask,
  spawnedThreadId: string,
  start: { taskKey: string; role: LadderRole; rung: number; known: ReadonlySet<string> },
): Promise<{ threadId: string; notes: string[] }> {
  let threadId = spawnedThreadId;
  const notes: string[] = [];
  try {
    await deps.tasks.attachThread({
      taskId: task.id,
      threadId,
      presetName: rungPresetName(start.role, start.rung),
    });
  } catch (error) {
    if (!(error instanceof TasksError) || !error.timedOut) throw error;
    const late = await findLateThread(deps, captain, start);
    if (late === null) {
      throw new TasksError(`${error.message}, and no new thread is on ${start.taskKey} yet`, {
        cause: error,
        timedOut: true,
      });
    }
    threadId = late;
    notes.push(`${start.taskKey}: Tasks did not answer in time; found its new thread ${late}`);
  }

  if (task.status === "backlog" || task.status === "todo") {
    try {
      await deps.tracker.updateTaskStatus({
        taskId: task.id,
        status: "in_progress",
        authorName: `${captain.name} Captain`,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      notes.push(`warning: ${start.taskKey} stayed ${task.status}: ${detail}`);
    }
  }
  return { threadId, notes };
}

/**
 * Spawn one crew thread directly through bb, attach it to its task in Tasks,
 * move backlog/todo tasks to `in_progress`, and record its role row, rung and
 * push level. When Tasks misses its deadline on the attach, a new child of the
 * Captain on the task that is not in `known` is the thread that was attached.
 */
export async function spawnCrew(
  deps: SpawnDeps,
  captain: Captain,
  start: {
    taskId: string;
    taskKey: string;
    role: LadderRole;
    rung: number;
    spec: Rung;
    defaults: RoleExecutionDefaults;
    baseBranch: string | undefined;
    /** Crew thread ids before the spawn. */
    known: ReadonlySet<string>;
    /** Optional memoized host/project reader shared with rung checks. */
    cache?: SpawnReadCache;
  },
): Promise<{ threadId: string; notes: string[] }> {
  // Read before the spawn: the new session's CREW.md holds at least these rules.
  const rulesInCrewMd = deps.store.latestRuleId(captain.threadId);
  deps.registry.setPending(captain.threadId, start.taskKey, start.role, start.known);
  try {
    const context = await readSpawnContext(deps, start.taskId);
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
      parentNotifications: "stuck",
    });
    const environment = await presetSpawnEnvironment(
      deps.bb,
      start.defaults,
      context.linkedBbProjectId,
      start.baseBranch,
      start.cache,
    );
    const thread = await deps.bb.sdk.threads
      .spawn({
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
      })
      .catch((error: unknown) => mapSpawnTargetError(deps.bb, error, environment));

    const attached = await attachAndAdvanceTask(deps, captain, context.task, thread.id, start);
    attached.notes.push(
      ...(await recordCrew(deps, captain, attached.threadId, start, rulesInCrewMd)),
    );
    return attached;
  } finally {
    deps.registry.clearPending(captain.threadId, start.taskKey);
  }
}

/** After a deadline: a child of the Captain, new since `known`, attached to this task. */
async function findLateThread(
  deps: SpawnDeps,
  captain: Captain,
  start: { taskKey: string; role: Role; known: ReadonlySet<string> },
): Promise<string | null> {
  try {
    const crew = await readCrew(deps, captain.threadId);
    const fresh = crewOnTask(crew, start.taskKey).find(
      (member) =>
        !start.known.has(member.thread.id) && (member.role === null || member.role === start.role),
    );
    return fresh?.thread.id ?? null;
  } catch (error) {
    if (error instanceof TasksError) return null;
    throw error;
  }
}

/** The role row, rule mark and push level of a thread just started. */
async function recordCrew(
  deps: SpawnDeps,
  captain: Captain,
  threadId: string,
  start: { role: Role; rung: number | null; baseBranch: string | undefined },
  rulesInCrewMd: number,
): Promise<string[]> {
  deps.store.putCrewRole({
    threadId,
    captainId: captain.threadId,
    role: start.role,
    reportDueSince: deps.now(),
    contractSent: true,
    rung: start.rung,
    baseBranch: start.baseBranch ?? null,
  });
  deps.store.markRulesSeen(threadId, rulesInCrewMd);
  const warning = await setPushLevel(deps.bb, threadId);
  return warning === null ? [] : [`warning: ${warning}`];
}

/** The role's contract, carried into the first prompt whatever the session timing. */
export function roleContract(deps: Pick<CommandDeps, "files">, role: Role): string {
  const contract = ROLE_SPECS[role].contract;
  return contract === null ? "" : deps.files.read(contract);
}
