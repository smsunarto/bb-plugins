import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { failure } from "../shared/v2-contract";
import { Data, type Attachment, type Issue, type Workflow } from "./data";
export const feed = z.object({
  feedEpoch: z.uuid(),
  seq: z.int().positive(),
  changes: z.array(
    z.object({
      organizationId: z.string(),
      teamId: z.string().nullable(),
      entity: z.enum(["Issue", "Comment", "Attachment", "IssueLabel"]),
      id: z.string(),
      issueId: z.string().nullish(),
    }),
  ),
});
export type Scope = { organizationId: string; teamId: string };
const minute = 60000;
export function budget(level: number) {
  return {
    window: level >= 1 ? 120000 : 30000,
    full: (level >= 2 ? 180 : 60) * minute,
    delta: (level >= 3 ? 15 : 5) * minute,
    stale: level >= 4,
  };
}
export class Binding {
  revision: string = crypto.randomUUID();
  history: { from: string; time: number; ids: string[]; workflowChanged: boolean }[] = [];
  waiters = new Set<() => void>();
  issues = new Map<string, Issue>();
  links = new Map<string, Attachment>();
  dirty = new Set<string>();
  workflow?: Workflow;
  reconciled?: string;
  full = 0;
  delta = 0;
  refetch = 0;
  stale = false;
  retry = 0;
  problem?: "invalid_state_map" | "unauthorized";
  truncated = false;
  constructor(readonly scope: Scope) {}
  // Every event records the revision it superseded. Dropping the history
  // breaks the chain, so a watcher can never cross a grant or feed gap.
  change(ids: string[], workflowChanged = false, reset = false) {
    const now = Date.now();
    if (reset) this.history = [];
    else this.history.push({ from: this.revision, time: now, ids, workflowChanged });
    let count = 0;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const entry = this.history[i];
      count += Math.max(1, entry.ids.length);
      if (count > 2000 || now - entry.time > 10 * minute) {
        this.history.splice(0, i + 1);
        break;
      }
    }
    this.revision = crypto.randomUUID();
    for (const wake of this.waiters) wake();
  }
  invalidate() {
    this.full = this.delta = 0;
    this.issues.clear();
    this.links.clear();
    this.workflow = undefined;
    this.reconciled = undefined;
    this.dirty.clear();
    this.refetch = 0;
    this.change([], false, true);
  }
  setMap(map: Workflow, reconcile: boolean) {
    const changed = this.reconciled && this.reconciled !== map.mapRevision;
    if (!reconcile && this.workflow && this.workflow.mapRevision !== map.mapRevision)
      this.change([]);
    this.workflow = map;
    if (reconcile || !this.reconciled) this.reconciled = map.mapRevision;
    if (reconcile && changed) this.change([], true);
  }
  async watch(since: string | null, wait: number, signal: AbortSignal) {
    if (since === this.revision && wait)
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          this.waiters.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, wait);
        this.waiters.add(wake);
        signal.addEventListener("abort", wake);
      });
    if (since === this.revision) return { kind: "unchanged" };
    const index = this.history.findIndex(
      (h) => h.from === since && Date.now() - h.time <= 10 * minute,
    );
    if (index < 0) return { kind: "reset" };
    const entries = this.history.slice(index);
    const issueIds = [...new Set(entries.flatMap((h) => h.ids))];
    return issueIds.length > 500
      ? { kind: "reset" }
      : { kind: "changed", issueIds, workflowChanged: entries.some((h) => h.workflowChanged) };
  }
}
class Organization {
  bindings = new Map<string, Binding>();
  epoch = "";
  seq = 0;
  renewal = 0;
  links = 0;
  linkFull = 0;
  teams = 0;
  level = 0;
  lastLimit = 0;
  linkDirty = 0;
  grant = "";
  nextCold = 0;
  retry = 0;
  busy = false;
  constructor(readonly organizationId: string) {}
  checkGrant(actor: string, scopes: string[]) {
    const grant = JSON.stringify([actor, [...scopes].sort()]);
    if (this.grant && this.grant !== grant) this.reset();
    this.grant = grant;
  }
  checkTeams(rows: { id: string }[]) {
    const granted = new Set(rows.map((row) => row.id));
    for (const [id, b] of this.bindings)
      if (!granted.has(id)) {
        b.invalidate();
        this.bindings.delete(id);
      }
  }
  reset() {
    this.nextCold = 0;
    this.linkDirty = 0;
    this.links = this.linkFull = this.teams = 0;
    for (const b of this.bindings.values()) b.invalidate();
  }
}
function diff<T extends { id: string }>(
  old: Map<string, T>,
  next: Map<string, T>,
  key: (v: T) => string,
) {
  const ids = new Set<string>();
  for (const [id, row] of old) if (!next.has(id)) ids.add(key(row));
  for (const [id, row] of next)
    if (JSON.stringify(row) !== JSON.stringify(old.get(id))) ids.add(key(row));
  return [...ids];
}
export function applyLinks(b: Binding, rows: Attachment[], full: boolean) {
  const next = full ? new Map<string, Attachment>() : new Map(b.links);
  for (const row of rows) if (row.issue.team.id === b.scope.teamId) next.set(row.id, row);
  const ids = diff(b.links, next, (x) => x.issue.id);
  b.links = next;
  if (ids.length) b.change(ids);
}
export class Cache {
  generation = crypto.randomUUID();
  stop = new AbortController();
  orgs = new Map<string, Organization>();
  active = 0;
  timer = setInterval(() => this.tick(), 1000);
  prefix: string;
  constructor(readonly bb: BbPluginApi) {
    const url = bb.server.experimental_appUrl;
    this.prefix = url?.startsWith("https://") ? url.replace(/\/$/, "") + "/projects/" : "";
  }
  dispose() {
    clearInterval(this.timer);
    this.stop.abort();
    for (const org of this.orgs.values()) org.reset();
    this.orgs.clear();
  }
  bind(scope: Scope) {
    let org = this.orgs.get(scope.organizationId);
    if (!org) {
      org = new Organization(scope.organizationId);
      this.orgs.set(scope.organizationId, org);
    }
    let b = org.bindings.get(scope.teamId);
    if (!b) {
      b = new Binding(scope);
      org.bindings.set(scope.teamId, b);
      org.linkFull = 0;
      this.tick();
    }
    return { b, org };
  }
  notify({ feedEpoch, seq, changes }: z.infer<typeof feed>) {
    for (const id of new Set(changes.map((c) => c.organizationId))) {
      const org = this.orgs.get(id);
      if (!org) continue;
      if (org.epoch !== feedEpoch || org.seq + 1 !== seq) {
        org.reset();
        org.renewal = 0;
      }
      org.epoch = feedEpoch;
      org.seq = seq;
      for (const c of changes) {
        if (c.organizationId !== id) continue;
        this.invalidate(org, c);
      }
    }
  }
  private invalidate(org: Organization, c: z.infer<typeof feed>["changes"][number]) {
    const key = c.entity === "Issue" ? c.id : c.issueId;
    if (c.entity === "Attachment") org.linkDirty ||= Date.now();
    for (const b of org.bindings.values()) {
      if (c.teamId !== b.scope.teamId && !(key && b.issues.has(key))) continue;
      if (!key || !z.uuid().safeParse(key).success) {
        b.invalidate();
        continue;
      }
      b.dirty.add(key);
      b.change([key]);
      if (!b.refetch) b.refetch = Date.now();
    }
    if (!c.teamId && (!key || ![...org.bindings.values()].some((b) => b.issues.has(key))))
      org.reset();
  }
  tick() {
    const now = Date.now();
    for (const org of this.orgs.values()) {
      if (this.active >= 2 || this.stop.signal.aborted) return;
      if (org.busy || now < org.retry) continue;
      const policy = budget(org.level);
      if (org.linkDirty && now - org.linkDirty >= policy.window) {
        org.linkFull = 0;
        org.linkDirty = 0;
      }
      const due = [...org.bindings.values()].filter(
        (b) =>
          (b.full !== 0 || now >= org.nextCold) &&
          now >= b.retry &&
          (now - b.full >= policy.full ||
            now - b.delta >= policy.delta ||
            (b.refetch && now - b.refetch >= policy.window)),
      );
      if (
        !due.length &&
        now - org.renewal < 5 * minute &&
        now - org.links < policy.delta &&
        now - org.linkFull < policy.full
      )
        continue;
      org.busy = true;
      this.active++;
      const data = new Data(
        this.bb,
        AbortSignal.any([this.stop.signal, AbortSignal.timeout(120000)]),
        true,
      );
      void this.refresh(org, data, now, due)
        .catch((error) => {
          const e = failure.safeParse(error).data?.error;
          org.retry = Date.now() + Math.max(30000, e?.retryAfterMs ?? 0);
          if (e?.code === "rate_limited") {
            org.lastLimit = Date.now();
            org.level = Math.min(4, org.level + 1);
          } else if (e?.code === "unauthorized") org.reset();
          else for (const b of org.bindings.values()) b.stale = true;
        })
        .finally(() => {
          org.busy = false;
          this.active--;
        });
    }
  }
  async refresh(org: Organization, d: Data, now: number, due: Binding[]) {
    const { organizationId } = org;
    const policy = budget(org.level);
    if (now - org.renewal >= 5 * minute) await this.renew(org, d, now);
    if (!this.orgs.has(organizationId)) return;
    if (now - org.teams >= 60 * minute) {
      org.checkTeams(await d.pages("dataTeams", { organizationId }));
      org.teams = now;
    }
    // Pace additional cold bindings across a ten-minute fill window.
    // One team per turn keeps slow fills from monopolizing a worker or delaying renewal.
    const b = due.find((candidate) => org.bindings.has(candidate.scope.teamId));
    if (b) {
      if (!b.full && org.bindings.size > 1) org.nextCold = now + (10 * minute) / org.bindings.size;

      try {
        await this.refreshTeam(b, d, now, policy);
      } catch (error) {
        const code = failure.safeParse(error).data?.error.code;
        if (code !== "invalid_state_map" && code !== "unauthorized") throw error;
        b.invalidate();
        b.problem = code;
        b.retry = now + 5 * minute;
      }
    }
    await this.refreshLinks(org, d, now, policy);
    if (org.level && now - org.lastLimit >= 60 * minute) org.level = 0;
  }
  private async renew(org: Organization, d: Data, now: number) {
    const { organizationId } = org;
    const { organizations } = await d.call("dataWorkspaces", {});
    const grant = organizations.find((o) => o.id === organizationId);
    if (!grant) {
      org.reset();
      this.orgs.delete(organizationId);
      return;
    }
    org.checkGrant(grant.appUserId, grant.scopes);
    const { feedEpoch } = await d.call("dataSubscribe", { organizationId });
    if (org.epoch && org.epoch !== feedEpoch) {
      org.reset();
      org.seq = 0;
    }
    org.epoch = feedEpoch;
    org.renewal = now;
  }
  private async refreshTeam(b: Binding, d: Data, now: number, policy: ReturnType<typeof budget>) {
    const revision = b.revision;
    const full = now - b.full >= policy.full;
    const delta = now - b.delta >= policy.delta;
    const map = full ? await d.call("dataStateMap", b.scope) : undefined;
    const ids = [...b.dirty];
    const query = full ? {} : delta ? { since: new Date(b.delta - minute).toISOString() } : { ids };
    const rows = await d.pages("dataIssues", { ...b.scope, ...query }, 2000);
    // A newer webhook or confirmed mutation wins over this fill.
    if (b.revision !== revision) return;
    if (map) b.setMap(map, true);
    b.problem = undefined;
    this.merge(b, rows, full, delta, ids, now);
  }
  private applyRows(b: Binding, next: Map<string, Issue>, rows: Issue[]) {
    for (const row of rows) {
      const previous = b.issues.get(row.id);
      const latest =
        previous && Date.parse(previous.updatedAt) > Date.parse(row.updatedAt) ? previous : row;
      if (latest.archivedAt || latest.trashed) next.delete(row.id);
      else if (next.size < 2000 || next.has(row.id)) next.set(row.id, latest);
      else b.truncated = true;
    }
  }
  private merge(
    b: Binding,
    rows: Issue[],
    full: boolean,
    delta: boolean,
    ids: string[],
    now: number,
  ) {
    const next = full ? new Map<string, Issue>() : new Map(b.issues);
    if (!full && !delta) for (const id of ids) next.delete(id);
    if (full || !delta) {
      b.dirty.clear();
      b.refetch = 0;
    }
    if (full) b.truncated = false;
    this.applyRows(b, next, rows);
    const changed = diff(b.issues, next, (x) => x.id);
    b.issues = next;
    if (full) b.full = now;
    if (full || delta) b.delta = now;
    b.stale = false;
    if (changed.length) b.change(changed);
  }
  private async refreshLinks(
    org: Organization,
    d: Data,
    now: number,
    policy: ReturnType<typeof budget>,
  ) {
    const { organizationId } = org;
    const full = now - org.linkFull >= policy.full;
    if (full || now - org.links >= policy.delta) {
      const bindings = [...org.bindings.values()];
      const versions = bindings.map((b) => b.revision);
      if (this.prefix && bindings.length) {
        const rows = await d.pages("dataAttachments", {
          organizationId,
          teamIds: [...org.bindings.keys()],
          urlPrefix: this.prefix,
          ...(full ? {} : { since: new Date(org.links - minute).toISOString() }),
        });
        if (
          bindings.length !== org.bindings.size ||
          bindings.some((b, i) => b.revision !== versions[i])
        )
          return;
        for (const b of bindings) applyLinks(b, rows, full);
      }
      org.links = now;
      if (full) org.linkFull = now;
    }
  }
}
