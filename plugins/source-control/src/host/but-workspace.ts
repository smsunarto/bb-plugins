/**
 * The GitButler workspace provider's reads: `but status -u --json` mapped
 * into the same shape the plain-git provider reads, with git filling in what
 * `but` does not say (each branch's remote, and how far ahead and behind it
 * is). Ported from the workspace and patch reads in
 * `plugins/gitbutler/src/host/host.ts`.
 */
import {
  MAX_COMMITS,
  MAX_UNCOMMITTED,
  type Branch,
  type Commit,
  type PatchSource,
  type Target,
  type WorkspaceValue,
} from "../core/change.ts";
import { githubHome } from "../core/ids.ts";
import type { Checkout } from "./checkout.ts";
import { CommandFailedError, optionalGit, runBut } from "./cli.ts";
import { defaultRemote } from "./config.ts";
import { byPath, countCommits, lastFetched, MAX_PATCH_CHARS, showCommit } from "./git-workspace.ts";
import {
  isoTime,
  parseWorkspace,
  patchesFor,
  subjectOf,
  uncommittedKinds,
  type ButBoard,
  type ButBranch,
  type ButCommit,
  type PatchSet,
} from "./parse.ts";
import {
  compareBranches,
  projectRemotes,
  splitRemoteRef,
  trackingRefDetails,
  type ProjectRemotes,
  type TrackingRefInfo,
} from "./upstream.ts";

function commitOf(commit: ButCommit): Commit {
  return {
    id: commit.commitId,
    subject: subjectOf(commit.message),
    createdAt: isoTime(commit.createdAt),
    conflicted: commit.conflicted,
  };
}

/** `refs/remotes/origin/scott/x` as the ref `origin/scott/x` and the remote's name `scott/x`. */
function remoteOf(ref: string | undefined): Branch["remote"] {
  const split = splitRemoteRef(ref);
  return split ? { ref: `${split.remote}/${split.name}`, name: split.name } : null;
}

function branchOf(branch: ButBranch, remote: string | undefined, counts: [number, number]): Branch {
  return {
    name: branch.name,
    head: branch.commits[0]?.commitId ?? null,
    remote: remoteOf(remote),
    status: branch.status,
    push: branch.push,
    ahead: remote ? counts[0] : 0,
    behind: remote ? counts[1] : 0,
    newUpstream: branch.newUpstream,
    reviewId: branch.reviewId,
    commits: branch.commits.slice(0, MAX_COMMITS).map(commitOf),
    moreCommits: Math.max(0, branch.commits.length - MAX_COMMITS),
    upstreamCommits: branch.upstreamCommits.slice(0, MAX_COMMITS).map(commitOf),
  };
}

/**
 * The target's name, reusing already-read `projectRemotes` config (last-value-wins).
 * `but` 0.23 records it as `refs/heads/<name>` on the push remote, older versions as
 * `refs/remotes/<remote>/<name>`; without either, it falls back to the default remote's
 * `HEAD`, `main`, or `master`.
 */
async function targetRef(
  cwd: string,
  project: ProjectRemotes,
  signal: AbortSignal,
): Promise<{ ref: string; fullRef: string | null }> {
  const configured = project.targetRef;
  if (configured.startsWith("refs/remotes/")) {
    return { ref: configured.slice("refs/remotes/".length), fullRef: configured };
  }
  if (configured.startsWith("refs/heads/")) {
    const remote =
      project.configuredPushRemote ||
      project.targetRemote ||
      defaultRemote(project.remotes.keys()) ||
      "origin";
    const branch = configured.slice("refs/heads/".length);
    return { ref: `${remote}/${branch}`, fullRef: `refs/remotes/${remote}/${branch}` };
  }
  const home = defaultRemote(project.remotes.keys()) ?? "origin";
  const head = await optionalGit(cwd, ["symbolic-ref", "-q", `refs/remotes/${home}/HEAD`], signal);
  if (head?.startsWith("refs/remotes/")) {
    return { ref: head.slice("refs/remotes/".length), fullRef: head };
  }
  for (const name of ["main", "master"]) {
    const candidate = `refs/remotes/${home}/${name}`;
    const sha = await optionalGit(
      cwd,
      ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`],
      signal,
    );
    if (sha) return { ref: `${home}/${name}`, fullRef: candidate };
  }
  return { ref: "target", fullRef: null };
}

async function targetOf(
  checkout: Checkout,
  board: ButBoard,
  upstreamPresent: boolean,
  project: ProjectRemotes,
  signal: AbortSignal,
): Promise<Target | null> {
  const cwd = checkout.path;
  const base = board.base
    ? { id: board.base.commitId, subject: subjectOf(board.base.message) }
    : null;
  if (board.upstream) {
    const { ref } = await targetRef(cwd, project, signal);
    return {
      ref,
      head: board.upstream.latest?.commitId ?? null,
      behind: board.upstream.behind,
      base,
      lastFetched: isoTime(board.upstream.lastFetched),
    };
  }
  // `upstreamState: null` explicitly says there is no target; only compute via git when omitted.
  if (upstreamPresent) return null;
  const { ref, fullRef } = await targetRef(cwd, project, signal);
  if (!fullRef) return null;
  const head = await optionalGit(
    cwd,
    ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`],
    signal,
  );
  if (!head) return null;
  const [behind, fetched] = await Promise.all([
    board.base
      ? countCommits(cwd, `${board.base.commitId}..${head}`, signal, {
          commonDir: checkout.commonDir,
        })
      : 0,
    lastFetched(checkout.commonDir),
  ]);
  return { ref, head, behind, base, lastFetched: fetched };
}

/** The workspace `payload` (`but status --json`) describes, with git's comparison added. */
export async function workspaceFromStatus(
  checkout: Checkout,
  payload: unknown,
  signal: AbortSignal,
): Promise<WorkspaceValue> {
  const cwd = checkout.path;
  const parsed = parseWorkspace(payload);
  const upstreamPresent = hasUpstreamState(payload);
  const names = parsed.stacks.flatMap((stack) => stack.branches.map((branch) => branch.name));
  const project = await projectRemotes(cwd, signal);
  const tracking = await trackingRefDetails(cwd, names, signal, project).catch((error: unknown) => {
    if (signal.aborted) throw error;
    return new Map<string, TrackingRefInfo>();
  });
  const [{ board, counts }, target] = await Promise.all([
    compareBranches(cwd, checkout.commonDir, parsed, signal, tracking).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return { board: parsed, counts: new Map<string, [number, number]>() };
    }),
    targetOf(checkout, parsed, upstreamPresent, project, signal),
  ]);
  const unassigned = byPath(board.unassignedChanges);
  const assigned = board.stacks.map((stack) => byPath(stack.assignedChanges));
  const overflow = [unassigned, ...assigned].reduce(
    (sum, list) => sum + Math.max(0, list.length - MAX_UNCOMMITTED),
    0,
  );
  return {
    provider: "gitbutler",
    path: checkout.path,
    commonDir: checkout.commonDir,
    checkedOut: null,
    github: githubHome(checkout.remotes),
    uncommitted: unassigned.slice(0, MAX_UNCOMMITTED),
    moreUncommitted: overflow,
    conflicted: board.conflictedFiles.slice(0, MAX_UNCOMMITTED),
    stacks: board.stacks.map((stack, index) => ({
      key: stack.key,
      branches: stack.branches.map((branch) =>
        branchOf(branch, tracking.get(branch.name)?.ref, counts.get(branch.name) ?? [0, 0]),
      ),
      assigned: assigned[index]!.slice(0, MAX_UNCOMMITTED),
    })),
    target,
  };
}

/**
 * One call carries the whole workspace. Never falls back to `but status -u`
 * (which simulates per-branch merges and took 23 s on large repos); if an
 * older `but` omits `upstreamState`, `targetOf` computes it with cheap git calls.
 */
export async function readButWorkspace(
  checkout: Checkout,
  signal: AbortSignal,
): Promise<WorkspaceValue> {
  const payload = await runBut(checkout.path, ["status"], signal);
  return workspaceFromStatus(checkout, payload, signal);
}

function hasUpstreamState(payload: unknown): boolean {
  return typeof payload === "object" && payload !== null && "upstreamState" in payload;
}

export async function readButPatches(
  checkout: Checkout,
  source: PatchSource,
  signal: AbortSignal,
): Promise<PatchSet> {
  const cwd = checkout.path;
  if (source.kind === "uncommitted") {
    const [payload, status] = await Promise.all([
      runBut(cwd, ["diff"], signal),
      // Only the kinds come from here, so the diff still shows without them.
      runBut(cwd, ["status"], signal).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return null;
      }),
    ]);
    return patchesFor(payload, MAX_PATCH_CHARS, status ? uncommittedKinds(status) : undefined);
  }
  // `but diff` resolves only workspace commits. Any other commit is plain git.
  try {
    return patchesFor(await runBut(cwd, ["diff", source.commitId], signal), MAX_PATCH_CHARS);
  } catch (error) {
    if (signal.aborted || !(error instanceof CommandFailedError)) throw error;
  }
  return showCommit(cwd, source.commitId, signal);
}
