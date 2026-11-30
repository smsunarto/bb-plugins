/**
 * What git can tell about a branch and its remote that `but status` cannot.
 * Ported from `plugins/gitbutler/src/host/upstream.ts`.
 */
import { runGit } from "./cli.ts";
import { configValues, defaultRemote, REMOTE_URLS, remotesOf } from "./config.ts";
import type { ButBoard, ButBranch } from "./parse.ts";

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
): Promise<ButBoard> {
  const behind = workspace.stacks
    .flatMap((stack) => stack.branches)
    .filter((branch) => branch.upstreamCommits.length > 0);
  if (behind.length === 0) return workspace;
  const tracking =
    known ??
    (await trackingRefs(
      cwd,
      behind.map((branch) => branch.name),
      signal,
    ));
  const sides = new Map<string, Sides>();
  await Promise.all(
    behind.map(async (branch) => {
      const remote = tracking.get(branch.name);
      if (remote === undefined) return;
      const output = await runGit(
        cwd,
        ["rev-list", "--left-right", "--cherry-mark", `refs/heads/${branch.name}...${remote}`],
        signal,
      ).catch(() => null);
      if (output !== null) sides.set(branch.name, countSides(output));
    }),
  );
  return {
    ...workspace,
    stacks: workspace.stacks.map((stack) => ({
      ...stack,
      branches: stack.branches.map((branch) => withSides(branch, sides.get(branch.name))),
    })),
  };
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
): Promise<Map<string, string>> {
  const tracking = new Map<string, string>();
  if (names.length === 0) return tracking;
  const [pushRemote, upstreams] = await Promise.all([
    projectPushRemote(cwd, signal),
    runGit(
      cwd,
      [
        "for-each-ref",
        "--format=%(refname)%00%(upstream)",
        ...names.map((name) => `refs/heads/${name}`),
      ],
      signal,
    ),
  ]);
  // A pattern also matches refs below it, so only exact names count.
  const upstreamOf = new Map(
    upstreams.split("\n").map((line) => {
      const [ref = "", upstream = ""] = line.split("\0");
      return [ref, upstream] as const;
    }),
  );
  const wanted = new Map<string, string>();
  for (const name of names) {
    const configured = upstreamOf.get(`refs/heads/${name}`) ?? "";
    // An upstream naming another branch is where the branch was cut from, never its remote.
    const own = splitRemoteRef(configured)?.name === name;
    const ref = (own ? configured : "") || (pushRemote ? `refs/remotes/${pushRemote}/${name}` : "");
    if (ref.startsWith("refs/remotes/")) wanted.set(name, ref);
  }
  if (wanted.size === 0) return tracking;
  const existing = new Set(
    (await runGit(cwd, ["for-each-ref", "--format=%(refname)", ...wanted.values()], signal)).split(
      "\n",
    ),
  );
  for (const [name, ref] of wanted) if (existing.has(ref)) tracking.set(name, ref);
  return tracking;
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
 * records its target as `refs/heads/<name>`, which names no remote. `but`
 * itself would take the local target's remote before `origin`; in a fork
 * that is the upstream project, so `origin` comes first here.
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
  const tracking = /^refs\/remotes\/([^/]+)\//.exec(targetRef)?.[1];
  const local = /^refs\/heads\/(.+)$/.exec(targetRef)?.[1];
  const targetRemote = known(
    tracking ?? (local ? values.get(`branch.${local}.remote`) : undefined),
  );
  const pushRemote =
    values.get("gitbutler.project.pushremote") ||
    tracking ||
    defaultRemote(remotes.keys()) ||
    targetRemote;
  return { remotes, targetRemote, pushRemote: pushRemote || undefined };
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

/** `rev-list --left-right --cherry-mark`: `<` local, `>` remote, `=` on both in some form. */
export function countSides(output: string): Sides {
  let local = 0;
  let remote = 0;
  for (const line of output.split("\n")) {
    if (line.startsWith("<")) local++;
    else if (line.startsWith(">")) remote++;
  }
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
