import type { BbPluginApi, PluginRpcHandlers } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Attachment, Comment, Preset, Project, Task, TasksStore } from "../db";
import { publishCommentsChanged, publishTasksChanged, type TasksApiStore } from "../api";
import {
  presetPermissionModeSchema,
  presetReasoningLevelSchema,
  presetServiceTierSchema,
  type ThreadsChangedEvent,
} from "../shared/contract";
import { errorMessage } from "../shared/errors";
import { liveStatusFromThread } from "../lifecycle/live-status";
import { truncateToWidth } from "../shared/text-measure";
import { MANUAL_PRESET_NAME } from "../shared/task-thread";
import { delegationRpcContract, type PARENT_NOTIFICATIONS } from "./contract";

const MAX_DELEGATED_THREAD_TITLE_WIDTH = 120;
const SYSTEM_AUTHOR_NAME = "Tasks";

const presetExecutionSchema = z
  .object({
    providerId: z.string().trim().min(1),
    model: z.string().trim().min(1),
    reasoningLevel: presetReasoningLevelSchema,
    serviceTier: presetServiceTierSchema.nullable(),
    permissionMode: presetPermissionModeSchema,
  })
  .strict();

type DelegationErrorCode = "project_not_linked" | "spawn_target_invalid";

class DelegationError extends Error {
  constructor(
    readonly code: DelegationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DelegationError";
  }
}

interface SeedPromptInput {
  task: Task;
  project: Project;
  subtasks: readonly Task[];
  attachments: readonly Pick<Attachment, "id" | "fileName">[];
  recentComments: readonly Comment[];
  presetInstructions: string;
  extraInstructions?: string;
  reportContract?: string;
  parentNotifications?: (typeof PARENT_NOTIFICATIONS)[number];
}

function markdownSection(title: string, body: string): string {
  return `## ${title}\n\n${body}`;
}

function formatSubtasks(subtasks: readonly Task[]): string {
  if (subtasks.length === 0) return "None.";
  return subtasks
    .map((subtask) => `- ${subtask.key} · ${subtask.title} (${subtask.status})`)
    .join("\n");
}

function formatAttachments(attachments: readonly Pick<Attachment, "id" | "fileName">[]): string {
  if (attachments.length === 0) return "None.";
  return attachments
    .map(
      (attachment) =>
        `- ${attachment.fileName} · ${attachment.id}\n` +
        `  Fetch with: bb tasks attachment get ${attachment.id} --out <path>`,
    )
    .join("\n");
}

function formatComments(comments: readonly Comment[]): string {
  if (comments.length === 0) return "None.";
  return comments
    .map(
      (comment) =>
        `### ${comment.authorName} · ${comment.source.kind} · ${comment.createdAt}\n\n${comment.body}`,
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

export function buildSeedPrompt(input: SeedPromptInput): string {
  const sections = [
    `# ${input.task.key} · ${input.task.title}`,
    markdownSection("Description", input.task.description.trim() || "No description provided."),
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

function delegatedThreadTitle(task: Task): string {
  return truncateToWidth(`${task.key} · ${task.title}`, MAX_DELEGATED_THREAD_TITLE_WIDTH);
}

function requireTask(store: TasksStore, taskId: string): Task {
  const task = store.getTask(taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

function requireProject(store: TasksStore, projectId: string): Project {
  const project = store.getProject(projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
  return project;
}

function requirePreset(store: TasksStore, presetId: string): Preset {
  const preset = store.getPreset(presetId);
  if (!preset) throw new Error(`Preset not found: ${presetId}`);
  return preset;
}

function requireLinkedBbProject(project: Project): string {
  if (project.linkedBbProjectId) return project.linkedBbProjectId;
  throw new DelegationError(
    "project_not_linked",
    `Task project "${project.name}" is not linked to a bb project`,
  );
}

function collectAttachments(
  store: TasksStore,
  taskId: string,
  comments: readonly Comment[],
): Attachment[] {
  const attachments = new Map<string, Attachment>();
  for (const attachment of store.listAttachmentsForTask(taskId)) {
    attachments.set(attachment.id, attachment);
  }
  for (const comment of comments) {
    for (const attachment of store.listAttachmentsForComment(comment.id)) {
      attachments.set(attachment.id, attachment);
    }
  }
  return [...attachments.values()];
}

type SpawnEnvironment = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0]["environment"];

function managedWorktree(hostId: string, baseBranch: string | null): SpawnEnvironment {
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
 * A preset without a pinned machine runs where the linked bb project lives: its
 * default source, else its first source, on a connected machine. Core's
 * `project-default` always targets the server's primary host, so off that host
 * the plugin applies core's rule itself: a worktree from the default base
 * branch, or the source folder when it is not a git checkout.
 *
 * A dispatch's `baseBranchOverride` always means a new worktree from that
 * branch, on the preset's machine or where the project lives.
 */
async function presetSpawnEnvironment(
  bb: BbPluginApi,
  preset: Preset,
  bbProjectId: string,
  baseBranchOverride: string | undefined,
): Promise<SpawnEnvironment> {
  const baseBranch = baseBranchOverride ?? preset.baseBranch;
  if (preset.machineId !== null) return managedWorktree(preset.machineId, baseBranch);

  const project = await bb.sdk.projects.get({ projectId: bbProjectId });
  const projectDefault =
    preset.environmentKind === "project-default" && baseBranchOverride === undefined;
  if (projectDefault && project.kind === "personal") return { type: "project-default" };
  const hosts = await bb.sdk.hosts.list();
  const connected = new Set(
    hosts.filter((host) => host.status === "connected").map((host) => host.id),
  );
  const sources = project.sources.filter((candidate) => connected.has(candidate.hostId));
  const source = sources.find((candidate) => candidate.isDefault) ?? sources[0];
  if (!source) {
    const offline = project.sources.map(
      (candidate) => hosts.find((host) => host.id === candidate.hostId)?.name ?? candidate.hostId,
    );
    throw new DelegationError(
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
  bb: BbPluginApi,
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
    throw new DelegationError("spawn_target_invalid", `Could not ${target}: ${detail}`);
  }
  throw error;
}

export function createSystemComment(
  store: TasksStore,
  input: {
    taskId: string;
    presetName: string;
    threadId: string;
    body: string;
  },
): void {
  store.createComment({
    taskId: input.taskId,
    source: {
      kind: "system",
      origin: { presetName: input.presetName, threadId: input.threadId },
    },
    authorName: SYSTEM_AUTHOR_NAME,
    body: input.body,
  });
}

export function publishThreadsChanged(bb: BbPluginApi, taskId: string): void {
  const payload: ThreadsChangedEvent = { taskId };
  bb.realtime.publish("threads:changed", payload);
}

export function handlers(
  bb: BbPluginApi,
  store: TasksApiStore,
): PluginRpcHandlers<typeof delegationRpcContract> {
  return {
    async delegate(input) {
      if (input.parentNotifications !== undefined && input.parentThreadId === undefined) {
        throw new Error("parentNotifications needs a parentThreadId");
      }
      const task = requireTask(store.tasks, input.taskId);
      const project = requireProject(store.tasks, task.projectId);
      const linkedBbProjectId = requireLinkedBbProject(project);
      const preset = requirePreset(store.tasks, input.presetId);
      const comments = store.tasks.listComments(task.id);
      const recentComments = comments.slice(-5);
      const title = delegatedThreadTitle(task);
      const execution = presetExecutionSchema.parse({
        providerId: preset.providerId,
        model: preset.modelId,
        reasoningLevel: preset.reasoningLevel,
        serviceTier: preset.serviceTier,
        permissionMode: preset.permissionMode,
      });
      const prompt = buildSeedPrompt({
        task,
        project,
        subtasks: store.tasks.listSubtasks(task.id),
        attachments: collectAttachments(store.tasks, task.id, comments),
        recentComments,
        presetInstructions: preset.instructions,
        extraInstructions: input.extraInstructions,
        reportContract: input.reportContract,
        parentNotifications: input.parentNotifications,
      });

      const environment = await presetSpawnEnvironment(
        bb,
        preset,
        linkedBbProjectId,
        input.baseBranch,
      );
      const thread = await bb.sdk.threads
        .spawn({
          projectId: linkedBbProjectId,
          environment,
          ...(input.parentThreadId === undefined ? {} : { parentThreadId: input.parentThreadId }),
          ...(input.parentNotifications === undefined
            ? {}
            : { parentNotifications: input.parentNotifications }),
          ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
          providerId: execution.providerId,
          model: execution.model,
          reasoningLevel: execution.reasoningLevel,
          ...(execution.serviceTier === null ? {} : { serviceTier: execution.serviceTier }),
          permissionMode: execution.permissionMode,
          title,
          prompt,
        })
        .catch((error: unknown) => mapSpawnTargetError(bb, error, environment));

      const taskThread = store.transaction(() => {
        const attached = store.tasks.upsertTaskThread({
          taskId: task.id,
          threadId: thread.id,
          presetName: preset.name,
          title,
          liveStatus: "starting",
        });

        if (task.status === "backlog" || task.status === "todo") {
          store.tasks.updateTask(task.id, { status: "in_progress" });
          createSystemComment(store.tasks, {
            taskId: task.id,
            presetName: preset.name,
            threadId: thread.id,
            body: `Status changed to In Progress · dispatched to ${preset.name}`,
          });
        }

        createSystemComment(store.tasks, {
          taskId: task.id,
          presetName: preset.name,
          threadId: thread.id,
          body: `Dispatched to ${preset.name}`,
        });
        return attached;
      });

      try {
        const currentThread = await bb.sdk.threads.get({ threadId: thread.id });
        const currentLiveStatus = liveStatusFromThread(currentThread);
        if (currentLiveStatus !== taskThread.liveStatus) {
          store.tasks.updateTaskThreadStatus(taskThread.id, currentLiveStatus);
        }
      } catch (error) {
        bb.log.warn(
          `Could not read delegated thread ${thread.id} after attach: ${errorMessage(error)}`,
        );
      }

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      publishCommentsChanged(bb, task.id);
      return { threadId: thread.id };
    },

    async taskThreadsAttach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const thread = await bb.sdk.threads.get({ threadId: input.threadId });
      const title = truncateToWidth(
        thread.title ?? thread.titleFallback ?? delegatedThreadTitle(task),
        MAX_DELEGATED_THREAD_TITLE_WIDTH,
      );

      store.tasks.upsertTaskThread({
        taskId: task.id,
        threadId: thread.id,
        presetName:
          input.presetName ??
          store.tasks.getTaskThreadByThreadId(task.id, thread.id)?.presetName ??
          MANUAL_PRESET_NAME,
        title,
        liveStatus: liveStatusFromThread(thread),
      });

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: thread.id };
    },

    async taskThreadsDetach(input) {
      const task = requireTask(store.tasks, input.taskId);
      const taskThread = store.tasks.getTaskThreadByThreadId(task.id, input.threadId);
      if (!taskThread) {
        throw new Error(`Thread ${input.threadId} is not attached to ${task.key}`);
      }
      store.tasks.deleteTaskThread(taskThread.id);

      publishThreadsChanged(bb, task.id);
      publishTasksChanged(bb, task.id, task.projectId);
      return { threadId: taskThread.threadId };
    },
  };
}

export function registerDelegation(bb: BbPluginApi, store: TasksApiStore): void {
  bb.rpc.register(delegationRpcContract, handlers(bb, store));
}
