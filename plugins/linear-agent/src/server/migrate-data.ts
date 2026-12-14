import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ProbeData } from "./data-probe.ts";
import { failure, type DataInput, type DataResult } from "./data-contract.ts";
import { UpstreamBudget } from "./rate-gate.ts";
import { check } from "./migrate-files.ts";
import { taskSchema, type Plan } from "./migrate-schema.ts";
type Team = Pick<DataInput<"dataIssue">, "organizationId" | "teamId">;
type Target = Team & { issueId: string };
type Failure = z.infer<typeof failure>;
type Result<T> = { ok: true; value: T } | Failure;
type Attachment = Extract<DataResult<"dataAttachmentUpsert">, { ok: true }>["value"];
class DataFailure extends Error {}
export function missingGrant(e: unknown) {
  return e instanceof DataFailure && e.message === "missing_grant";
}
export class Pause extends Error {
  retryAfterMs: number | null = null;
}
export function plane(data: ProbeData, signal: AbortSignal, maxWait: number, flush: () => void) {
  const api = data.handlers;
  const budgets = new Map<string, UpstreamBudget>();
  function upstreamFor(org: string) {
    let budget = budgets.get(org);
    if (!budget) {
      budget = new UpstreamBudget();
      budgets.set(org, budget);
    }
    return budget;
  }
  const ctx = (organizationId: string) => ({
    experimental_caller: { kind: "plugin", pluginId: "linear-agent" } as const,
    experimental_signal: signal,
    observe: (_: string, h: Headers) => upstreamFor(organizationId).observe(h),
  });
  type Write = { organizationId: string; intent: { state: string }; quarantine?: boolean };
  async function beforeWrite({ organizationId, intent, quarantine }: Write) {
    const room = Math.min(
      await data.headroom(organizationId),
      upstreamFor(organizationId).headroom(),
    );
    signal.throwIfAborted();
    if (!(room >= 10)) throw new Pause();
    intent.state = quarantine ? "quarantining" : "unknown_outcome";
    flush();
  }
  async function call<T>(send: () => Result<T> | Promise<Result<T>>, write?: Write): Promise<T> {
    let remaining = maxWait;
    for (;;) {
      signal.throwIfAborted();
      let r: Result<T>;
      try {
        if (write) await beforeWrite(write);
        signal.throwIfAborted();
        r = await send();
      } catch (e) {
        const parsed = failure.safeParse(e);
        if (!parsed.success) throw e;
        r = parsed.data;
      }
      if (r.ok) return r.value;
      if (r.code !== "rate_limited") throw new DataFailure(r.code);
      const ms = r.retryAfterMs;
      if (ms === null || ms < 0 || ms > remaining || remaining <= 0)
        throw Object.assign(new Pause(), { retryAfterMs: ms });
      remaining -= Math.max(ms, 1);
      await sleep(ms, undefined, { signal });
    }
  }
  async function pages<T>(
    fetch: (
      after?: string,
    ) => Promise<{ nodes: T[]; pageInfo: { hasNextPage: boolean; endCursor: string | null } }>,
  ) {
    const seen = new Set<string>(),
      rows: T[] = [];
    let after: string | undefined;
    for (;;) {
      const { nodes, pageInfo } = await fetch(after);
      rows.push(...nodes);
      if (!pageInfo.hasNextPage) return rows;
      check(pageInfo.endCursor && !seen.has(pageInfo.endCursor), "Stalled pagination");
      after = pageInfo.endCursor;
      seen.add(after);
    }
  }
  async function grants(plan: Plan) {
    const maps = new Map<string, Record<string, string>>();
    const { organizations } = await call(() => api.dataWorkspaces({}, ctx("")));
    const installed = new Map(organizations.map((org) => [org.id, org]));
    for (const organizationId of new Set(plan.migrated.map((t) => t.organizationId))) {
      const org = installed.get(organizationId);
      check(org && org.scopes.includes("read") && org.scopes.includes("write"), "missing_grant");
      const teams = await pages((after) =>
        call(() => api.dataTeams({ organizationId, first: 100, after }, ctx(organizationId))),
      );
      for (const { teamId, teamKey } of plan.migrated.filter(
        (t) => t.organizationId === organizationId,
      )) {
        check(
          teams.some((t) => t.id === teamId && t.key === teamKey),
          "Team mismatch",
        );
        const key = organizationId + "/" + teamId;
        if (maps.has(key)) continue;
        const { destinations } = await call(() =>
          api.dataStateMap({ organizationId, teamId }, ctx(organizationId)),
        );
        for (const status of taskSchema.shape.status.options)
          check(z.uuid().safeParse(destinations[status]).success, "invalid_state_map");
        maps.set(key, destinations);
      }
    }
    return maps;
  }
  async function findIssue(team: Team, id: string) {
    const page = await call(() =>
      api.dataIssues({ ...team, ids: [id], first: 1 }, ctx(team.organizationId)),
    );
    if (page.nodes.length) {
      const i = page.nodes[0]!;
      check(i.id === id && i.team.id === team.teamId, "wrong_team");
      return i;
    }
    check(!page.pageInfo.hasNextPage, "Incomplete issue lookup");
    try {
      return await call(() => api.dataIssue({ ...team, id }, ctx(team.organizationId)));
    } catch (e) {
      if (missingGrant(e)) return null;
      throw e;
    }
  }
  async function hasComment(target: Target, id: string) {
    const { organizationId, teamId, issueId } = target;
    try {
      const c = await call(() => api.dataComment({ organizationId, id }, ctx(organizationId)));
      check(c.id === id && c.issue.id === issueId && c.issue.team.id === teamId, "wrong_team");
      return true;
    } catch (e) {
      if (!missingGrant(e)) throw e;
    }
    const seen = new Set<string>();
    let continuation: string | undefined;
    for (;;) {
      const result: Extract<DataResult<"dataComments">, { ok: true }>["value"] = await call(() =>
        api.dataComments({ ...target, continuation }, ctx(organizationId)),
      );
      if (result.nodes.some((c) => c.id === id && c.issueId === issueId)) return true;
      if (result.continuation === null) return false;
      check(!seen.has(result.continuation), "Stalled comments");
      continuation = result.continuation;
      seen.add(continuation);
    }
  }
  async function attachments(target: Target): Promise<Attachment[]> {
    return pages((after) =>
      call(() => api.dataAttachments({ ...target, first: 100, after }, ctx(target.organizationId))),
    );
  }
  async function archive(target: Target, intent: { state: string }) {
    await call(
      async () => {
        await data.archive(target, ctx(target.organizationId));
        return { ok: true, value: true } as const;
      },
      { ...target, intent, quarantine: true },
    );
  }
  return { api, signal, ctx, call, grants, findIssue, hasComment, attachments, archive, flush };
}
export type Plane = ReturnType<typeof plane>;
