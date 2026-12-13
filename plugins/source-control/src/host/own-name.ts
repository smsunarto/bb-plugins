import { runGit } from "./cli.ts";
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
