import { PluginCliError, type PluginCliContext } from "@get-bb/plugin-sdk";
import type { GitContext, ResolvedRepo } from "../git.ts";
import { overview, type OverviewResult } from "../rpc/overview.ts";

export type ReadyOverview = Extract<OverviewResult, { state: "ready" }>;

async function commandHostId(ctx: GitContext, cli: PluginCliContext) {
  return cli.threadId === undefined ? undefined : ctx.git.threadHostId(cli.threadId);
}

/**
 * The checkout a `bb dotfiles` command acts on: the invoking agent's
 * machine when its thread has an environment, else the panel's machine.
 * Throws when that machine is offline or has no repo at the path.
 */
export async function commandCheckout(
  ctx: GitContext,
  cli: PluginCliContext,
  filePath?: string,
): Promise<ResolvedRepo> {
  const target = await ctx.git.target(await commandHostId(ctx, cli));
  if (target.state === "offline") throw new PluginCliError(`${target.hostName} is not connected`);
  const repo = await ctx.git.resolve(target, filePath);
  if (repo.repo === "missing")
    throw new PluginCliError(`dotfiles repo not found at ${repo.repoPath} on ${repo.hostName}`);
  return repo;
}

export async function commandOverview(
  ctx: GitContext,
  cli: PluginCliContext,
): Promise<ReadyOverview> {
  const hostId = await commandHostId(ctx, cli);
  const snapshot = await overview(ctx, { hostId });
  switch (snapshot.state) {
    case "offline":
      throw new PluginCliError(`${snapshot.host.name} is not connected`);
    case "noRepository":
      throw new PluginCliError(
        `dotfiles repo not found at ${snapshot.repoPath} on ${snapshot.host.name}`,
      );
    case "ready":
      return snapshot;
  }
}

/** The stderr line naming the machine and checkout a command acted on. */
export function actedOn(snapshot: ReadyOverview | ResolvedRepo): string {
  const name = "host" in snapshot ? snapshot.host.name : snapshot.hostName;
  return `host: ${name} · repo: ${snapshot.repoPath}\n`;
}
