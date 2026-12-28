import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

/** A base that went from one commit to another under a review head. All full SHAs. */
export type BaseMove = { from: string; to: string; head: string };
/** `clean`: the base only gained commits, and the head merges into it without conflicts. */
export type BaseMoveResult = "clean" | "conflict" | "rewritten";

const SCRATCH = "captain-base-";
/** Far past any caller's deadline, so an older scratch repository belongs to a killed process. */
const LEFTOVER_MS = 10 * 60_000;
const MAX_OUTPUT = 64 * 1024 * 1024;

/**
 * The server's environment without `GIT_*`, which could point git at another repository, and
 * without the machine's git config, where a merge driver or a rewritten URL could change the answer.
 */
function gitEnv() {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")),
  );
  return {
    ...env,
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * Run git and return its exit code, for commands whose codes 0 and 1 both answer the question.
 * On abort it ends the whole process group and waits for it, so no child still writes afterwards.
 */
async function git(args: readonly string[], signal: AbortSignal) {
  if (signal.aborted) throw new Error("git timed out");
  const child = spawn("git", args, {
    detached: true,
    env: gitEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const kill = () => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The group already ended.
    }
  };
  signal.addEventListener("abort", kill, { once: true });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    stdout += text;
    if (stdout.length > MAX_OUTPUT) kill();
  });
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    stderr = (stderr + text).slice(-4096);
  });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject).once("close", resolve);
    });
    if (signal.aborted) throw new Error("git timed out");
    if (code !== 0 && code !== 1)
      throw new Error(stderr.trim().split("\n").at(-1) || "git failed: " + args.at(-1));
    return { code, stdout };
  } finally {
    signal.removeEventListener("abort", kill);
  }
}

async function removeLeftovers() {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(SCRATCH)) continue;
    const dir = join(tmpdir(), name);
    const at = await stat(dir).catch(() => null);
    if (at && Date.now() - at.mtimeMs > LEFTOVER_MS)
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Read a move in a bare scratch repository that `fill` gives the commits, then delete it. */
async function readMove(
  { from, to, head }: BaseMove,
  signal: AbortSignal,
  fill: (dir: string, run: (...args: string[]) => Promise<void>) => Promise<void>,
): Promise<BaseMoveResult> {
  await removeLeftovers();
  const dir = await mkdtemp(join(tmpdir(), SCRATCH));
  const config = [
    // Sign in as gh does for every other read. The merge may fetch file contents, so it needs this too.
    "credential.helper=!gh auth git-credential",
    "core.attributesFile=" + devNull,
    // A background cleanup would outlive the command that started it.
    "gc.auto=0",
    "maintenance.auto=false",
  ].flatMap((entry) => ["-c", entry]);
  const inDir = (args: string[]) => git(["--git-dir=" + dir, ...config, ...args], signal);
  const run = async (...args: string[]) => {
    if ((await inDir(args)).code !== 0) throw new Error("git failed: " + args[0]);
  };
  try {
    await run("init", "--quiet", "--bare", "--template=");
    await fill(dir, run);
    if ((await inDir(["merge-base", "--is-ancestor", from, to])).code === 1) return "rewritten";
    const merge = await inDir([
      "merge-tree",
      "--write-tree",
      "--name-only",
      "--no-messages",
      to,
      head,
    ]);
    if (merge.code === 0) return "clean";
    // Git also exits 1 for a commit it cannot read. Only a conflict prints the merged tree first.
    if (/^[0-9a-f]{40,64}\n/u.test(merge.stdout)) return "conflict";
    throw new Error("git could not merge " + head + " into " + to);
  } finally {
    // The answer or error above matters more; the next read removes what stays behind.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/**
 * Read a move in a checkout that already has the commits. Only its objects are borrowed: its
 * config and attributes could name a merge driver that hides a conflict.
 */
export async function readLocalBaseMove(path: string, move: BaseMove, signal: AbortSignal) {
  const at = ["-C", path, "rev-parse", "--path-format=absolute", "--git-path", "objects"];
  const { code, stdout } = await git(at, signal);
  if (code !== 0) throw new Error("no git checkout at " + path);
  return readMove(move, signal, (dir) =>
    writeFile(join(dir, "objects", "info", "alternates"), stdout),
  );
}

/**
 * Read a move from a remote, with commits and trees only. GitHub's own `mergeable` cannot answer
 * this: it can keep describing an older base after the branch has moved.
 */
export const readRemoteBaseMove = (url: string, move: BaseMove, signal: AbortSignal) =>
  readMove(move, signal, async (_, run) => {
    const { from, to, head } = move;
    await run("remote", "add", "origin", url);
    await run("fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", from, to, head);
  });
