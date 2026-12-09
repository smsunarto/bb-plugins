/**
 * The plain-git workspace provider's reads: a checkout with one branch
 * checked out, as one stack of one branch, and its patches. Ported from
 * `plugins/gitbutler/src/host/git-workspace.ts`.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_COMMITS,
  MAX_UNCOMMITTED,
  type Branch,
  type Commit,
  type FileChange,
  type PatchSource,
  type Target,
  type WorkspaceValue,
} from "../core/change.ts";
import { githubHome } from "../core/ids.ts";
import type { Checkout } from "./checkout.ts";
import { CommandFailedError, optionalGit, runGit } from "./cli.ts";
import {
  GIT_LOG_FORMAT,
  isoTime,
  parseGitLog,
  patchesFromGit,
  subjectOf,
  type PatchSet,
} from "./parse.ts";
import { configValues, defaultRemote, REMOTE_URLS, remotesOf } from "./config.ts";
import { findFork, type Fork, type ParentOf } from "./fork.ts";
import { cachedGraph, isCommitSha } from "./graph-cache.ts";
import { untrackedFilePatch } from "./untracked.ts";
import { aheadBehindCommits, compareCommitSides, splitRemoteRef } from "./upstream.ts";

export const MAX_PATCH_CHARS = 1_500_000;

export type GitRemoteBranch = { remote: string; name: string; ref: string; head: string };

/** What the plain-git writes need beyond the workspace value. */
export type GitDetails = {
  checkout: Checkout;
  target: GitRemoteBranch | null;
  tracking: GitRemoteBranch | null;
  pushRemote: string | null;
  configuredTracking: { remote: string; name: string } | null;
  upstream: Upstream;
  /** The branch's merge-base with the target. */
  base: string | null;
  status: GitFileStatus;
};

async function remoteBranch(
  cwd: string,
  ref: string | null,
  signal: AbortSignal,
): Promise<GitRemoteBranch | null> {
  const split = splitRemoteRef(ref);
  if (!ref || !split) return null;
  const head = await optionalGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    signal,
  );
  return head ? { ...split, ref, head } : null;
}

/** `text` as a literal in git's extended regular expressions. */
function literal(text: string): string {
  return text.replace(/[.^$*+?()[\]{}|\\]/g, "\\$&");
}

/**
 * Every setting the branch's remotes depend on, in one `git config` read:
 * its own push remote, remote, and merge ref, the default push remote,
 * GitButler's push remote, and the configured remotes with their URLs.
 */
async function remoteSettings(cwd: string, branch: string, signal: AbortSignal) {
  const own = `branch\\.${literal(branch)}\\.(pushremote|remote|merge)`;
  const values = await configValues(
    cwd,
    `^(${own}|${REMOTE_URLS}|remote\\.pushdefault|gitbutler\\.project\\.pushremote)$`,
    signal,
  );
  const value = (key: string) => values.get(key) || null;
  // A push remote of "." names this repository, never a remote to publish to.
  const pushTo = (key: string) => (value(key) === "." ? null : value(key));
  return {
    configuredPush: pushTo(`branch.${branch}.pushremote`),
    branchRemote: value(`branch.${branch}.remote`),
    branchMerge: value(`branch.${branch}.merge`),
    defaultPush: pushTo("remote.pushdefault"),
    projectPush: value("gitbutler.project.pushremote"),
    remotes: remotesOf(values),
  };
}

/** The ref git tracks the branch with, from its configured remote and merge ref. */
async function trackingRefOf(cwd: string, branch: string, signal: AbortSignal) {
  const tracked = await runGit(
    cwd,
    ["for-each-ref", "--format=%(refname)%00%(upstream)", `refs/heads/${branch}`],
    signal,
  );
  return (
    tracked
      .split("\n")
      .map((line) => line.split("\0"))
      .find(([name]) => name === `refs/heads/${branch}`)?.[1] || null
  );
}

/**
 * How a branch's upstream stands against publishing it under its own name
 * on its push remote, and so what a push must write first or after:
 * - `own`: it tracks its own name on a remote.
 * - `none`: no upstream yet; its first push sets one.
 * - `other`: it names another branch, as `git switch -c fix origin/main`
 *   records (where the branch was cut from, never where it publishes), or
 *   names no remote.
 * - `fork`: a fork's default branch, as the forge says (see fork.ts),
 *   tracking the upstream project's to pull from it. Its upstream stays, and
 *   `branch.<b>.pushRemote` sends git's push to the fork.
 */
export type Upstream = "own" | "none" | "other" | "fork";

type Settings = Awaited<ReturnType<typeof remoteSettings>>;

/**
 * The remote whose repository `origin` may be a fork of, before a write, or
 * null: the branch tracks its own name there, and nothing configured sends
 * git's push elsewhere. `findFork` asks GitHub only when that remote is not
 * `origin` and both are on GitHub.
 */
function forkQuestion(settings: Settings, branch: string): string | null {
  const remote = settings.branchRemote;
  const asks =
    settings.branchMerge === `refs/heads/${branch}` &&
    remote !== null &&
    remote !== "." &&
    !settings.configuredPush &&
    !settings.defaultPush;
  return asks ? remote : null;
}

/**
 * Where the branch publishes, from its settings and whether `origin` is a
 * fork of the remote it tracks (null when not, or nobody asked): its push
 * remote, and its upstream's remote when the upstream has the branch's own
 * name. An upstream naming another branch is never the branch's remote:
 * Source Control never publishes a branch onto another branch's name. Nor
 * is a fork's default branch's upstream, on the upstream project: it
 * publishes to `origin`, the fork. A push remote other than its upstream's
 * remote (`branch.<b>.pushRemote` or `remote.pushDefault`) is git's own
 * triangular push: it pulls from the upstream and publishes to that remote.
 */
function publication(settings: Settings, branch: string, fork: Fork | null) {
  const tracked = settings.branchMerge === `refs/heads/${branch}` ? settings.branchRemote : null;
  // `fork` was asked about the remote `tracked` names.
  const forkDefault = fork !== null && branch === fork.defaultBranch;
  const gitPush = settings.configuredPush || settings.defaultPush;
  const triangular = tracked !== null && gitPush !== null && gitPush !== tracked;
  const branchRemote = forkDefault || triangular ? null : tracked;
  const pushRemote = forkDefault
    ? "origin"
    : gitPush ||
      settings.projectPush ||
      (branchRemote !== "." ? branchRemote : null) ||
      defaultRemote(settings.remotes.keys());
  let upstream: Upstream = "other";
  if (settings.branchMerge === null) upstream = "none";
  else if (forkDefault) upstream = "fork";
  else if (tracked !== null) upstream = "own";
  return { branchRemote, pushRemote, upstream };
}

/** Whether `origin` is a fork of the remote the branch tracks, asking GitHub only when it may be. */
async function forkFor(
  settings: Settings,
  branch: string,
  parentOf: ParentOf | undefined,
  signal: AbortSignal,
): Promise<Fork | null> {
  if (!parentOf) return null;
  const upstream = forkQuestion(settings, branch);
  return upstream ? findFork(settings.remotes, upstream, parentOf, signal) : null;
}

/**
 * Whether `origin` is a fork of the remote `branch` tracks, as a write on
 * it would ask: GitHub is asked only when the answer can change where the
 * branch publishes.
 */
export async function branchFork(
  cwd: string,
  branch: string,
  parentOf: ParentOf,
  signal: AbortSignal,
): Promise<Fork | null> {
  return forkFor(await remoteSettings(cwd, branch, signal), branch, parentOf, signal);
}

/**
 * Where the branch publishes and how its upstream stands, from one `git
 * config` read, and the forge when the branch may be a fork's default branch.
 */
export async function publicationOf(
  cwd: string,
  branch: string,
  parentOf: ParentOf,
  signal: AbortSignal,
) {
  const settings = await remoteSettings(cwd, branch, signal);
  const fork = await forkFor(settings, branch, parentOf, signal);
  const { pushRemote, upstream } = publication(settings, branch, fork);
  return { pushRemote, upstream };
}

/** Resolves a remote's default target branch: its `HEAD`, else `main`, else `master`. */
async function resolveRemoteTarget(
  cwd: string,
  remote: string | null,
  signal: AbortSignal,
): Promise<GitRemoteBranch | null> {
  if (!remote) return null;
  const headRef = await optionalGit(
    cwd,
    ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`],
    signal,
  );
  const candidates = [
    ...(headRef ? [headRef] : []),
    `refs/remotes/${remote}/main`,
    `refs/remotes/${remote}/master`,
  ];
  const seen = new Set<string>();
  for (const ref of candidates) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    const branch = await remoteBranch(cwd, ref, signal);
    if (branch) return branch;
  }
  return null;
}

/**
 * The branch's remote, as git pushes and pulls it: the branch of the same
 * name on its configured upstream's remote, else on the push remote. The
 * target is the default branch of `origin` (or the only remote), from its
 * `refs/remotes/<remote>/HEAD`, falling back to `main` or `master`. A write
 * passes `parentOf` to learn whether the checkout is a fork; a read never
 * asks the forge.
 */
async function remotes(
  cwd: string,
  branch: string,
  parentOf: ParentOf | undefined,
  signal: AbortSignal,
) {
  const [settings, configuredRef] = await Promise.all([
    remoteSettings(cwd, branch, signal),
    trackingRefOf(cwd, branch, signal),
  ]);
  const home = defaultRemote(settings.remotes.keys());
  const [target, fork] = await Promise.all([
    resolveRemoteTarget(cwd, home, signal),
    forkFor(settings, branch, parentOf, signal),
  ]);
  const { branchRemote, pushRemote, upstream } = publication(settings, branch, fork);
  const trackingRef = branchRemote ? configuredRef : null;
  const tracking = await remoteBranch(
    cwd,
    trackingRef || (pushRemote ? `refs/remotes/${pushRemote}/${branch}` : null),
    signal,
  );
  const configuredTracking = branchRemote ? { remote: branchRemote, name: branch } : null;
  return { target, tracking, pushRemote, configuredTracking, upstream };
}

export type GitFileStatus = { changes: FileChange[]; conflicts: string[]; untracked: string[] };

function changeKind(code: string): FileChange["kind"] {
  if (code === "??" || code.includes("A")) return "added";
  if (code.includes("R")) return "renamed";
  if (code.includes("C")) return "copied";
  if (code.includes("D")) return "deleted";
  return "modified";
}

const CONFLICT_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

/** Porcelain v1 is stable, and -z writes paths literally (rename destination first). */
export function parseGitStatus(output: string): GitFileStatus {
  const changes: FileChange[] = [];
  const conflicts: string[] = [];
  const untracked: string[] = [];
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (field.length < 4) continue;
    const code = field.slice(0, 2);
    const path = field.slice(3);
    if (code === "!!") continue;
    if (CONFLICT_CODES.has(code)) conflicts.push(path);
    changes.push({ path, kind: changeKind(code) });
    if (code === "??") untracked.push(path);
    if (code.includes("R") || code.includes("C")) i++;
  }
  return { changes, conflicts, untracked };
}

export async function readGitStatus(cwd: string, signal: AbortSignal): Promise<GitFileStatus> {
  return parseGitStatus(
    await runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"], signal),
  );
}

function rangeShas(range: string): string[] | null {
  const dots = range.indexOf("..");
  if (dots === -1) return isCommitSha(range) ? ["", range] : null;
  if (range.includes("...")) return null;
  const left = range.slice(0, dots);
  const right = range.slice(dots + 2);
  return isCommitSha(left) && isCommitSha(right) ? [left, right] : null;
}

/** Up to `MAX_COMMITS` commits of `range`, newest first, as the shared model has them. */
export async function logCommits(
  cwd: string,
  range: string,
  signal: AbortSignal,
  commonDir = "",
): Promise<Commit[]> {
  const shas = commonDir !== "" ? rangeShas(range) : null;
  const load = async () => {
    const output = await runGit(
      cwd,
      [
        "log",
        "-z",
        "--no-show-signature",
        GIT_LOG_FORMAT,
        `--max-count=${MAX_COMMITS}`,
        range,
        "--",
      ],
      signal,
    );
    return parseGitLog(output).map((commit) => ({
      id: commit.commitId,
      subject: subjectOf(commit.message),
      createdAt: isoTime(commit.createdAt),
      conflicted: false,
    }));
  };
  return shas ? cachedGraph(commonDir, `log:${MAX_COMMITS}`, shas, load) : load();
}

export async function countCommits(
  cwd: string,
  range: string,
  signal: AbortSignal,
  options?: { commonDir?: string; maxCount?: number },
): Promise<number> {
  const commonDir = options?.commonDir ?? "";
  const maxCount = options?.maxCount;
  const shas = commonDir !== "" ? rangeShas(range) : null;
  const load = async () => {
    const args = [
      "rev-list",
      "--count",
      ...(maxCount !== undefined ? [`--max-count=${maxCount}`] : []),
      range,
      "--",
    ];
    return Number((await runGit(cwd, args, signal)).trim()) || 0;
  };
  return shas ? cachedGraph(commonDir, `count:${maxCount ?? "all"}`, shas, load) : load();
}

function nativeStatus(
  hasHead: boolean,
  conflicts: boolean,
  tracking: GitRemoteBranch | null,
  triangular: boolean,
  counts: readonly [number, number] | null,
): Branch["status"] {
  if (conflicts) return "conflicted";
  if (!hasHead) return "empty";
  if (triangular) return "unknown";
  if (!tracking) return "unpushed";
  if (counts?.[0] === 0 && counts?.[1] === 0) return "pushed";
  if (counts?.[0] === 0) return "behind";
  if (counts?.[1] === 0) return "ahead";
  return "diverged";
}

function nativePush(
  status: Branch["status"],
  hasHead: boolean,
  remote: string | null,
): Branch["push"] {
  if (!hasHead || !remote) return "none";
  if (status === "diverged") return "force";
  return status === "ahead" || status === "unpushed" ? "push" : "none";
}

/** The checkout as a write needs it; `parentOf`, given only by a push, lets it learn whether it is a fork. */
export async function readGitDetails(
  checkout: Checkout,
  signal: AbortSignal,
  parentOf?: ParentOf,
): Promise<GitDetails> {
  if (checkout.branch === null) throw new CommandFailedError("The checkout has no branch.");
  const { path, head, commonDir } = checkout;
  // Chain merge-base off remotes so it runs in parallel with the working-tree status scan.
  const [{ found, base }, status] = await Promise.all([
    remotes(path, checkout.branch, parentOf, signal).then(async (found) => ({
      found,
      base:
        head && found.target
          ? await cachedGraph(commonDir, "mergeBase", [head, found.target.head], () =>
              optionalGit(path, ["merge-base", head, found.target!.head], signal),
            )
          : null,
    })),
    readGitStatus(path, signal),
  ]);
  return { checkout, ...found, base, status };
}

/** When the repository last fetched, from `FETCH_HEAD`, which every fetch rewrites. */
export async function lastFetched(commonDir: string): Promise<string | null> {
  return stat(join(commonDir, "FETCH_HEAD")).then(
    (found) => found.mtime.toISOString(),
    () => null,
  );
}

async function readTarget(details: GitDetails, signal: AbortSignal): Promise<Target | null> {
  const { target, base, checkout } = details;
  if (!target) return null;
  const { commonDir } = checkout;
  const [behind, baseCommit, fetched] = await Promise.all([
    checkout.head
      ? countCommits(checkout.path, `${checkout.head}..${target.head}`, signal, { commonDir })
      : 0,
    base
      ? cachedGraph(commonDir, "subject", [base], () =>
          runGit(checkout.path, ["show", "-s", "--format=%B", base, "--"], signal).then(subjectOf),
        )
      : null,
    lastFetched(commonDir),
  ]);
  return {
    ref: `${target.remote}/${target.name}`,
    head: target.head,
    behind,
    base: base && baseCommit !== null ? { id: base, subject: baseCommit } : null,
    lastFetched: fetched,
  };
}

async function readTotalCommits(
  path: string,
  commonDir: string,
  own: string | null,
  base: string | null,
  loadedCount: number,
  signal: AbortSignal,
): Promise<number> {
  if (!own || loadedCount < MAX_COMMITS) return loadedCount;
  // When `base === null`, bound the count so we never walk the whole repository history.
  return countCommits(path, own, signal, {
    commonDir,
    ...(base === null ? { maxCount: MAX_COMMITS + 1 } : {}),
  });
}

async function readRemoteComparison(
  path: string,
  commonDir: string,
  head: string | null,
  tracking: GitRemoteBranch | null,
  counts: readonly [number, number] | null,
  signal: AbortSignal,
) {
  if (!head || !tracking || counts === null) {
    return { upstreamCommits: [] as Commit[], newUpstream: 0 };
  }
  const [upstreamCommits, sides] = await Promise.all([
    counts[1] > 0 ? logCommits(path, `${head}..${tracking.head}`, signal, commonDir) : [],
    compareCommitSides(path, commonDir, head, tracking.head, counts, signal),
  ]);
  return { upstreamCommits, newUpstream: sides.remote };
}

async function readBranch(details: GitDetails, signal: AbortSignal): Promise<Branch> {
  const { checkout, tracking, pushRemote, configuredTracking, base, status } = details;
  const { path, head, commonDir } = checkout;
  const own = head ? (base ? `${base}..${head}` : head) : null;
  const [commits, counts] = await Promise.all([
    own ? logCommits(path, own, signal, commonDir) : [],
    head && tracking ? aheadBehindCommits(path, commonDir, head, tracking.head, signal) : null,
  ]);
  const [total, remoteDiff] = await Promise.all([
    readTotalCommits(path, commonDir, own, base, commits.length, signal),
    readRemoteComparison(path, commonDir, head, tracking, counts, signal),
  ]);
  const triangular = Boolean(
    configuredTracking && pushRemote && configuredTracking.remote !== pushRemote,
  );
  const branchStatus = nativeStatus(
    head !== null,
    status.conflicts.length > 0,
    tracking,
    triangular,
    counts,
  );
  return {
    name: checkout.branch!,
    head,
    remote: tracking ? { ref: `${tracking.remote}/${tracking.name}`, name: tracking.name } : null,
    status: branchStatus,
    push: nativePush(branchStatus, head !== null, pushRemote),
    ahead: counts?.[0] ?? 0,
    behind: counts?.[1] ?? 0,
    newUpstream: remoteDiff.newUpstream,
    reviewId: null,
    commits,
    moreCommits: Math.max(0, total - commits.length),
    upstreamCommits: remoteDiff.upstreamCommits,
  };
}

/** Files sorted by path, so both providers list the same edits the same way. */
export function byPath(changes: readonly FileChange[]): FileChange[] {
  return [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export async function readGitWorkspace(
  checkout: Checkout,
  signal: AbortSignal,
): Promise<WorkspaceValue> {
  const details = await readGitDetails(checkout, signal);
  const [branch, target] = await Promise.all([
    readBranch(details, signal),
    readTarget(details, signal),
  ]);
  const changes = byPath(details.status.changes);
  return {
    provider: "git",
    path: checkout.path,
    commonDir: checkout.commonDir,
    checkedOut: branch.name,
    github: githubHome(checkout.remotes),
    uncommitted: changes.slice(0, MAX_UNCOMMITTED),
    moreUncommitted: Math.max(0, changes.length - MAX_UNCOMMITTED),
    conflicted: details.status.conflicts.slice(0, MAX_UNCOMMITTED),
    stacks: [{ key: branch.name, branches: [branch], assigned: [] }],
    target,
  };
}

export const DIFF_OPTIONS = [
  "-c",
  "core.quotePath=false",
  "--literal-pathspecs",
  "diff",
  "--no-color",
  "--no-ext-diff",
  "--src-prefix=a/",
  "--dst-prefix=b/",
  "--submodule=short",
  "-M",
];

/**
 * One commit's patches from git. The reader's git config can change the
 * headers the parser reads paths from, so they are pinned.
 */
export async function showCommit(
  cwd: string,
  commitId: string,
  signal: AbortSignal,
): Promise<PatchSet> {
  const output = await runGit(
    cwd,
    [
      "-c",
      "core.quotePath=false",
      "show",
      "--format=",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--submodule=short",
      "-M",
      "--diff-merges=first-parent",
      commitId,
      "--",
    ],
    signal,
  );
  return patchesFromGit(output, MAX_PATCH_CHARS);
}

/** Staged, unstaged, and untracked changes against HEAD, or one commit's. */
export async function readGitPatches(
  checkout: Checkout,
  source: PatchSource,
  signal: AbortSignal,
): Promise<PatchSet> {
  const cwd = checkout.path;
  if (source.kind === "commit") return showCommit(cwd, source.commitId, signal);
  const status = await readGitStatus(cwd, signal);
  const empty = checkout.head
    ? null
    : (await runGit(cwd, ["hash-object", "-t", "tree", "--stdin"], signal, { input: "" })).trim();
  const output = await runGit(cwd, [...DIFF_OPTIONS, checkout.head ?? empty!, "--"], signal);
  const parsed = patchesFromGit(output, MAX_PATCH_CHARS);
  const files = [...parsed.files];
  let budget = Math.max(
    0,
    MAX_PATCH_CHARS - files.reduce((sum, file) => sum + file.patch.length, 0),
  );
  let truncated = parsed.truncated;
  for (const path of status.untracked) {
    if (signal.aborted) break;
    const patch = await untrackedFilePatch(cwd, path, budget, MAX_PATCH_CHARS);
    if (!patch) continue;
    budget = Math.max(0, budget - patch.patch.length);
    truncated ||= patch.truncated;
    files.push(patch);
  }
  return { files, truncated };
}
