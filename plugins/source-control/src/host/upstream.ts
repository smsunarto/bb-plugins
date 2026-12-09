/**
 * What git can tell about a branch and its remote that `but status` cannot.
 * Ported from `plugins/gitbutler/src/host/upstream.ts`.
 */
import { runGit } from "./cli.ts";
import { configValues, defaultRemote, REMOTE_URLS, remotesOf } from "./config.ts";
import { cachedGraph } from "./graph-cache.ts";
import type { ButBoard, ButBranch } from "./parse.ts";
import { runLimited } from "./pool.ts";

const BRANCH_CONCURRENCY = 8;
/** Cap `--cherry-mark` diffing on hugely diverged branches so one branch cannot stall the host. */
const MAX_CHERRY_MARK_COMMITS = 300;

export type TrackingRefInfo = {
  ref: string;
  localSha: string;
  remoteSha: string;
};

export type ProjectRemotes = Awaited<ReturnType<typeof projectRemotes>>;

/** Cheap graph-only ahead/behind counts for two commits (or refs), cached by immutable SHAs. */
export async function aheadBehindCommits(
  cwd: string,
  commonDir: string,
  left: string,
  right: string,
  signal: AbortSignal,
): Promise<[number, number]> {
  if (left === right) return [0, 0];
  return cachedGraph(commonDir, "aheadBehind", [left, right], async () => {
    const output = await runGit(
      cwd,
      ["rev-list", "--left-right", "--count", `${left}...${right}`, "--"],
      signal,
    );
    const [ahead = 0, behind = 0] = output.trim().split(/\s+/).map(Number);
    return [ahead || 0, behind || 0] as [number, number];
  });
}

/**
 * Splits a branch and its remote into unmatched local and remote commits.
 * Skips `--cherry-mark` completely whenever `ahead === 0 || behind === 0`,
 * caches results by immutable commit SHAs, and bounds hugely diverged branches.
 */
export async function compareCommitSides(
  cwd: string,
  commonDir: string,
  left: string,
  right: string,
  counts: readonly [number, number],
  signal: AbortSignal,
): Promise<Sides> {
  const [ahead, behind] = counts;
  if (behind === 0) return { local: ahead, remote: 0 };
  if (ahead === 0) return { local: 0, remote: behind };
  return cachedGraph(commonDir, "cherryMark", [left, right], async () => {
    const bounded = ahead + behind > MAX_CHERRY_MARK_COMMITS;
    const args = [
      "rev-list",
      "--left-right",
      "--cherry-mark",
      ...(bounded ? [`--max-count=${MAX_CHERRY_MARK_COMMITS}`] : []),
      `${left}...${right}`,
      "--",
    ];
    const output = await runGit(cwd, args, signal);
    const parsed = countSidesDetail(output);
    if (!bounded || parsed.total < MAX_CHERRY_MARK_COMMITS) {
      return { local: parsed.local, remote: parsed.remote };
    }
    // Truncated: treat uninspected commits conservatively so no real upstream commit is hidden.
    return {
      local: Math.max(parsed.local, ahead - parsed.equivalents),
      remote: Math.max(parsed.remote, behind - parsed.equivalents),
    };
  });
}

/**
 * Computes ahead/behind counts and (for branches with upstream commits) cherry-marked
 * sides in one bounded pass per branch, reusing already-resolved commit SHAs.
 */
export async function compareBranches(
  cwd: string,
  commonDir: string,
  workspace: ButBoard,
  signal: AbortSignal,
  tracking: ReadonlyMap<string, TrackingRefInfo>,
): Promise<{ board: ButBoard; counts: Map<string, [number, number]> }> {
  const branches = workspace.stacks.flatMap((stack) => stack.branches);
  const counts = new Map<string, [number, number]>();
  const sides = new Map<string, Sides>();
  await runLimited(branches, BRANCH_CONCURRENCY, async (branch) => {
    const info = tracking.get(branch.name);
    if (info === undefined) {
      counts.set(branch.name, [0, 0]);
      return;
    }
    const pair = await aheadBehindCommits(
      cwd,
      commonDir,
      info.localSha,
      info.remoteSha,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    if (pair === null) {
      counts.set(branch.name, [0, 0]);
      return;
    }
    counts.set(branch.name, pair);
    if (branch.upstreamCommits.length === 0) return;
    const compared = await compareCommitSides(
      cwd,
      commonDir,
      info.localSha,
      info.remoteSha,
      pair,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    if (compared !== null) sides.set(branch.name, compared);
  });
  const board: ButBoard =
    sides.size === 0
      ? workspace
      : {
          ...workspace,
          stacks: workspace.stacks.map((stack) => ({
            ...stack,
            branches: stack.branches.map((branch) => withSides(branch, sides.get(branch.name))),
          })),
        };
  return { board, counts };
}

/**
 * Splits each branch's upstream commits into the ones it lacks and the old
 * copies of its own work.
 *
 * `but status` reports a branch that is only behind its remote as needing a
 * force push, the same as one that has truly diverged. A force push there
 * deletes every remote commit and sends nothing, so the reader has to know
 * which it is. And after a rebase the remote still holds the pre-rebase
 * copies of the branch's commits: they list as upstream, but replacing them
 * loses nothing, and pulling them would replay the branch onto itself.
 */
export async function compareWithRemotes(
  cwd: string,
  workspace: ButBoard,
  signal: AbortSignal,
  known?: ReadonlyMap<string, string>,
  commonDir = "",
): Promise<ButBoard> {
  const behind = workspace.stacks
    .flatMap((stack) => stack.branches)
    .filter((branch) => branch.upstreamCommits.length > 0);
  if (behind.length === 0) return workspace;
  const details = known
    ? null
    : await trackingRefDetails(
        cwd,
        behind.map((branch) => branch.name),
        signal,
      );
  const sides = new Map<string, Sides>();
  await runLimited(behind, BRANCH_CONCURRENCY, async (branch) => {
    const info = details?.get(branch.name);
    const left = info?.localSha ?? `refs/heads/${branch.name}`;
    const right = info?.remoteSha ?? known?.get(branch.name);
    if (right === undefined) return;
    const pair = await aheadBehindCommits(cwd, commonDir, left, right, signal).catch(
      (error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      },
    );
    if (pair === null) return;
    const compared = await compareCommitSides(cwd, commonDir, left, right, pair, signal).catch(
      (error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      },
    );
    if (compared !== null) sides.set(branch.name, compared);
  });
  return {
    ...workspace,
    stacks: workspace.stacks.map((stack) => ({
      ...stack,
      branches: stack.branches.map((branch) => withSides(branch, sides.get(branch.name))),
    })),
  };
}

function parseLocalHeads(output: string): Map<string, { upstream: string; sha: string }> {
  const localOf = new Map<string, { upstream: string; sha: string }>();
  for (const line of output.split("\n")) {
    const [ref = "", upstream = "", sha = ""] = line.split("\0");
    if (ref !== "") localOf.set(ref, { upstream, sha });
  }
  return localOf;
}

function parseRemoteHeads(output: string): Map<string, string> {
  const existing = new Map<string, string>();
  for (const line of output.split("\n")) {
    const [ref = "", sha = ""] = line.split("\0");
    if (ref !== "" && sha !== "") existing.set(ref, sha);
  }
  return existing;
}

function wantedRemoteRef(name: string, configured: string, pushRemote: string | undefined): string {
  // An upstream naming another branch is where the branch was cut from, never its remote.
  if (splitRemoteRef(configured)?.name === name) return configured;
  return pushRemote ? `refs/remotes/${pushRemote}/${name}` : "";
}

/**
 * Each branch's remote-tracking ref and both local/remote commit SHAs in two
 * `for-each-ref` calls (reusing `project` config when already read).
 */
export async function trackingRefDetails(
  cwd: string,
  names: readonly string[],
  signal: AbortSignal,
  project?: ProjectRemotes,
): Promise<Map<string, TrackingRefInfo>> {
  const tracking = new Map<string, TrackingRefInfo>();
  if (names.length === 0) return tracking;
  const [resolvedProject, upstreams] = await Promise.all([
    project ? Promise.resolve(project) : projectRemotes(cwd, signal),
    runGit(
      cwd,
      [
        "for-each-ref",
        "--format=%(refname)%00%(upstream)%00%(objectname)",
        ...names.map((name) => `refs/heads/${name}`),
      ],
      signal,
    ),
  ]);
  // A pattern also matches refs below it, so only exact names count.
  const localOf = parseLocalHeads(upstreams);
  const wanted = new Map<string, { ref: string; localSha: string }>();
  for (const name of names) {
    const entry = localOf.get(`refs/heads/${name}`);
    if (!entry?.sha) continue;
    const ref = wantedRemoteRef(name, entry.upstream, resolvedProject.pushRemote);
    if (ref.startsWith("refs/remotes/")) wanted.set(name, { ref, localSha: entry.sha });
  }
  if (wanted.size === 0) return tracking;
  const remoteOutput = await runGit(
    cwd,
    [
      "for-each-ref",
      "--format=%(refname)%00%(objectname)",
      ...[...wanted.values()].map((entry) => entry.ref),
    ],
    signal,
  );
  const existing = parseRemoteHeads(remoteOutput);
  for (const [name, { ref, localSha }] of wanted) {
    const remoteSha = existing.get(ref);
    if (remoteSha !== undefined) tracking.set(name, { ref, localSha, remoteSha });
  }
  return tracking;
}

/**
 * Each branch's remote-tracking ref: the upstream git has configured for
 * the branch when it has the branch's own name, else the branch on the
 * project's push remote. A branch with neither, or whose ref does not exist, is left out:
 * guessing a remote could compare against the wrong one and hide its commits.
 */
export async function trackingRefs(
  cwd: string,
  names: readonly string[],
  signal: AbortSignal,
  project?: ProjectRemotes,
): Promise<Map<string, string>> {
  const details = await trackingRefDetails(cwd, names, signal, project);
  return new Map([...details].map(([name, info]) => [name, info.ref]));
}

/** `refs/remotes/origin/scott/x` as its remote `origin` and branch `scott/x`; null for any other ref. */
export function splitRemoteRef(
  ref: string | null | undefined,
): { remote: string; name: string } | null {
  const rest = ref?.startsWith("refs/remotes/") ? ref.slice("refs/remotes/".length) : null;
  const slash = rest?.indexOf("/") ?? -1;
  if (!rest || slash < 1 || slash === rest.length - 1) return null;
  return { remote: rest.slice(0, slash), name: rest.slice(slash + 1) };
}

/**
 * The project's remotes as GitButler pushes to them, from one `git config`
 * read: every remote with its URL; the remote its target branch tracks
 * (`targetRemote`); and the push remote: GitButler's own setting, else the
 * target's remote-tracking branch's remote, else `origin`, else the only
 * remote, else the remote the local target branch tracks. `but` 0.23
 * records its target as `refs/heads/<name>`, which names no remote, so
 * `origin`, the clone's own remote, stands in before it. Whether `origin` is
 * a fork is GitHub's to say (fork.ts), never this order's.
 */
export async function projectRemotes(cwd: string, signal: AbortSignal) {
  const values = await configValues(
    cwd,
    `^(gitbutler\\.project\\.(pushremote|targetref)|${REMOTE_URLS}|branch\\..+\\.remote)$`,
    signal,
  ).catch(() => new Map<string, string>());
  const remotes = remotesOf(values);
  const known = (name: string | undefined) => (name && remotes.has(name) ? name : undefined);
  const targetRef = values.get("gitbutler.project.targetref") ?? "";
  const configuredPushRemote = values.get("gitbutler.project.pushremote") || undefined;
  const tracking = /^refs\/remotes\/([^/]+)\//.exec(targetRef)?.[1];
  const local = /^refs\/heads\/(.+)$/.exec(targetRef)?.[1];
  const targetRemote = known(
    tracking ?? (local ? values.get(`branch.${local}.remote`) : undefined),
  );
  const pushRemote =
    configuredPushRemote || tracking || defaultRemote(remotes.keys()) || targetRemote;
  return {
    remotes,
    targetRemote,
    pushRemote: pushRemote || undefined,
    targetRef,
    configuredPushRemote,
  };
}

/** The remote GitButler pushes to, as `projectRemotes` has it. */
export async function projectPushRemote(
  cwd: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  return (await projectRemotes(cwd, signal)).pushRemote;
}

/** Commits only the local branch has, and only the remote has, equivalents aside. */
export type Sides = { local: number; remote: number };

function countSidesDetail(output: string): {
  local: number;
  remote: number;
  equivalents: number;
  total: number;
} {
  let local = 0;
  let remote = 0;
  let equivalents = 0;
  let total = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("<")) {
      local += 1;
      total += 1;
    } else if (line.startsWith(">")) {
      remote += 1;
      total += 1;
    } else if (line.startsWith("=")) {
      equivalents += 1;
      total += 1;
    }
  }
  return { local, remote, equivalents, total };
}

/** `rev-list --left-right --cherry-mark`: `<` local, `>` remote, `=` on both in some form. */
export function countSides(output: string): Sides {
  const { local, remote } = countSidesDetail(output);
  return { local, remote };
}

/**
 * A branch with nothing of its own on top of new remote commits is behind:
 * Pull is its only useful action, so it has nothing to push. One whose
 * remote holds only copies of its commits keeps its force push, and nothing
 * upstream is new.
 */
export function withSides(branch: ButBranch, sides: Sides | undefined): ButBranch {
  if (sides === undefined) return branch;
  const newUpstream = Math.min(sides.remote, branch.upstreamCommits.length);
  if (branch.status === "diverged" && sides.local === 0 && newUpstream > 0) {
    return { ...branch, status: "behind", push: "none", newUpstream };
  }
  return { ...branch, newUpstream };
}

/**
 * The upstream commits a GitButler push would delete: those of this branch
 * and every branch below it in its stack, since `but push` forces them all,
 * where the remote holds commits the branch has no copy of. Ported from
 * `plugins/gitbutler/src/shared/upstream-loss.ts`.
 */
export function upstreamLoss(pushedWith: readonly ButBranch[]): string[] {
  return pushedWith
    .filter((entry) => entry.newUpstream > 0)
    .flatMap((entry) => entry.upstreamCommits.map((commit) => commit.commitId));
}
