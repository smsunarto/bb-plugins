/**
 * The machine, files and thread of whoever runs `bb linear issue`. The command
 * runs on the bb server, which may not be the caller's machine, so nothing
 * here falls back to the server's own disk.
 */
import {
  experimental_getHostPathBasename as getHostPathBasename,
  experimental_resolveHostPath as resolveHostPath,
  PluginCliError,
  type BbPluginApi,
  type PluginCliContext,
} from "@get-bb/plugin-sdk";

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export class CliError extends PluginCliError {
  constructor(message: string, options?: { code?: string; hint?: string }) {
    super(message.replace(/\s+/gu, " ").trim(), options);
  }
}

export function resolveThreadId(thread: string | undefined, ctx: PluginCliContext): string {
  const threadId = thread ?? ctx.threadId;
  if (!threadId)
    throw new CliError("missing --thread and no invoking bb thread", { code: "missing_required" });
  if (!threadId.startsWith("thr_"))
    throw new CliError('threadId: must start with "thr_"', { code: "invalid_thread_id" });
  return threadId;
}

export async function resolveMachineId(bb: BbPluginApi, address: string): Promise<string> {
  const wanted = address.trim();
  const matches = (await bb.sdk.hosts.list()).filter(
    ({ id, name }) => id === wanted || name.toLocaleLowerCase() === wanted.toLocaleLowerCase(),
  );
  const [machine] = matches;
  if (!machine) throw new CliError(`machine not found: ${address}`, { code: "machine_not_found" });
  if (matches.length > 1)
    throw new CliError(`machine name is ambiguous; use its id: ${address}`, {
      code: "machine_ambiguous",
    });
  return machine.id;
}

export interface ClientMachine {
  hostId: string;
  /** The caller's cwd, kept only while it belongs to `hostId`. */
  cwd: string | undefined;
}

/** The machine that owns the command's file paths: `machine`, the thread's own, or the only one. */
export async function resolveClientMachine(
  bb: BbPluginApi,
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
    const hostId = await resolveMachineId(bb, machine);
    const cwdIsOnHost = threadHostId === null || threadHostId === hostId;
    return { hostId, cwd: cwdIsOnHost ? ctx.cwd : undefined };
  }
  if (threadHostId !== null) return { hostId: threadHostId, cwd: ctx.cwd };
  const machines = await bb.sdk.hosts.list();
  const [only] = machines;
  if (only && machines.length === 1) return { hostId: only.id, cwd: ctx.cwd };
  throw new CliError(
    ctx.threadId
      ? `thread ${ctx.threadId} has no machine; pass --machine <id-or-name>`
      : "file paths outside a bb thread need --machine <id-or-name>",
    {
      code: "machine_required",
      hint: `enrolled machines: ${machines.map(({ name }) => name).join(", ") || "none"}`,
    },
  );
}

/** Resolves a path against the caller's cwd, with the target machine's path rules (POSIX or Windows). */
export function clientPath(machine: ClientMachine, path: string): string {
  const resolved = resolveHostPath({ rootPath: machine.cwd ?? "", path });
  if (resolved !== null) return resolved;
  if (machine.cwd === undefined)
    throw new CliError(`relative path needs a working directory on the target machine: ${path}`, {
      code: "invalid_path",
      hint: "pass an absolute path",
    });
  throw new CliError(`invalid host path: ${path}`, { code: "invalid_path" });
}

export async function readClientFile(bb: BbPluginApi, hostId: string, path: string) {
  try {
    const { content, contentEncoding } = await bb.sdk.files.read({ hostId, path });
    return Buffer.from(content, contentEncoding === "base64" ? "base64" : "utf8");
  } catch (error) {
    if (/\bENOENT\b|does not exist|not found|is a directory/i.test(errorMessage(error)))
      throw new CliError(`attachment source is not a file: ${path}`, {
        code: "attachment_source_missing",
      });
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

export function fileNameOf(path: string): string {
  return getHostPathBasename(path) || "attachment";
}

export async function readTextFile(bb: BbPluginApi, machine: ClientMachine, file: string) {
  const path = clientPath(machine, file);
  const { content, contentEncoding } = await bb.sdk.files
    .read({ hostId: machine.hostId, path })
    .catch((error: unknown) => {
      throw new CliError(`could not read ${file}: ${errorMessage(error)}`);
    });
  if (contentEncoding !== "utf8")
    throw new CliError(`could not read ${file}: file is not UTF-8 text`);
  return content;
}
