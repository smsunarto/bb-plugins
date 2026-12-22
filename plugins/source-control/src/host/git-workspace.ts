/**
 * The plain-git workspace provider's reads: a checkout with a checked-out
 * branch, any local ancestor branches between the target merge-base and HEAD
 * as one stack (top first), and its patches.
 */
import { createHash } from "node:crypto";
import { lstat, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  isInternalBranch,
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
import { type Checkout } from "./checkout.ts";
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
import { mapLimited, runLimited } from "./pool.ts";
import { untrackedFilePatch } from "./untracked.ts";
import { aheadBehindCommits, compareCommitSides, splitRemoteRef } from "./upstream.ts";

export const MAX_PATCH_CHARS = 1_500_000;
/** Cap the first-parent walk for stack inference so huge histories fall back cleanly. */
const MAX_STACK_COMMITS = 500;
const STACK_BRANCH_CONCURRENCY = 8;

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

function settingsFrom(
  values: ReadonlyMap<string, string>,
  remotes: Map<string, string>,
  branch: string,
) {
  const value = (key: string) => values.get(key) || null;
  // A push remote of "." names this repository, never a remote to publish to.
  const pushTo = (key: string) => (value(key) === "." ? null : value(key));
  return {
    configuredPush: pushTo(`branch.${branch}.pushremote`),
    branchRemote: value(`branch.${branch}.remote`),
    branchMerge: value(`branch.${branch}.merge`),
    defaultPush: pushTo("remote.pushdefault"),
    remotes,
  };
}

/**
 * Every setting the branch's remotes depend on, in one `git config` read:
 * its own push remote, remote, and merge ref, the default push remote,
 * and the configured remotes with their URLs.
 */
async function remoteSettings(cwd: string, branch: string, signal: AbortSignal) {
  const own = `branch\\.${literal(branch)}\\.(pushremote|remote|merge)`;
  const values = await configValues(cwd, `^(${own}|${REMOTE_URLS}|remote\\.pushdefault)$`, signal);
  return settingsFrom(values, remotesOf(values), branch);
}

/** Every branch's remote settings plus repository remotes in one `git config` read. */
async function repoRemoteSettings(cwd: string, signal: AbortSignal) {
  const values = await configValues(
    cwd,
    `^(branch\\..+\\.(pushremote|remote|merge)|${REMOTE_URLS}|remote\\.pushdefault)$`,
    signal,
  );
  const remotes = remotesOf(values);
  return {
    remotes,
    forBranch: (branch: string) => settingsFrom(values, remotes, branch),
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
export async function remotesForBranch(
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

export type GitFileStatus = {
  changes: FileChange[];
  conflicts: string[];
  untracked: string[];
  entries: Map<
    string,
    {
      kind: FileChange["kind"];
      working: boolean;
      mixed: boolean;
      index: string;
      previous: string | undefined;
    }
  >;
};

function changeKind(code: string): FileChange["kind"] {
  if (code === "??" || code.includes("A")) return "added";
  if (code.includes("R")) return "renamed";
  if (code.includes("C")) return "copied";
  if (code.includes("D")) return "deleted";
  return "modified";
}

// The path follows the fixed fields of ordinary, renamed/copied and unmerged records.
const STATUS_PATH_FIELD = { "1": 8, "2": 9, u: 10 } as const;

/** Porcelain v2 exposes staged blob and mode even when HEAD has not moved.
 * With -z rename destinations precede the original path in the next field. */
export function parseGitStatus(output: string): GitFileStatus {
  const conflicts: string[] = [];
  const entries: GitFileStatus["entries"] = new Map();
  const fields = output.split("\0");
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    const type = field[0];
    if (type === "?") {
      const path = field.slice(2);
      // git rm --cached can report both a staged deletion and an untracked
      // copy. Commit the deletion first, regardless of record order.
      if (!entries.has(path))
        entries.set(path, {
          kind: "added",
          working: true,
          mixed: false,
          index: "?",
          previous: undefined,
        });
      continue;
    }
    if (type !== "1" && type !== "2" && type !== "u") continue;
    const parts = field.split(" ");
    const code = parts[1]!;
    const start = STATUS_PATH_FIELD[type];
    const path = parts.slice(start).join(" ");
    const old = type === "2" ? fields[++i] : undefined;
    if (type === "u") conflicts.push(path);
    entries.set(path, {
      kind: changeKind(code),
      working: code[1] !== ".",
      mixed: !code.includes("."),
      previous: code.includes("R") ? old : undefined,
      index: parts.slice(0, start).join(" "),
    });
  }
  const changes: FileChange[] = [];
  const untracked: string[] = [];
  for (const [path, entry] of entries) {
    changes.push({ path, kind: entry.kind });
    if (entry.index === "?") untracked.push(path);
  }
  return { changes, conflicts, untracked, entries };
}

export async function readGitStatus(cwd: string, signal: AbortSignal): Promise<GitFileStatus> {
  return parseGitStatus(
    await runGit(cwd, ["status", "--porcelain=v2", "-z", "--untracked-files=all"], signal),
  );
}

/** Scope the revision to the displayed paths. File identity and nanosecond
 * timestamps avoid hashing entire worktree files on every status refresh. */
export async function commitRevision(
  cwd: string,
  status: GitFileStatus,
  paths: readonly string[],
  signal: AbortSignal,
) {
  const rows = await mapLimited(paths, 8, async (path) => {
    signal.throwIfAborted();
    const entry = status.entries.get(path);
    const metadata = [path, entry?.index, entry?.previous];
    try {
      const s = await lstat(join(cwd, path), { bigint: true });
      return [
        ...metadata,
        String(s.ino),
        String(s.mode),
        String(s.size),
        String(s.ctimeNs),
        String(s.mtimeNs),
      ];
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          "code" in error &&
          (error.code === "ENOENT" || error.code === "ENOTDIR")
        )
      )
        throw error;
      return metadata;
    }
  });
  return createHash("sha256").update(JSON.stringify(rows)).digest("hex");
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
    remotesForBranch(path, checkout.branch, parentOf, signal).then(async (found) => ({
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

type LocalBranchRef = { name: string; sha: string; upstream: string | null };

type BranchRemotePlan = {
  wantedRef: string | null;
  pushRemote: string | null;
  configuredTracking: { remote: string; name: string } | null;
};

type BranchRemoteResolved = {
  tracking: GitRemoteBranch | null;
  pushRemote: string | null;
  configuredTracking: { remote: string; name: string } | null;
};

type StackCandidate = {
  name: string;
  sha: string;
  hasRemote: boolean;
  remoteMatchesSha: boolean;
  checkedOutElsewhere: boolean;
};

type StackSlice = {
  name: string;
  head: string | null;
  lowerBase: string | null;
  emptyOnStack: boolean;
};

/** Every non-internal local branch with its commit SHA and configured upstream ref. */
async function readLocalBranchRefs(
  cwd: string,
  signal: AbortSignal,
): Promise<Map<string, LocalBranchRef>> {
  const output = await runGit(
    cwd,
    ["for-each-ref", "--format=%(refname)%00%(objectname)%00%(upstream)", "refs/heads/"],
    signal,
  );
  const refs = new Map<string, LocalBranchRef>();
  for (const line of output.split("\n")) {
    if (line === "") continue;
    const [ref = "", sha = "", upstream = ""] = line.split("\0");
    if (
      !ref.startsWith("refs/heads/") ||
      sha === "" ||
      isInternalBranch(ref.slice("refs/heads/".length))
    )
      continue;
    const name = ref.slice("refs/heads/".length);
    refs.set(name, { name, sha, upstream: upstream || null });
  }
  return refs;
}

/** First-parent commits strictly between `base` and `head`, newest first, capped at `MAX_STACK_COMMITS + 1`. */
async function readFirstParentSpine(
  cwd: string,
  commonDir: string,
  base: string,
  head: string,
  signal: AbortSignal,
): Promise<string[]> {
  if (base === head) return [];
  return cachedGraph(commonDir, `firstParent:${MAX_STACK_COMMITS}`, [base, head], async () => {
    const output = await runGit(
      cwd,
      [
        "rev-list",
        "--first-parent",
        `--max-count=${MAX_STACK_COMMITS + 1}`,
        `${base}..${head}`,
        "--",
      ],
      signal,
    );
    return output.split("\n").filter(Boolean);
  });
}

function planBranchRemote(
  name: string,
  repoConfig: Awaited<ReturnType<typeof repoRemoteSettings>>,
  localRefs: ReadonlyMap<string, LocalBranchRef>,
): BranchRemotePlan {
  const settings = repoConfig.forBranch(name);
  const { branchRemote, pushRemote } = publication(settings, name, null);
  const configuredRef = localRefs.get(name)?.upstream ?? null;
  const trackingRef = branchRemote ? configuredRef : null;
  const fallbackRef = pushRemote ? `refs/remotes/${pushRemote}/${name}` : null;
  return {
    wantedRef: trackingRef || fallbackRef,
    pushRemote,
    configuredTracking: branchRemote ? { remote: branchRemote, name } : null,
  };
}

async function readRefShas(
  cwd: string,
  refs: ReadonlySet<string>,
  signal: AbortSignal,
): Promise<Map<string, string>> {
  const existing = new Map<string, string>();
  if (refs.size === 0) return existing;
  const output = await runGit(
    cwd,
    ["for-each-ref", "--format=%(refname)%00%(objectname)", ...refs],
    signal,
  );
  for (const line of output.split("\n")) {
    const [ref = "", sha = ""] = line.split("\0");
    if (ref !== "" && sha !== "") existing.set(ref, sha);
  }
  return existing;
}

function trackingFromPlan(
  plan: BranchRemotePlan,
  existing: ReadonlyMap<string, string>,
): GitRemoteBranch | null {
  if (!plan.wantedRef) return null;
  const sha = existing.get(plan.wantedRef);
  if (!sha) return null;
  const split = splitRemoteRef(plan.wantedRef);
  return split ? { ...split, ref: plan.wantedRef, head: sha } : null;
}

/** Resolves all `names`' remote-tracking refs and SHAs in one `for-each-ref` call. */
async function resolveBranchesRemotes(
  cwd: string,
  names: readonly string[],
  repoConfig: Awaited<ReturnType<typeof repoRemoteSettings>>,
  localRefs: ReadonlyMap<string, LocalBranchRef>,
  signal: AbortSignal,
): Promise<Map<string, BranchRemoteResolved>> {
  const plans = new Map<string, BranchRemotePlan>();
  const wantedRefs = new Set<string>();
  for (const name of names) {
    const plan = planBranchRemote(name, repoConfig, localRefs);
    plans.set(name, plan);
    if (plan.wantedRef) wantedRefs.add(plan.wantedRef);
  }
  const existing = await readRefShas(cwd, wantedRefs, signal);
  const resolved = new Map<string, BranchRemoteResolved>();
  for (const [name, plan] of plans) {
    resolved.set(name, {
      tracking: trackingFromPlan(plan, existing),
      pushRemote: plan.pushRemote,
      configuredTracking: plan.configuredTracking,
    });
  }
  return resolved;
}

/** Local branch names checked out in any worktree other than `checkoutPath`. */
export async function readCheckedOutElsewhere(
  cwd: string,
  checkoutPath: string,
  signal: AbortSignal,
  onlyBranch?: string,
): Promise<Set<string>> {
  const output = await runGit(cwd, ["worktree", "list", "--porcelain", "-z"], signal);
  const entries: { path: string; branch: string }[] = [];
  for (const record of output.split("\0\0")) {
    if (record === "") continue;
    const fields = record.split("\0");
    const wtPath = fields.find((field) => field.startsWith("worktree "))?.slice(9);
    const ref = fields.find((field) => field.startsWith("branch "))?.slice(7);
    if (!wtPath || !ref?.startsWith("refs/heads/")) continue;
    if (onlyBranch && ref !== `refs/heads/${onlyBranch}`) continue;
    entries.push({ path: wtPath, branch: ref.slice("refs/heads/".length) });
  }
  const elsewhere = new Set<string>();
  await Promise.all(
    entries.map(async ({ path: wtPath, branch }) => {
      const real = await realpath(wtPath).catch(() => wtPath);
      if (real !== checkoutPath) elsewhere.add(branch);
    }),
  );
  return elsewhere;
}

/** Deterministic rank for co-located branches sharing a commit: published > exact remote tip > parked > name. */
function compareCandidates(a: StackCandidate, b: StackCandidate): number {
  if (a.hasRemote !== b.hasRemote) return a.hasRemote ? -1 : 1;
  if (a.remoteMatchesSha !== b.remoteMatchesSha) return a.remoteMatchesSha ? -1 : 1;
  if (a.checkedOutElsewhere !== b.checkedOutElsewhere) return a.checkedOutElsewhere ? 1 : -1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function bestCandidate(candidates: readonly StackCandidate[]): StackCandidate {
  return [...candidates].sort(compareCandidates)[0]!;
}

/**
 * Selects the linear branch stack along `spine` (newest first, `base..head`).
 * `checkedOut` always leads at index 0. A co-located branch at `HEAD` is emitted
 * underneath `checkedOut` only when `checkedOut` is unpushed and the co-located
 * branch has a remote-tracking ref (e.g., an empty review branch sitting on a
 * pushed stack tip, without letting an unpushed sibling or `git branch backup`
 * steal `checkedOut`'s commits).
 */
function selectStackSlices(
  checkedOut: string,
  head: string,
  base: string,
  spine: readonly string[],
  bySha: ReadonlyMap<string, readonly StackCandidate[]>,
  checkedOutHasRemote: boolean,
): StackSlice[] {
  const picked: { name: string; head: string }[] = [{ name: checkedOut, head }];
  for (let index = 0; index < spine.length; index++) {
    const sha = spine[index]!;
    const others = (bySha.get(sha) ?? []).filter((candidate) => candidate.name !== checkedOut);
    if (others.length === 0) continue;
    if (index === 0) {
      if (checkedOutHasRemote) continue;
      const published = others.filter((candidate) => candidate.hasRemote);
      if (published.length > 0) picked.push({ name: bestCandidate(published).name, head: sha });
      continue;
    }
    picked.push({ name: bestCandidate(others).name, head: sha });
  }
  return picked.map((entry, index) => {
    const next = picked[index + 1];
    const lowerBase = next ? next.head : base;
    return {
      name: entry.name,
      head: entry.head,
      lowerBase,
      emptyOnStack: next !== undefined && entry.head === next.head,
    };
  });
}

function needsWorktreeTieBreak(
  checkedOut: string,
  checkedOutHasRemote: boolean,
  spine: readonly string[],
  refsBySha: ReadonlyMap<string, readonly LocalBranchRef[]>,
  resolvedRemotes: ReadonlyMap<string, BranchRemoteResolved>,
): boolean {
  for (let index = 0; index < spine.length; index++) {
    const sha = spine[index]!;
    const others = (refsBySha.get(sha) ?? []).filter((ref) => ref.name !== checkedOut);
    if (index === 0) {
      if (checkedOutHasRemote) continue;
      const published = others.filter((ref) => resolvedRemotes.get(ref.name)?.tracking !== null);
      if (published.length > 1) return true;
      continue;
    }
    if (others.length > 1) return true;
  }
  return false;
}

async function readStackBranch(
  checkout: Checkout,
  slice: StackSlice,
  remoteInfo: BranchRemoteResolved,
  hasConflicts: boolean,
  signal: AbortSignal,
): Promise<Branch> {
  const { path, commonDir } = checkout;
  const { head, lowerBase, emptyOnStack } = slice;
  const { tracking, pushRemote, configuredTracking } = remoteInfo;
  const own = emptyOnStack ? null : head ? (lowerBase ? `${lowerBase}..${head}` : head) : null;
  const [commits, counts] = await Promise.all([
    own ? logCommits(path, own, signal, commonDir) : [],
    head && tracking ? aheadBehindCommits(path, commonDir, head, tracking.head, signal) : null,
  ]);
  const [total, remoteDiff] = await Promise.all([
    readTotalCommits(path, commonDir, own, lowerBase, commits.length, signal),
    readRemoteComparison(path, commonDir, head, tracking, counts, signal),
  ]);
  const triangular = Boolean(
    configuredTracking && pushRemote && configuredTracking.remote !== pushRemote,
  );
  const emptyUnpushed = emptyOnStack && !tracking && !hasConflicts;
  const branchStatus = emptyUnpushed
    ? "empty"
    : nativeStatus(head !== null, hasConflicts, tracking, triangular, counts);
  return {
    name: slice.name,
    head,
    remote: tracking ? { ref: `${tracking.remote}/${tracking.name}`, name: tracking.name } : null,
    status: branchStatus,
    push: emptyUnpushed ? "none" : nativePush(branchStatus, head !== null, pushRemote),
    ahead: counts?.[0] ?? 0,
    behind: counts?.[1] ?? 0,
    newUpstream: remoteDiff.newUpstream,
    reviewId: null,
    commits,
    moreCommits: Math.max(0, total - commits.length),
    upstreamCommits: remoteDiff.upstreamCommits,
  };
}

/** Files sorted by path, for stable rendering. */
export function byPath(changes: readonly FileChange[]): FileChange[] {
  return [...changes].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function resolveGitStack(
  checkout: Checkout,
  target: GitRemoteBranch | null,
  base: string | null,
  repoConfig: Awaited<ReturnType<typeof repoRemoteSettings>>,
  localRefs: ReadonlyMap<string, LocalBranchRef>,
  signal: AbortSignal,
): Promise<{ slices: StackSlice[]; resolvedRemotes: Map<string, BranchRemoteResolved> }> {
  const checkedOut = checkout.branch!;
  const singleSlice: StackSlice[] = [
    { name: checkedOut, head: checkout.head, lowerBase: base, emptyOnStack: false },
  ];
  const isDefault = target !== null && checkedOut === target.name;
  if (!checkout.head || !base || isDefault) {
    const resolvedRemotes = await resolveBranchesRemotes(
      checkout.path,
      [checkedOut],
      repoConfig,
      localRefs,
      signal,
    );
    return { slices: singleSlice, resolvedRemotes };
  }
  const spine = await readFirstParentSpine(
    checkout.path,
    checkout.commonDir,
    base,
    checkout.head,
    signal,
  );
  if (spine.length === 0 || spine.length > MAX_STACK_COMMITS) {
    const resolvedRemotes = await resolveBranchesRemotes(
      checkout.path,
      [checkedOut],
      repoConfig,
      localRefs,
      signal,
    );
    return { slices: singleSlice, resolvedRemotes };
  }
  const spineSet = new Set(spine);
  const refsBySha = new Map<string, LocalBranchRef[]>();
  const candidateNames = new Set<string>([checkedOut]);
  for (const ref of localRefs.values()) {
    if (!spineSet.has(ref.sha)) continue;
    const list = refsBySha.get(ref.sha);
    if (list) list.push(ref);
    else refsBySha.set(ref.sha, [ref]);
    candidateNames.add(ref.name);
  }
  const resolvedRemotes = await resolveBranchesRemotes(
    checkout.path,
    [...candidateNames],
    repoConfig,
    localRefs,
    signal,
  );
  if (candidateNames.size === 1) {
    return { slices: singleSlice, resolvedRemotes };
  }
  const checkedOutHasRemote = resolvedRemotes.get(checkedOut)?.tracking !== null;
  const elsewhere = needsWorktreeTieBreak(
    checkedOut,
    checkedOutHasRemote,
    spine,
    refsBySha,
    resolvedRemotes,
  )
    ? await readCheckedOutElsewhere(checkout.path, checkout.path, signal)
    : new Set<string>();
  const candidatesBySha = new Map<string, StackCandidate[]>();
  for (const [sha, refs] of refsBySha) {
    candidatesBySha.set(
      sha,
      refs.map((ref) => {
        const tracking = resolvedRemotes.get(ref.name)?.tracking ?? null;
        return {
          name: ref.name,
          sha: ref.sha,
          hasRemote: tracking !== null,
          remoteMatchesSha: tracking !== null && tracking.head === ref.sha,
          checkedOutElsewhere: elsewhere.has(ref.name),
        };
      }),
    );
  }
  const slices = selectStackSlices(
    checkedOut,
    checkout.head,
    base,
    spine,
    candidatesBySha,
    checkedOutHasRemote,
  );
  return { slices, resolvedRemotes };
}

export async function readGitWorkspace(
  checkout: Checkout,
  signal: AbortSignal,
): Promise<WorkspaceValue> {
  if (checkout.branch === null) throw new CommandFailedError("The checkout has no branch.");
  const { path, head, commonDir } = checkout;
  const [repoConfig, localRefs, status] = await Promise.all([
    repoRemoteSettings(path, signal),
    readLocalBranchRefs(path, signal),
    readGitStatus(path, signal),
  ]);
  const home = defaultRemote(repoConfig.remotes.keys());
  const targetBranch = await resolveRemoteTarget(path, home, signal);
  const base =
    head && targetBranch
      ? await cachedGraph(commonDir, "mergeBase", [head, targetBranch.head], () =>
          optionalGit(path, ["merge-base", head, targetBranch.head], signal),
        )
      : null;
  const [{ slices, resolvedRemotes }, target] = await Promise.all([
    resolveGitStack(checkout, targetBranch, base, repoConfig, localRefs, signal),
    readTarget(
      {
        checkout,
        target: targetBranch,
        tracking: null,
        pushRemote: null,
        configuredTracking: null,
        upstream: "none",
        base,
        status,
      },
      signal,
    ),
  ]);
  const branches = Array.from<Branch>({ length: slices.length });
  await runLimited(slices, STACK_BRANCH_CONCURRENCY, async (slice, index) => {
    branches[index] = await readStackBranch(
      checkout,
      slice,
      resolvedRemotes.get(slice.name) ?? {
        tracking: null,
        pushRemote: null,
        configuredTracking: null,
      },
      slice.name === checkout.branch && status.conflicts.length > 0,
      signal,
    );
  });
  const changes = byPath(status.changes);
  const uncommitted = changes.slice(0, MAX_UNCOMMITTED);
  return {
    provider: "git",
    path: checkout.path,
    commonDir: checkout.commonDir,
    checkedOut: checkout.branch,
    github: githubHome(checkout.remotes),
    uncommitted,
    ...(uncommitted.length
      ? {
          commitRevision: await commitRevision(
            path,
            status,
            uncommitted.map((c) => c.path),
            signal,
          ),
        }
      : {}),
    moreUncommitted: Math.max(0, changes.length - MAX_UNCOMMITTED),
    conflicted: status.conflicts.slice(0, MAX_UNCOMMITTED),
    stacks: [{ key: branches.at(-1)!.name, branches }],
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

/** A staged edit followed by restoring the worktree to HEAD has no
 * combined diff. Show the staged version the commit action will use. */
export function missingStagedPaths(
  status: GitFileStatus | undefined,
  shown: ReadonlySet<string>,
): string[] {
  if (!status || status.conflicts.length) return [];
  return [...status.entries].flatMap(([path, item]) =>
    item.mixed && !shown.has(path) ? [path] : [],
  );
}

export async function trackedPatches(
  cwd: string,
  revs: readonly string[],
  signal: AbortSignal,
  status?: GitFileStatus,
  paths?: readonly string[],
): Promise<PatchSet> {
  const output = await runGit(cwd, [...DIFF_OPTIONS, ...revs, "--", ...(paths ?? [])], signal);
  const parsed = patchesFromGit(output, MAX_PATCH_CHARS);
  if (parsed.truncated || !status) return parsed;
  const wanted = paths ? new Set(paths) : null;
  const missing = missingStagedPaths(status, new Set(parsed.files.map((file) => file.path))).filter(
    (path) => !wanted || wanted.has(path),
  );
  if (!missing.length) return parsed;
  const staged = await runGit(cwd, [...DIFF_OPTIONS, "--cached", "--", ...missing], signal);
  return patchesFromGit(output + staged, MAX_PATCH_CHARS);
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
  const parsed = await trackedPatches(cwd, [checkout.head ?? empty!], signal, status);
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
