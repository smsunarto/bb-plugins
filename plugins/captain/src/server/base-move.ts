import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** A base that went from one commit to another under a review head. All full SHAs. */
export type BaseMove = { from: string; to: string; head: string };
/** `clean`: the base only gained commits, and the head merges into it without conflicts. */
export type BaseMoveResult = "clean" | "conflict" | "rewritten";

/** Run git and return its exit code, for commands whose codes 0 and 1 both answer the question. */
async function git(args: readonly string[], signal: AbortSignal) {
  try {
    const { stdout } = await promisify(execFile)("git", args, {
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: 0, stdout };
  } catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout?: string; stderr?: string };
    if (code === 1) return { code, stdout: stdout ?? "" };
    if (signal.aborted) throw new Error("git timed out", { cause: error });
    const last = stderr?.trim().split("\n").at(-1);
    throw new Error(last || "git failed", { cause: error });
  }
}

async function readMove(
  repo: readonly string[],
  { from, to, head }: BaseMove,
  signal: AbortSignal,
): Promise<BaseMoveResult> {
  const ancestor = await git([...repo, "merge-base", "--is-ancestor", from, to], signal);
  if (ancestor.code === 1) return "rewritten";
  const merge = await git([...repo, "merge-tree", "--write-tree", to, head], signal);
  if (merge.code === 0) return "clean";
  // Git also exits 1 for a commit it cannot read. Only a conflict prints the merged tree first.
  if (/^[0-9a-f]{40,64}\n/u.test(merge.stdout)) return "conflict";
  throw new Error("git could not merge " + head + " into " + to);
}

/** Read a move in a checkout that already has the commits. Refs and files stay untouched. */
export const readLocalBaseMove = (path: string, move: BaseMove, signal: AbortSignal) =>
  readMove(["-C", path], move, signal);

/**
 * Read a move from a remote, in a throwaway clone that holds commits and trees only. GitHub's own
 * `mergeable` cannot answer this: it can keep describing an older base after the branch has moved.
 */
export async function readRemoteBaseMove(url: string, move: BaseMove, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "captain-base-"));
  // Sign in as gh does for every other read. The merge may fetch file contents, so it needs this too.
  const repo = [
    "--git-dir=" + dir,
    "-c",
    "credential.helper=",
    "-c",
    "credential.helper=!gh auth git-credential",
  ];
  const run = async (...args: string[]) => {
    if ((await git([...repo, ...args], signal)).code !== 0)
      throw new Error("git failed: " + args[0]);
  };
  try {
    await run("init", "--quiet", "--bare");
    await run("remote", "add", "origin", url);
    const { from, to, head } = move;
    await run("fetch", "--quiet", "--no-tags", "--filter=blob:none", "origin", from, to, head);
    return await readMove(repo, move, signal);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
