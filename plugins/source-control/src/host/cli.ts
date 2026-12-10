/**
 * Running `git` and `but` on the checkout's host. Ported from
 * `plugins/gitbutler/src/host/cli.ts`. Programs are found through the SDK's
 * host toolchain, which searches the login shell's PATH and the usual
 * install locations (`~/.local/bin`, Homebrew, `/usr/local/bin`), so no PATH
 * list is kept here.
 */
import { access } from "node:fs/promises";
import { experimental_spawnHostProcess as spawnHostProcess } from "@get-bb/plugin-sdk/process";
import { Semaphore } from "./pool.ts";
import { knownCommonDir, ownProcess, realPathOf } from "./repository-state.ts";

const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;
/** How long a command may run before it is stopped, unless the call says otherwise. */
const DEFAULT_TIMEOUT_MS = 60_000;
/** Commands that talk to a remote, which may be slow without being stuck. */
const NETWORK_TIMEOUT_MS = 5 * 60_000;
/** How long a stopped command's processes get to exit on SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 2_000;
/** Maximum concurrent read-only git/status subprocesses on this host. */
const MAX_CONCURRENT_READS = 16;
/**
 * Each command runs in its own process group, so stopping it also stops the
 * helpers it started (ssh, hooks, aliases, credential helpers). Windows has
 * no process groups, and `detached` there means a new console instead.
 */
const PROCESS_GROUPS = process.platform !== "win32";
const NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "clone", "ls-remote", "lfs"]);
const BUT_NETWORK_COMMANDS = new Set(["fetch", "push", "pull", "land"]);
const GIT_TWO_ARG_OPTS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace"]);
const GIT_ONE_ARG_FLAGS = new Set([
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-pager",
  "-p",
  "--paginate",
  "--bare",
  "--no-replace-objects",
  "--no-optional-locks",
]);
const PURE_READ_GIT_COMMANDS = new Set([
  "rev-parse",
  "for-each-ref",
  "rev-list",
  "merge-base",
  "log",
  "diff",
  "show",
  "ls-files",
  "ls-remote",
  "check-attr",
  "check-ignore",
  "check-ref-format",
  "cat-file",
]);

const readPool = new Semaphore(MAX_CONCURRENT_READS);
const butLocks = new Map<string, { gate: Semaphore; refs: number }>();
const pendingExits = new Map<string, Set<Promise<void>>>();

async function acquireButLock(cwd: string, signal: AbortSignal): Promise<() => void> {
  let key = knownCommonDir(cwd);
  if (key === undefined) {
    const resolved = await realPathOf(cwd);
    if (signal.aborted) throw aborted(signal);
    key = (resolved !== null ? knownCommonDir(resolved) : undefined) ?? resolved ?? cwd;
  }
  let entry = butLocks.get(key);
  if (!entry) {
    entry = { gate: new Semaphore(1), refs: 0 };
    butLocks.set(key, entry);
  }
  entry.refs += 1;
  let releaseGate: () => void;
  try {
    releaseGate = await entry.gate.acquire(signal);
  } catch (error) {
    entry.refs -= 1;
    if (entry.refs === 0 && butLocks.get(key) === entry) butLocks.delete(key);
    throw error;
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseGate();
    entry.refs -= 1;
    if (entry.refs === 0 && butLocks.get(key) === entry) butLocks.delete(key);
  };
}

function trackPendingExit(key: string, closed: Promise<void>): void {
  let set = pendingExits.get(key);
  if (!set) {
    set = new Set();
    pendingExits.set(key, set);
  }
  set.add(closed);
  void closed.finally(() => {
    set?.delete(closed);
    if (set?.size === 0 && pendingExits.get(key) === set) pendingExits.delete(key);
  });
}

/**
 * Waits for any spawned `git`/`but` processes on `commonDir` (such as a
 * timed-out or aborted write holding `.git/index.lock` or `but.sqlite`) to
 * close, bounded by `maxWaitMs`.
 */
export async function waitForPendingExits(
  commonDir: string,
  maxWaitMs = KILL_GRACE_MS + 500,
): Promise<void> {
  const set = pendingExits.get(commonDir);
  if (!set || set.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, maxWaitMs);
    timer.unref?.();
  });
  await Promise.race([Promise.allSettled(set), bound]).finally(() => clearTimeout(timer));
}

/** A program the read or write needs is not installed on this host. */
export class ToolMissingError extends Error {
  readonly tool: "git" | "but";
  constructor(tool: "git" | "but", message: string) {
    super(message);
    this.tool = tool;
  }
}
/** The repository is a Git worktree that GitButler has not been set up in. */
export class ButSetupRequiredError extends Error {}
/** `git` or `but` ran and refused: bad target, locked repository, broken project. */
export class CommandFailedError extends Error {}

type RunResult = {
  stdout: string;
  stderr: string;
  code: number | null;
  spawnFailed: boolean;
  /** Past `MAX_OUTPUT_BYTES`, where Node kills the child, so there is no exit code. */
  overflowed: boolean;
};

type RunOptions = {
  input?: string;
  env?: NodeJS.ProcessEnv;
  /**
   * Whether what it writes in a watched repository is taken as ours. Off for
   * commands that write nothing, such as `check-ignore`, so they never hide
   * someone else's change.
   */
  own?: boolean;
  /**
   * Milliseconds before the command and its process group are stopped and
   * the call fails with a {@link CommandFailedError}. Defaults to 60 seconds,
   * or five minutes for commands that talk to a remote.
   */
  timeoutMs?: number;
};

function aborted(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/** Where the subcommand sits after git's leading `-c`, `-C`, `--git-dir`, and pathspec options. */
function subcommandIndex(args: readonly string[]): number {
  let index = 0;
  while (index < args.length) {
    const arg = args[index]!;
    if (GIT_TWO_ARG_OPTS.has(arg)) index += 2;
    else if (
      GIT_ONE_ARG_FLAGS.has(arg) ||
      arg.startsWith("--git-dir=") ||
      arg.startsWith("--work-tree=")
    )
      index += 1;
    else break;
  }
  return index;
}

/** Pure read-only git commands that never mutate the index or repository state. */
function isReadOnlyGitCommand(args: readonly string[]): boolean {
  const index = subcommandIndex(args);
  const cmd = args[index];
  if (!cmd) return false;
  if (PURE_READ_GIT_COMMANDS.has(cmd)) return true;
  const rest = args.slice(index + 1);
  if (cmd === "remote") return rest.length === 0;
  if (cmd === "worktree") return rest[0] === "list";
  if (cmd === "hash-object") return !rest.includes("-w");
  if (cmd === "symbolic-ref") {
    const positionals = rest.filter((arg) => !arg.startsWith("-"));
    return positionals.length === 1;
  }
  if (cmd === "config") {
    return rest.some(
      (arg) =>
        arg === "--get" ||
        arg === "--get-regexp" ||
        arg === "--get-all" ||
        arg === "--list" ||
        arg === "-l",
    );
  }
  return false;
}

function seconds(ms: number): string {
  const value = ms / 1000;
  return `${Number.isInteger(value) ? value : value.toFixed(1)} second${value === 1 ? "" : "s"}`;
}

function run(
  command: "git" | "but",
  args: readonly string[],
  cwd: string,
  signal: AbortSignal,
  { input, env = process.env, own = true, timeoutMs = DEFAULT_TIMEOUT_MS }: RunOptions = {},
): Promise<RunResult> {
  const exitKey = knownCommonDir(cwd) ?? cwd;
  // What it writes in a watched repository is ours, not a change to report.
  const exited = own ? ownProcess(cwd, knownCommonDir(cwd)) : async () => undefined;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    void exited();
  };
  return new Promise<RunResult>((settle, fail) => {
    // Callers check the signal themselves, so an aborted run needs no output.
    const abortedResult: RunResult = {
      stdout: "",
      stderr: "",
      code: null,
      spawnFailed: false,
      overflowed: false,
    };
    if (signal.aborted) {
      release();
      settle(abortedResult);
      return;
    }
    let finished = false;
    let stopped = false;
    let overflowed = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;

    let markClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      markClosed = resolve;
    });
    trackPendingExit(exitKey, closed);

    const child = spawnHostProcess(command, args, {
      cwd,
      detached: PROCESS_GROUPS,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...env,
        // No prompts and English messages to parse for both `git` and `but`.
        GIT_TERMINAL_PROMPT: "0",
        LC_ALL: "C",
        ...(command === "git" ? { GIT_OPTIONAL_LOCKS: "0" } : {}),
      },
    });

    const signalGroup = (name: NodeJS.Signals) => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        if (PROCESS_GROUPS) process.kill(-pid, name);
        else child.kill(name);
      } catch {
        // Already gone.
      }
    };

    const groupAlive = (): boolean => {
      const pid = child.pid;
      if (pid === undefined || !PROCESS_GROUPS) return false;
      try {
        process.kill(-pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    const scheduleKill = () => {
      if (killTimer) return;
      killTimer = setTimeout(() => {
        killTimer = null;
        signalGroup("SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const finish = (result: RunResult) => {
      if (finished) return;
      finished = true;
      cleanup();
      if (killTimer && (!stopped || !groupAlive())) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      release();
      settle(result);
    };

    /** Stops the command now; the exit callback still releases it once it is gone. */
    const stop = (failure: Error | null) => {
      if (finished || stopped) return;
      stopped = true;
      cleanup();
      signalGroup("SIGTERM");
      // A process that ignores SIGTERM, or is stuck, is killed after a grace period.
      scheduleKill();
      if (failure) fail(failure);
      else settle(abortedResult);
    };

    const onData = (chunks: Buffer[], isStdout: boolean) => (chunk: Buffer) => {
      if (finished || stopped || overflowed) return;
      if (isStdout) stdoutBytes += chunk.length;
      else stderrBytes += chunk.length;
      if (stdoutBytes > MAX_OUTPUT_BYTES || stderrBytes > MAX_OUTPUT_BYTES) {
        overflowed = true;
        stopped = true;
        finished = true;
        cleanup();
        signalGroup("SIGTERM");
        scheduleKill();
        // Do not call `release()` here: `child.once("close")` releases once the child exits.
        settle({
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          code: null,
          spawnFailed: false,
          overflowed: true,
        });
        return;
      }
      chunks.push(chunk);
    };

    child.stdout.on("data", onData(stdoutChunks, true));
    child.stderr.on("data", onData(stderrChunks, false));

    child.once("error", (error: NodeJS.ErrnoException) => {
      markClosed();
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (stopped) {
        release();
        return;
      }
      finish({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        code: null,
        spawnFailed: error.code === "ENOENT",
        overflowed,
      });
    });

    child.once("close", (code) => {
      markClosed();
      if (stopped) {
        if (killTimer && !groupAlive()) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        release();
        return;
      }
      finish({
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        code,
        spawnFailed: false,
        overflowed,
      });
    });

    const onAbort = () => stop(null);
    const timer = setTimeout(() => {
      const name = command === "git" ? args[subcommandIndex(args)] : args[0];
      stop(
        new CommandFailedError(
          `${command}${name ? ` ${name}` : ""} did not finish within ${seconds(timeoutMs)} and was stopped.`,
        ),
      );
    }, timeoutMs);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    // A short-lived command can close its pipe before Node closes our end.
    // Its exit callback owns the result, including any refusal on stderr.
    child.stdin.on("error", () => undefined);
    if (input === undefined) child.stdin.end();
    else child.stdin.end(input);
  }).catch((error: unknown) => {
    // It never started, so it wrote nothing; or it was stopped, and
    // `release` waits for its exit.
    if (!(error instanceof CommandFailedError)) release();
    throw error;
  });
}

/**
 * Node reports the same ENOENT whether the program or the working directory
 * is missing. A checkout that moved away would otherwise read as a missing
 * install, which is the wrong thing to tell the reader.
 */
async function spawnFailure(program: "git" | "but", cwd: string): Promise<Error> {
  try {
    await access(cwd);
  } catch {
    return new CommandFailedError("The checkout directory is no longer available.");
  }
  // No backticks: the panel renders this message as plain text.
  return program === "but"
    ? new ToolMissingError("but", "The GitButler CLI (but) is not installed on this host.")
    : new ToolMissingError("git", "git is not installed on this host.");
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? ""
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function structuredError(payload: unknown): { error: string; message: string } | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const record = payload as Record<string, unknown>;
  if (typeof record["error"] !== "string") return undefined;
  const message = typeof record["message"] === "string" ? record["message"] : record["error"];
  return { error: record["error"], message };
}

/**
 * Run `but ... --json` and return the parsed payload. `but` reports refusals
 * two ways: a structured `{ error }` object on stdout when it understood the
 * request, and plain stderr text when it did not — both exit 1.
 */
export async function runBut(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  { timeoutMs }: Pick<RunOptions, "timeoutMs"> = {},
): Promise<unknown> {
  const env = await butNetworkEnvironment(cwd, args, signal, { ...process.env });
  const releaseLock = await acquireButLock(cwd, signal);
  const result = await run("but", [...args, "--json"], cwd, signal, { env, timeoutMs }).finally(
    releaseLock,
  );
  if (signal.aborted) throw aborted(signal);
  if (result.spawnFailed) throw await spawnFailure("but", cwd);
  if (result.overflowed) {
    throw new CommandFailedError(
      args[0] === "diff"
        ? "This diff is too large to show."
        : `but ${args[0] ?? "output"} is too large to show.`,
    );
  }

  const payload = parseJson(result.stdout);
  const failure = structuredError(payload);
  if (failure) {
    if (failure.error === "setup_required") throw new ButSetupRequiredError(failure.message);
    throw new CommandFailedError(failure.message);
  }
  if (result.code !== 0) {
    throw new CommandFailedError(firstLine(result.stderr) || `but ${args[0] ?? ""} failed.`);
  }
  if (payload === undefined) {
    throw new CommandFailedError(`but ${args[0] ?? ""} did not return JSON.`);
  }
  return payload;
}

/**
 * libgit2's own words for a checkout blocked by files that still hold
 * conflict markers, said the way the panel says it.
 */
function plainly(message: string): string {
  return /unresolved conflicts exist in the index/.test(message)
    ? "Files still hold conflict markers. Resolve them in your editor or GitButler, then try again."
    : message;
}

/**
 * `but`'s refusal as one readable line. Its stderr is `Error: <what>`, then
 * `Caused by:` and the reason, then a `Hint:` naming more CLI commands. A
 * failed fetch instead dumps git's argv and output, so only git's own
 * `fatal:` lines say what went wrong.
 */
function refusal(stderr: string): string {
  const lines = stderr.split("\n").map((line) => line.trim());
  const fatal = lines.filter((line) => line.startsWith("fatal:"));
  if (fatal.length > 0) {
    return `Could not reach the remote. ${fatal.map((line) => line.replace(/^fatal:\s*/, "")).join(" ")}`;
  }
  const hint = lines.findIndex((line) => line.startsWith("Hint:"));
  return (hint === -1 ? lines : lines.slice(0, hint))
    .filter((line) => line !== "" && line !== "Caused by:")
    .map((line) => line.replace(/^Error:\s*/, ""))
    .join(" ");
}

/**
 * Run a `but` command that changes the repository. Success often prints
 * nothing at all (`land`), so only the exit status and a structured
 * `{ error }` decide the outcome.
 */
export async function runButAction(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  /** Operands after `--`, so a file named like an option stays a file. */
  operands: readonly string[] = [],
  // Writes such as push, pull, and land may wait on the remote.
  { timeoutMs = NETWORK_TIMEOUT_MS }: Pick<RunOptions, "timeoutMs"> = {},
): Promise<{ payload: unknown; stderr: string }> {
  const tail = operands.length > 0 ? ["--", ...operands] : [];
  const env = await butNetworkEnvironment(cwd, args, signal, { ...process.env });
  const releaseLock = await acquireButLock(cwd, signal);
  const result = await run("but", [...args, "--json", ...tail], cwd, signal, {
    env,
    timeoutMs,
  }).finally(releaseLock);
  if (signal.aborted) throw aborted(signal);
  if (result.spawnFailed) throw await spawnFailure("but", cwd);
  if (result.overflowed) {
    throw new CommandFailedError(`but ${args[0] ?? "command"} output was too large.`);
  }
  const payload = parseJson(result.stdout);
  const failure = structuredError(payload);
  if (failure) throw new CommandFailedError(plainly(failure.message));
  if (result.code !== 0) {
    throw new CommandFailedError(plainly(refusal(result.stderr) || `but ${args[0] ?? ""} failed.`));
  }
  return { payload, stderr: result.stderr };
}

/**
 * Configured SSH commands can be wrappers or PuTTY, and must retain Git's
 * own precedence and arguments. Use stock SSH's noninteractive mode only
 * when the network command has no custom SSH configuration.
 */
async function applySshFallback(
  cwd: string,
  gitPrefix: readonly string[],
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  if (environment["GIT_SSH_COMMAND"] === undefined && environment["GIT_SSH"] === undefined) {
    const configured = await run(
      "git",
      [...gitPrefix, "config", "--get", "core.sshCommand"],
      cwd,
      signal,
      { env: environment, own: false },
    );
    if (configured.code === 1) environment["GIT_SSH_COMMAND"] = "ssh -oBatchMode=yes";
  }
  return environment;
}

async function networkEnvironment(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  const commandIndex = subcommandIndex(args);
  if (NETWORK_COMMANDS.has(args[commandIndex] ?? "")) {
    return applySshFallback(cwd, args.slice(0, commandIndex), signal, environment);
  }
  return environment;
}

async function butNetworkEnvironment(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  environment: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  if (BUT_NETWORK_COMMANDS.has(args[0] ?? "")) {
    return applySshFallback(cwd, [], signal, environment);
  }
  return environment;
}

/** Git plumbing such as diff and merge-tree uses exit 1 for a meaningful result. */
export async function runGitCommand(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  options: RunOptions = {},
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  const readOnly = isReadOnlyGitCommand(args);
  const subcommand = args[subcommandIndex(args)] ?? "";
  const pooled = readOnly || subcommand === "status";
  const releaseSlot = pooled ? await readPool.acquire(signal) : () => {};
  try {
    const env = await networkEnvironment(cwd, args, signal, { ...process.env, ...options.env });
    const timeoutMs =
      options.timeoutMs ?? (NETWORK_COMMANDS.has(subcommand) ? NETWORK_TIMEOUT_MS : undefined);
    const own = options.own ?? !readOnly;
    const result = await run("git", args, cwd, signal, { ...options, own, env, timeoutMs });
    if (signal.aborted) throw aborted(signal);
    if (result.spawnFailed) throw await spawnFailure("git", cwd);
    // History is read a page at a time, so only a diff grows this large.
    if (result.overflowed) throw new CommandFailedError("This diff is too large to show.");
    return result;
  } finally {
    releaseSlot();
  }
}

export async function runGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  options: RunOptions = {},
): Promise<string> {
  const result = await runGitCommand(cwd, args, signal, options);
  if (result.code !== 0) {
    throw new CommandFailedError(firstLine(result.stderr) || "git failed.");
  }
  return result.stdout;
}

/** stdout trimmed, or null when git answers "no" with exit 1 (an absent ref or setting). */
export async function optionalGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
): Promise<string | null> {
  const result = await runGitCommand(cwd, args, signal);
  if (result.code === 0) return result.stdout.trim() || null;
  if (result.code === 1) return null;
  throw new CommandFailedError(result.stderr.trim() || "Git could not read this repository.");
}
