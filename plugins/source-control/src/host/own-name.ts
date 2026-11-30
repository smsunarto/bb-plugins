/**
 * Source Control publishes a local branch only as the branch of the same
 * name on its push remote, under both providers and for every push: its
 * own Push, and the `but pr new` or `git push` a Create PR or Ship it agent
 * runs. A branch cut with `git switch -c fix origin/main` records
 * `origin/main` as its upstream, and `but push` follows that upstream, so
 * left alone it would publish `fix` onto `main`.
 */
import { CommandFailedError, optionalGit, runGit } from "./cli.ts";

/** The branch `refs/remotes/<remote>/HEAD` names; null when that remote's default is unknown. */
export async function remoteDefaultBranch(
  cwd: string,
  remote: string,
  signal: AbortSignal,
): Promise<string | null> {
  const ref = await optionalGit(cwd, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`], signal);
  const prefix = `refs/remotes/${remote}/`;
  return ref?.startsWith(prefix) ? ref.slice(prefix.length) : null;
}

/**
 * Refuses to publish the remote's default branch, which no branch of work is
 * published as. With the default unknown, `main` and `master` stand in for it.
 */
export function refuseDefault(branch: string, remote: string, defaultBranch: string | null) {
  const isDefault =
    defaultBranch === null ? branch === "main" || branch === "master" : branch === defaultBranch;
  if (isDefault)
    throw new CommandFailedError(
      `${branch} is ${remote}'s default branch, and Source Control publishes work only on a branch of its own. Move these commits to a new branch, or push ${branch} yourself.`,
    );
}

/**
 * Points each branch's upstream at the branch of its own name on `remote`
 * when it names another branch, so any push that follows the upstream
 * publishes it under its own name. A branch with no upstream is left: its
 * first push sets one. Returns the branches it changed.
 */
export async function trackOwnName(
  cwd: string,
  branches: readonly string[],
  remote: string,
  signal: AbortSignal,
): Promise<string[]> {
  const changed: string[] = [];
  for (const branch of branches) {
    const merge = await optionalGit(cwd, ["config", "--get", `branch.${branch}.merge`], signal);
    if (merge === null || merge === `refs/heads/${branch}`) continue;
    await runGit(cwd, ["config", `branch.${branch}.remote`, remote], signal);
    await runGit(cwd, ["config", `branch.${branch}.merge`, `refs/heads/${branch}`], signal);
    changed.push(branch);
  }
  return changed;
}
