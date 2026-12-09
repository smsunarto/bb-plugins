/**
 * What a path is: not a checkout, or a checkout with its Git directories,
 * branch, head, and remotes. Ported from `readGitCheckout` and
 * `isGitButlerHead` in `plugins/gitbutler/src/host/git-workspace.ts`.
 */
import { realpath } from "node:fs/promises";
import { githubRepo } from "../core/ids.ts";
import { CommandFailedError, optionalGit, runGitCommand } from "./cli.ts";
import { configValues, REMOTE_URLS, remotesOf } from "./config.ts";
import { rememberCommonDir } from "./repository-state.ts";

export type Checkout = {
  /** The working tree's top level, real path. */
  path: string;
  /** This checkout's own Git directory: `.git`, or a linked worktree's. */
  gitDir: string;
  /** The Git directory every worktree of the repository shares. */
  commonDir: string;
  /** HEAD's symbolic ref, or null when detached. */
  ref: string | null;
  /** The checked-out branch's short name, or null when detached. */
  branch: string | null;
  /** HEAD's commit, or null on an unborn branch. */
  head: string | null;
  /** `remote.origin.url` and `remote.upstream.url` (plus a single non-origin GitHub remote when `origin` is absent). */
  remotes: { origin: string | null; upstream: string | null; single?: string | null };
  /** HEAD is one of GitButler's own, so `but` owns the workspace. */
  gitbutler: boolean;
};

/** Workspace, edit, and other internal heads belong to GitButler's lifecycle. */
export function isGitButlerHead(ref: string | null): boolean {
  return ref?.startsWith("refs/heads/gitbutler/") ?? false;
}

const NOT_A_WORKTREE =
  /not a git repository|must be run in a work tree|unable to read current working directory/i;

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line !== "") ?? ""
  );
}

/** The checkout at `cwd`, or null when it is no Git working tree (or no longer exists). */
export async function readCheckout(cwd: string, signal: AbortSignal): Promise<Checkout | null> {
  const start = await realpath(cwd).catch(() => null);
  if (start === null) return null;
  const located = await runGitCommand(
    start,
    ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"],
    signal,
  );
  if (located.code !== 0) {
    // Only non-repos, bare repos, and missing working dirs read as `not-git`; real errors surface.
    if (NOT_A_WORKTREE.test(located.stderr)) return null;
    throw new CommandFailedError(
      firstLine(located.stderr) || "Git could not read this repository.",
    );
  }
  const [top, gitDir, commonDir] = located.stdout.split("\n");
  if (!top || !gitDir || !commonDir) return null;
  const [path, own, common] = await Promise.all(
    [top, gitDir, commonDir].map((dir) => realpath(dir)),
  );
  rememberCommonDir(cwd, common!);
  rememberCommonDir(start, common!);
  rememberCommonDir(path!, common!);
  const [ref, head, remotes] = await Promise.all([
    optionalGit(path!, ["symbolic-ref", "-q", "HEAD"], signal),
    optionalGit(path!, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal),
    readRemotes(path!, signal),
  ]);
  return {
    path: path!,
    gitDir: own!,
    commonDir: common!,
    ref,
    branch: ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : null,
    head,
    remotes,
    gitbutler: isGitButlerHead(ref),
  };
}

async function readRemotes(path: string, signal: AbortSignal) {
  const values = await configValues(path, `^${REMOTE_URLS}$`, signal);
  const all = remotesOf(values);
  const origin = all.get("origin") || null;
  const upstream = all.get("upstream") || null;
  if (origin !== null) return { origin, upstream };
  const githubUrls = [...all.values()].filter((url) => githubRepo(url) !== null);
  const single = githubUrls.length === 1 ? githubUrls[0]! : null;
  return single !== null ? { origin, upstream, single } : { origin, upstream };
}

/**
 * Refuses when the checkout's branch, HEAD, or remotes moved since `before`,
 * so a write never acts on a checkout the reader did not see.
 */
export async function unchanged(
  before: Checkout,
  signal: AbortSignal,
  now?: Checkout | null,
): Promise<void> {
  const current = now ?? (await readCheckout(before.path, signal));
  if (
    !current ||
    current.ref !== before.ref ||
    current.head !== before.head ||
    current.remotes.origin !== before.remotes.origin ||
    current.remotes.single !== before.remotes.single ||
    current.commonDir !== before.commonDir
  ) {
    throw new CommandFailedError(
      "The checkout's branch, HEAD, or origin changed. Refresh before trying again.",
    );
  }
}
