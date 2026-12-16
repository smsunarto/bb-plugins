import type { BbPluginApi, PluginCliContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { contract, failure, type Input, type Method } from "../shared/v2-contract";
import type { Cache, Scope } from "../v2/cache";
import { Data, MissingGrant, fail } from "../v2/data";
import { handlers, teams } from "../v2/projection";
import { CliError, guard, resolveClientMachine, type TasksDomain } from "./shared";

export const uuid = z.uuid().toLowerCase();
export function message(e: unknown) {
  return (
    failure.safeParse(e).data?.error.message ??
    (e instanceof Error ? e.message : "Linear request failed")
  );
}
export function runner(bb: BbPluginApi, domain: TasksDomain, current: () => Cache | undefined) {
  return (
    ctx: PluginCliContext,
    json: boolean | undefined,
    action: (s: Session) => Promise<unknown>,
  ) =>
    guard(async () => {
      const cache = current();
      if (!cache) throw new CliError("Linear backend unavailable");
      const signal = AbortSignal.any([
        cache.stop.signal,
        AbortSignal.timeout(60000),
        ...(ctx.signal ? [ctx.signal] : []),
      ]);
      const d = new Data(bb, signal, undefined, cache.invalidateVersion);
      try {
        if ((await d.call("dataVersion", {})) !== "1.1") {
          cache.invalidateVersion();
          fail("incompatible");
        }
        const result = await action(
          new Session(cache, d, ctx, (machine) => resolveClientMachine(bb, domain, machine, ctx)),
        );
        return JSON.stringify(result, null, json ? undefined : 2);
      } catch (e) {
        throw new CliError(message(e));
      }
    });
}
export class Session {
  constructor(
    readonly cache: Cache,
    readonly d: Data,
    readonly ctx: PluginCliContext,
    readonly machine: (name?: string) => ReturnType<typeof resolveClientMachine>,
  ) {}
  async projects() {
    const input = contract.listTeams.input.parse({
      bbProjectId: this.ctx.projectId ?? "unbound",
      limit: 500,
    });
    const page = await teams(this.cache, this.d, input);
    if (page.nextCursor) throw new CliError("Too many Linear teams to resolve safely");
    return { projects: page.items, projectMap: page.projectMap };
  }
  async project(name?: string) {
    const { projects, projectMap } = await this.projects();
    const matches = projects.filter((t) =>
      name
        ? t.key === name.toUpperCase() || t.teamId === name.toLowerCase()
        : projectMap?.kind === "mapped"
          ? t.teamId === projectMap.teamId
          : !projectMap && projects.length === 1,
    );
    if (matches.length !== 1)
      throw new CliError("Specify a unique Linear team key or UUID with --project");
    return { project: matches[0]!, projectMap };
  }
  async entity<K extends "dataAttachment" | "dataComment">(method: K, id: string) {
    const { organizations } = await this.d.call("dataWorkspaces", {});
    for (const { id: organizationId } of organizations) {
      try {
        const row = await this.d.call(method, { organizationId, id });
        if (row.id !== id) fail("scope_mismatch");
        return { row, scope: { organizationId, teamId: row.issue.team.id } };
      } catch (e) {
        if (!(e instanceof MissingGrant)) throw e;
      }
    }
    return null;
  }
  async issue(address: string, within?: Scope) {
    const id = uuid.safeParse(address).data;
    const key = address.toUpperCase();
    if (!id && !contract.getTaskByKey.input.shape.taskKey.safeParse(key).success)
      throw new CliError("Expected TEAM-n or an issue UUID");
    const candidates = within
      ? [within]
      : id
        ? (await this.projects()).projects
        : [(await this.project(key.split("-")[0])).project];
    for (const { organizationId, teamId } of candidates) {
      const scope = { organizationId, teamId };
      try {
        const row = await this.d.call("dataIssue", { ...scope, id: id ?? key });
        if (row.team.id !== teamId || (id ? row.id !== id : row.identifier !== key))
          fail("not_found");
        return { scope, row, taskId: row.id };
      } catch (e) {
        if (
          !id ||
          within ||
          (!(e instanceof MissingGrant) && failure.safeParse(e).data?.error.code !== "wrong_team")
        )
          throw e;
      }
    }
    throw new CliError("Issue not found in accessible Linear teams");
  }
  operations(scope: Scope) {
    return handlers(this.cache, this.d, scope, "cli");
  }
}
export function input<M extends Method>(method: M, raw: object) {
  return contract[method].input.parse(raw) as Input<M>;
}
