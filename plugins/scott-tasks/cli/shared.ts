import {
  experimental_getHostPathBasename as getHostPathBasename,
  experimental_resolveHostPath as resolveHostPath,
  PluginCliError,
  cliCommand,
  type BbPluginApi,
  type PluginCliContext,
  type PluginCliResult,
} from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { registerHandlers, TasksApiStore } from "../api";
import {
  ULID_PATTERN,
  type Attachment,
  type Folder,
  type Label,
  type Preset,
  type Project,
  type Task,
  type TaskMutationResult,
} from "../shared/contract";
import { ACCENT_COLORS, accentColor, DEFAULT_ACCENT_COLOR } from "../shared/colors";
import { errorMessage } from "../shared/errors";
import { TASKS_PAGE_MAX_LIMIT } from "../shared/pagination";
import { oneLine } from "./format";

export const TASK_KEY_PATTERN = /^([A-Z][A-Z0-9]{0,9})-(\d+)$/;
export const BB_PROJECT_ID_PATTERN = /^proj_[A-Za-z0-9_-]+$/;
export const DEFAULT_PROJECT_COLOR = DEFAULT_ACCENT_COLOR;
export const DEFAULT_LABEL_COLOR = accentColor("gray");
export const ACCENT_COLOR_HELP = `${ACCENT_COLORS.map(({ label }) => label.toLowerCase()).join(", ")}, or any CSS color`;

export const JSON_OPTION = {
  type: "boolean",
  description: "Emit machine-readable JSON",
} as const;

export const MACHINE_OPTION = {
  type: "string",
  placeholder: "id-or-name",
  description:
    "Enrolled machine that owns the file paths; defaults to the invoking thread's machine, and is required outside a thread when several machines are enrolled",
} as const;

export const PROJECT_OPTION = {
  type: "string",
  placeholder: "prefix-or-id",
  description:
    "Tracker project prefix or id such as ABC, never a bb project id (proj_...); run bb tasks project list",
} as const;

export const REQUIRED_PROJECT_OPTION = {
  ...PROJECT_OPTION,
  description: `${PROJECT_OPTION.description} (required)`,
} as const;

export const KEY_POSITIONAL = {
  name: "key-or-id",
  description: "Task key such as ABC-12 (case-insensitive) or its ULID",
  required: true,
} as const;

export type TasksDomain = ReturnType<typeof registerHandlers>;
export type ListTasksInput = Parameters<TasksDomain["listTasks"]>[0];

export interface CliDeps {
  bb: BbPluginApi;
  store: TasksApiStore;
  domain: TasksDomain;
}

export class CliError extends PluginCliError {
  constructor(message: string, options?: { code?: string; hint?: string; exitCode?: number }) {
    super(oneLine(message), options);
  }
}

export function friendlyError(error: unknown): string {
  if (error instanceof PluginCliError) return error.message;
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return `${path}${issue?.message ?? "invalid input"}`;
  }
  const message = errorMessage(error);
  if (message.includes("UNIQUE constraint failed: projects.prefix")) {
    return "project prefix is already in use";
  }
  if (message.includes("UNIQUE constraint failed: labels.project_id, labels.name")) {
    return "label name is already in use in this project";
  }
  return message;
}

export async function guard(
  action: () => Promise<string | PluginCliResult>,
): Promise<PluginCliResult> {
  try {
    const result = await action();
    return typeof result === "string" ? { exitCode: 0, stdout: result } : result;
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    throw new CliError(friendlyError(error));
  }
}

export function normalizePrefix(value: string): string {
  return value.trim().toUpperCase();
}

export function unwrapTask(result: TaskMutationResult): Task {
  if (!result.ok) throw new CliError(result.error.message);
  return result.task;
}

export function taskAuthor(ctx: PluginCliContext): string {
  return ctx.threadId ? `agent (${ctx.threadId})` : "cli";
}

export function resolveInvokingThreadId(thread: string | undefined, ctx: PluginCliContext): string {
  const threadId = thread ?? ctx.threadId;
  if (!threadId) {
    throw new CliError("missing --thread and no invoking bb thread", {
      code: "missing_required",
    });
  }
  return assertThreadId("threadId", threadId);
}

/** The CLI's copy of the contracts' `thr_` rule, since in-process handlers skip schema parsing. */
export function assertThreadId(field: string, threadId: string): string {
  if (!threadId.startsWith("thr_")) {
    throw new CliError(`${field}: must start with "thr_"`, { code: "invalid_thread_id" });
  }
  return threadId;
}

export function groupCommand(
  group: string,
  summary: string,
  subcommands: readonly (readonly [string, string])[],
) {
  const width = Math.max(...subcommands.map(([name]) => name.length));
  return cliCommand({
    summary,
    hidden: true,
    description: [
      "Subcommands:",
      ...subcommands.map(([name, text]) => `  bb tasks ${group} ${name.padEnd(width)}  ${text}`),
    ].join("\n"),
    positionals: [
      {
        name: "subcommand",
        description: `One of: ${subcommands.map(([name]) => name).join(", ")}`,
        variadic: true,
      },
    ],
    options: { json: JSON_OPTION },
    run(input) {
      const [subcommand] = input.positionals.subcommand;
      if (subcommand === undefined) return { exitCode: 1, stdout: input.help };
      throw new CliError(`unknown command: ${group} ${subcommand}`, {
        code: "unknown_command",
        hint: `run bb tasks ${group} --help for its subcommands`,
      });
    },
  });
}

export interface ClientMachine {
  hostId: string;
  /** The caller's cwd, kept only while it belongs to `hostId`. */
  cwd: string | undefined;
}

/**
 * The machine that owns CLI file paths. The CLI runs on the bb server, which may
 * not be the caller's machine, so it never falls back to the server's own disk.
 */
export async function resolveClientMachine(
  bb: BbPluginApi,
  domain: TasksDomain,
  machine: string | undefined,
  ctx: PluginCliContext,
): Promise<ClientMachine> {
  const environmentId = ctx.threadId
    ? (await bb.sdk.threads.get({ threadId: ctx.threadId })).environmentId
    : null;
  const threadHostId = environmentId
    ? (await bb.sdk.environments.get({ environmentId })).hostId
    : null;
  if (machine !== undefined) {
    const hostId = await resolveMachineId(domain, machine);
    const cwdIsOnHost = threadHostId === null || threadHostId === hostId;
    return { hostId, cwd: cwdIsOnHost ? ctx.cwd : undefined };
  }
  if (threadHostId !== null) return { hostId: threadHostId, cwd: ctx.cwd };
  const machines = await listMachines(domain);
  const [only] = machines;
  if (only && machines.length === 1) return { hostId: only.id, cwd: ctx.cwd };
  throw new CliError(
    ctx.threadId
      ? `thread ${ctx.threadId} has no machine; pass --machine <id-or-name>`
      : "file paths outside a bb thread need --machine <id-or-name>",
    {
      code: "machine_required",
      hint: `enrolled machines: ${machines.map((entry) => entry.name).join(", ") || "none"}`,
    },
  );
}

/**
 * Resolve a CLI path against the caller's cwd on the target machine, never the
 * server's, with the target's path rules (POSIX or Windows), not the server's.
 */
export function clientPath(machine: ClientMachine, path: string): string {
  const resolved = resolveHostPath({ rootPath: machine.cwd ?? "", path });
  if (resolved !== null) return resolved;
  if (machine.cwd === undefined) {
    throw new CliError(`relative path needs a working directory on the target machine: ${path}`, {
      code: "invalid_path",
      hint: "pass an absolute path",
    });
  }
  throw new CliError(`invalid host path: ${path}`, { code: "invalid_path" });
}

function isMissingClientFileError(error: unknown): boolean {
  const message = errorMessage(error);
  return /\bENOENT\b|does not exist|not found|is a directory/i.test(message);
}

async function readClientFile(
  bb: BbPluginApi,
  hostId: string,
  path: string,
): Promise<{ bytes: Buffer; text: string | null }> {
  const file = await bb.sdk.files.read({ hostId, path });
  return {
    bytes: Buffer.from(file.content, file.contentEncoding === "base64" ? "base64" : "utf8"),
    text: file.contentEncoding === "utf8" ? file.content : null,
  };
}

export async function readAttachmentSource(
  bb: BbPluginApi,
  hostId: string,
  path: string,
): Promise<Buffer> {
  try {
    return (await readClientFile(bb, hostId, path)).bytes;
  } catch (error) {
    if (isMissingClientFileError(error)) {
      throw new CliError(`attachment source is not a file: ${path}`, {
        code: "attachment_source_missing",
      });
    }
    throw error;
  }
}

export async function writeClientFile(
  bb: BbPluginApi,
  hostId: string,
  path: string,
  content: Buffer,
): Promise<void> {
  await bb.sdk.files.write({
    hostId,
    path,
    content: content.toString("base64"),
    contentEncoding: "base64",
    createParents: true,
  });
}

export function attachmentFileName(path: string): string {
  return getHostPathBasename(path) || "attachment";
}

export async function readTextFile(
  bb: BbPluginApi,
  machine: ClientMachine,
  file: string,
): Promise<string> {
  const path = clientPath(machine, file);
  try {
    const { text } = await readClientFile(bb, machine.hostId, path);
    if (text === null) {
      throw new CliError(`could not read ${file}: file is not UTF-8 text`);
    }
    return text;
  } catch (error) {
    if (error instanceof PluginCliError) throw error;
    throw new CliError(`could not read ${file}: ${errorMessage(error)}`);
  }
}

/** Read --attach files and an optional UTF-8 text file (--description-file / --body-file) from the caller's machine. */
export async function readAttachedAndTextFiles(
  bb: BbPluginApi,
  domain: TasksDomain,
  ctx: PluginCliContext,
  options: {
    attach: readonly string[];
    textFile?: string;
    textFileFlag: string;
    fallbackText?: string;
    machine?: string;
  },
): Promise<{ attachSources: Array<{ path: string; bytes: Buffer }>; text?: string }> {
  if (options.attach.length === 0 && options.textFile === undefined) {
    if (options.machine !== undefined) {
      throw new CliError(`--machine requires --attach or ${options.textFileFlag}`);
    }
    return { attachSources: [], text: options.fallbackText };
  }
  const machine = await resolveClientMachine(bb, domain, options.machine, ctx);
  const attachSources: Array<{ path: string; bytes: Buffer }> = [];
  for (const entry of options.attach) {
    const path = clientPath(machine, entry);
    attachSources.push({ path, bytes: await readAttachmentSource(bb, machine.hostId, path) });
  }
  return {
    attachSources,
    text:
      options.textFile === undefined
        ? options.fallbackText
        : await readTextFile(bb, machine, options.textFile),
  };
}

export async function listProjects(domain: TasksDomain): Promise<Project[]> {
  return (await domain.listProjects({})).projects;
}

function bbProjectIdHint(address: string, projects: readonly Project[]): string {
  const linked = projects.filter((project) => project.linkedBbProjectId === address);
  const first = linked[0];
  if (linked.length === 1 && first) {
    return `${address} is a bb project id; its tracker project is ${first.prefix} — re-run with --project ${first.prefix}`;
  }
  return `${address} is a bb project id, but --project takes a tracker project prefix or id; run bb tasks project list`;
}

export async function resolveProject(domain: TasksDomain, address: string): Promise<Project> {
  const normalized = address.trim().toUpperCase();
  const projects = await listProjects(domain);
  const project = projects.find(
    (candidate) => candidate.id === normalized || candidate.prefix === normalized,
  );
  if (!project) {
    const trimmed = address.trim();
    throw new CliError(`project not found: ${address}`, {
      code: "project_not_found",
      ...(BB_PROJECT_ID_PATTERN.test(trimmed) ? { hint: bbProjectIdHint(trimmed, projects) } : {}),
    });
  }
  return project;
}

async function defaultProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  required: boolean,
): Promise<Project | undefined> {
  if (!ctx.projectId) {
    if (required) {
      throw new CliError("missing --project and no BB project context is available", {
        code: "missing_required",
      });
    }
    return undefined;
  }
  const matches = (await listProjects(domain)).filter(
    (project) => project.linkedBbProjectId === ctx.projectId,
  );
  if (matches.length === 0) {
    throw new CliError(
      `no tracker project is linked to BB project ${ctx.projectId}; pass --project or link one with bb tasks project update`,
      { code: "project_not_linked" },
    );
  }
  if (matches.length > 1) {
    throw new CliError(
      `multiple tracker projects are linked to BB project ${ctx.projectId}; pass --project explicitly`,
      { code: "project_ambiguous" },
    );
  }
  return matches[0];
}

export async function selectedProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  address: string | undefined,
  required: boolean,
): Promise<Project | undefined> {
  return address ? resolveProject(domain, address) : defaultProject(domain, ctx, required);
}

export async function requiredProject(
  domain: TasksDomain,
  ctx: PluginCliContext,
  address: string | undefined,
): Promise<Project> {
  if (address) return resolveProject(domain, address);
  const linked = ctx.projectId
    ? (await listProjects(domain)).filter((project) => project.linkedBbProjectId === ctx.projectId)
    : [];
  const suggestion = linked.length === 1 ? linked[0] : undefined;
  throw new CliError("missing required option --project", {
    code: "missing_required",
    hint: suggestion
      ? `this thread's bb project ${ctx.projectId} is linked to tracker project ${suggestion.prefix}; re-run with --project ${suggestion.prefix}`
      : "pass a tracker project prefix or id; run bb tasks project list to see them",
  });
}

export async function resolveFolder(domain: TasksDomain, address: string): Promise<Folder> {
  const { folders } = await domain.listFolders(null);
  const normalizedId = address.trim().toUpperCase();
  const byId = folders.find((folder) => folder.id === normalizedId);
  if (byId) return byId;
  const byName = folders.filter(
    (folder) => folder.name.toLowerCase() === address.trim().toLowerCase(),
  );
  if (byName.length === 0) {
    throw new CliError(`folder not found: ${address}`, {
      code: "folder_not_found",
    });
  }
  if (byName.length > 1) {
    throw new CliError(`folder name is ambiguous; use its id: ${address}`, {
      code: "folder_ambiguous",
    });
  }
  return byName[0]!;
}

function taskNotFound(address: string): CliError {
  return new CliError(`task not found: ${address}`, { code: "task_not_found" });
}

export async function resolveTask(domain: TasksDomain, address: string): Promise<Task> {
  const normalized = address.trim().toUpperCase();
  if (ULID_PATTERN.test(normalized)) {
    const result = await domain.getTask({ taskId: normalized });
    if (!result.task) throw taskNotFound(address);
    return result.task;
  }
  if (!TASK_KEY_PATTERN.test(normalized)) throw taskNotFound(address);
  const result = await domain.getTaskByKey({ taskKey: normalized });
  if (!result.task) throw taskNotFound(address);
  return result.task;
}

export async function listAllTasks(
  domain: TasksDomain,
  input: Partial<ListTasksInput>,
): Promise<Task[]> {
  const tasks: Task[] = [];
  let cursor = input.cursor;
  do {
    const page = await domain.listTasks({
      activeOnly: false,
      sort: "manual",
      ...input,
      limit: TASKS_PAGE_MAX_LIMIT,
      ...(cursor === undefined ? {} : { cursor }),
    });
    tasks.push(...page.tasks);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return tasks;
}

export function resolvePreset(presets: readonly Preset[], address: string): Preset {
  const normalized = address.trim().toLowerCase();
  const matches = presets.filter(
    (preset) => preset.id.toLowerCase() === normalized || preset.name.toLowerCase() === normalized,
  );
  if (matches.length === 0) {
    throw new CliError(`preset not found: ${address}`, {
      code: "preset_not_found",
    });
  }
  if (matches.length > 1) {
    throw new CliError(`preset name is ambiguous; use its id: ${address}`, {
      code: "preset_ambiguous",
    });
  }
  return matches[0]!;
}

// The task's own files, then each comment's, which listComments already carries.
export async function listTaskAttachments(
  domain: TasksDomain,
  taskId: string,
  comments: readonly { attachments: readonly Attachment[] }[],
): Promise<Attachment[]> {
  return [
    ...(await domain.listAttachments({ taskId })).attachments,
    ...comments.flatMap((comment) => comment.attachments),
  ];
}

export async function listPresets(domain: TasksDomain): Promise<Preset[]> {
  return (await domain.listPresets(null)).presets;
}

export async function listMachines(domain: TasksDomain) {
  return (await domain.listMachines({})).machines;
}

export async function resolveMachineId(domain: TasksDomain, address: string): Promise<string> {
  const machines = await listMachines(domain);
  const normalized = address.trim().toLocaleLowerCase();
  const matches = machines.filter(
    (machine) => machine.id === address.trim() || machine.name.toLocaleLowerCase() === normalized,
  );
  if (matches.length === 0) {
    throw new CliError(`machine not found: ${address}`, {
      code: "machine_not_found",
    });
  }
  if (matches.length > 1) {
    throw new CliError(`machine name is ambiguous; use its id: ${address}`, {
      code: "machine_ambiguous",
    });
  }
  return matches[0]!.id;
}

export async function projectLabels(domain: TasksDomain, projectId: string): Promise<Label[]> {
  return (await domain.listLabels({ projectId })).labels;
}

export function resolveLabel(labels: readonly Label[], address: string): Label {
  const normalizedId = address.trim().toUpperCase();
  const label = labels.find(
    (candidate) =>
      candidate.id === normalizedId ||
      candidate.name.toLowerCase() === address.trim().toLowerCase(),
  );
  if (!label) {
    throw new CliError(`label not found: ${address}`, {
      code: "label_not_found",
    });
  }
  return label;
}
