/** One `bb linear issue` run: who called it, and the teams, issues and files its arguments name. */
import { PluginCliError, type PluginCliContext } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { Cache, Scope } from "./cache.ts";
import { CliError, resolveClientMachine } from "./client.ts";
import { contract, failure, type Input, type Method } from "./contract.ts";
import { Data, MissingGrant, fail } from "./data.ts";
import { handlers, teams } from "./projection.ts";

export const uuid = z.uuid().toLowerCase();
export function message(e: unknown) {
  if (e instanceof z.ZodError) {
    const { path, message } = e.issues[0]!;
    return [...path.map(String), message].join(": ");
  }
  return (
    failure.safeParse(e).data?.error.message ??
    (e instanceof Error ? e.message : "Linear request failed")
  );
}
export function runner(cache: Cache) {
  return async (
    ctx: PluginCliContext,
    json: boolean | undefined,
    action: (s: Session) => Promise<unknown>,
  ) => {
    const signal = AbortSignal.any([
      cache.stop.signal,
      AbortSignal.timeout(60000),
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    try {
      const result = await action(new Session(cache, new Data(cache.host, signal), ctx));
      return { exitCode: 0, stdout: JSON.stringify(result, null, json ? undefined : 2) };
    } catch (e) {
      throw e instanceof PluginCliError ? e : new CliError(message(e));
    }
  };
}
export class Session {
  readonly cache: Cache;
  readonly d: Data;
  readonly ctx: PluginCliContext;
  constructor(cache: Cache, d: Data, ctx: PluginCliContext) {
    this.cache = cache;
    this.d = d;
    this.ctx = ctx;
  }
  machine(name?: string) {
    return resolveClientMachine(this.d.bb, name, this.ctx);
  }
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
