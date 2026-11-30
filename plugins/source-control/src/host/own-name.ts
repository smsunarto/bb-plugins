/**
 * Source Control never publishes a branch onto another branch's name: a
 * local branch goes only to the branch of the same name on its push remote,
 * under both providers and for every push: its own Push, and the
 * `but pr new` or `git push` a Create PR or Ship it agent runs. A branch cut
 * with `git switch -c fix origin/main` records `origin/main` as its
 * upstream, and `but push` follows that upstream, so left alone it would
 * publish `fix` onto `main`.
 */
import { runGit } from "./cli.ts";
import { configValues } from "./config.ts";

/** Makes `branch` track the branch of its own name on `remote`, as `push -u` would. */
export async function setOwnUpstream(
  cwd: string,
  branch: string,
  remote: string,
  signal: AbortSignal,
): Promise<void> {
  // The merge ref first: should the second write fail, the branch still names only itself.
  await runGit(cwd, ["config", `branch.${branch}.merge`, `refs/heads/${branch}`], signal);
  await runGit(cwd, ["config", `branch.${branch}.remote`, remote], signal);
}

/**
 * Sends git's own push of `branch` to `remote`, leaving its upstream to pull
 * from: a fork's default branch keeps tracking the upstream project's.
 */
export async function setPushRemote(
  cwd: string,
  branch: string,
  remote: string,
  signal: AbortSignal,
): Promise<void> {
  await runGit(cwd, ["config", `branch.${branch}.pushRemote`, remote], signal);
}

/**
 * Points each branch's upstream at the branch of its own name on `remote`
 * when it names another branch, so any push that follows the upstream
 * publishes it under its own name. A branch with no upstream is left, for
 * its first push to set one, unless `fork` names the remote a fork's
 * branches publish to: GitButler would otherwise push it to its target's
 * remote, the upstream project. `fork` is asked only for such a branch.
 * Returns the branches it changed.
 */
export async function trackOwnName(
  cwd: string,
  branches: readonly string[],
  remote: string,
  fork: () => Promise<string | null>,
  signal: AbortSignal,
): Promise<string[]> {
  const merges = await configValues(cwd, "^branch\\..+\\.merge$", signal);
  const changed: string[] = [];
  for (const branch of branches) {
    const merge = merges.get(`branch.${branch}.merge`) || null;
    if (merge === `refs/heads/${branch}`) continue;
    const to = merge === null ? await fork() : remote;
    if (to === null) continue;
    await setOwnUpstream(cwd, branch, to, signal);
    changed.push(branch);
  }
  return changed;
}
