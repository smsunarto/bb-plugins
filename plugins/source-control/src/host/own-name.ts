/**
 * Source Control never publishes a branch onto another branch's name: a
 * local branch goes only to the branch of the same name on its push remote,
 * under both providers and for every push: its own Push, and the
 * `but pr new` or `git push` a Create PR or Ship it agent runs. A branch cut
 * with `git switch -c fix origin/main` records `origin/main` as its
 * upstream, and `but push` follows that upstream, so left alone it would
 * publish `fix` onto `main`.
 */
import { optionalGit, runGit } from "./cli.ts";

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
    await setOwnUpstream(cwd, branch, remote, signal);
    changed.push(branch);
  }
  return changed;
}
