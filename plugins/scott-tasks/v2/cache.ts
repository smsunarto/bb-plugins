import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { failure } from "../shared/v2-contract";
import { Data, fail, MissingGrant, type Attachment, type Issue, type Workflow } from "./data";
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
/** How long a live read may stand in for a refresh, which usually takes no longer to get through. */
const liveMs = minute;
export function budget(level: number) {
  return {
    window: level >= 1 ? 120000 : 30000,
    full: (level >= 2 ? 180 : 60) * minute,
    delta: (level >= 3 ? 15 : 5) * minute,
    stale: level >= 4,
  };
}
function foreground(d: Data) {
  return d.background ? new Data(d.bb, d.signal, false, d.invalidateVersion) : d;
}
// A coalesced read belongs to the cache. Each waiter can leave independently.
function sharedData(d: Data, stop: AbortSignal) {
  return new Data(
    d.bb,
    AbortSignal.any([stop, AbortSignal.timeout(30000)]),
    d.background,
    d.invalidateVersion,
    d.reserve,
  );
}
function join<T>(pending: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
/** Rows read from Linear while the cached ones were in doubt. */
type LiveRead = { rows: Issue[]; at: number; uncertain: Binding["uncertain"] };
/** Drops the reads too old to reuse, and the oldest beyond as many issues as a team's cache holds. */
function trimLive(reads: Map<string, LiveRead>) {
  let kept = 0;
  for (const [key, read] of [...reads].reverse()) {
    kept += Math.max(1, read.rows.length);
    if (kept > 2000 || Date.now() - read.at >= liveMs) reads.delete(key);
  }
}
export class Binding {
  revision: string = crypto.randomUUID();
  history: { from: string; time: number; ids: string[]; workflowChanged: boolean }[] = [];
  waiters = new Set<() => void>();
  issues = new Map<string, Issue>();
  links = new Map<string, Attachment>();
  // A single background scan runs per organization. Overlay confirmed writes
  // and actual changes seen by fresh reads until that scan settles.
  linkJournal?: Map<string, Attachment | null>;
  dirty = new Map<string, symbol>();
  /** Whether a change is unconfirmed for any of these issues, or for any in the team. */
  hasPending(issueIds?: string[]) {
    return issueIds ? issueIds.some((id) => this.dirty.has(id)) : this.dirty.size > 0;
  }
  private liveIssues = new Map<string, LiveRead>();
  private liveChildren = new Map<string, LiveRead>();
  /** Moves on whenever something is forgotten, so a read that was running then is neither kept nor joined. */
  liveEpoch = 0;
  private liveRunning = new Map<string, Promise<{ rows: Issue[]; at: number }>>();
  /** Reads whole issues or one parent's children, once for all who ask while it runs. */
  readLive(d: Data, query: LiveQuery) {
    const key = "parentId" in query ? query.parentId : JSON.stringify([...query.ids].sort());
    let running = this.liveRunning.get(key);
    if (!running) {
      const at = Date.now();
      const epoch = this.liveEpoch;
      const read = sharedData(d, this.stop)
        .pages("dataIssues", { ...this.scope, ...query })
        .then((rows) => {
          if (epoch === this.liveEpoch) this.rememberLive(query, rows, at);
          return { rows, at };
        })
        .finally(() => {
          if (this.liveRunning.get(key) === read) this.liveRunning.delete(key);
        });
      this.liveRunning.set(key, (running = read));
    }
    return join(running, d.signal);
  }
  /** Keeps what a live read begun at `at` returned, the newest last. */
  rememberLive(query: LiveQuery, rows: Issue[], at: number) {
    const keep = (reads: Map<string, LiveRead>, key: string, rows: Issue[]) => {
      reads.delete(key);
      reads.set(key, { rows, at, uncertain: this.uncertain });
    };
    if ("parentId" in query) keep(this.liveChildren, query.parentId, rows);
    else
      for (const id of query.ids)
        keep(
          this.liveIssues,
          id,
          rows.filter((row) => row.id === id),
        );
    trimLive(this.liveIssues);
    trimLive(this.liveChildren);
  }
  /**
   * The live reads that still answer `query`, and the issues left to read. Any
   * event, write or feed gap since then has dropped them (`change`,
   * `markUncertain`), the same evidence a finished refresh rests on.
   */
  recallLive(query: LiveQuery) {
    const usable = (read?: LiveRead) =>
      read && read.uncertain === this.uncertain && Date.now() - read.at < liveMs ? read : undefined;
    if ("parentId" in query) {
      const read = usable(this.liveChildren.get(query.parentId));
      return { rows: read?.rows ?? [], at: read?.at, missing: read ? undefined : query };
    }
    const missing = query.ids.filter((id) => !usable(this.liveIssues.get(id)));
    const reads = query.ids.flatMap((id) => usable(this.liveIssues.get(id)) ?? []);
    return {
      rows: reads.flatMap((read) => read.rows),
      at: reads.length ? Math.min(...reads.map((read) => read.at)) : undefined,
      missing: missing.length || !query.ids.length ? { ids: missing } : undefined,
    };
  }
  /** Forgets one issue and every list it is in, or everything. */
  forgetLive(id?: string) {
    this.liveEpoch++;
    this.liveRunning.clear();
    if (id === undefined) {
      this.liveIssues.clear();
      this.liveChildren.clear();
      return;
    }
    this.liveIssues.delete(id);
    for (const [parent, { rows }] of this.liveChildren)
      if (rows.some((row) => row.id === id)) this.liveChildren.delete(parent);
  }
  /** Whether targeted lists are read from Linear until a refresh succeeds. */
  get readsLive() {
    return !this.problem && (!this.full || !!this.uncertain || this.stale || this.hasPending());
  }
  written = new WeakSet<Issue>();
  // Webhooks have no timestamp. Confirm a possible write echo on the next
  // tick instead of ignoring a concurrent edit or waiting a full window.
  expediteWrite(id: string) {
    const row = this.issues.get(id);
    if (row && this.written.delete(row)) this.refetch = Date.now() - budget(4).window;
  }
  invalidations = 0;
  uncertain?: { since: number };
  lastAttempt = 0;
  coldAttempted = false;
  get firstFill() {
    return !this.full && !this.coldAttempted;
  }
  lastUncertainScan = 0;

  workflow?: Workflow;
  private loadingMap?: Promise<Workflow>;
  loadMap(d: Data) {
    const generation = this.invalidations;
    this.loadingMap ??= sharedData(d, this.stop)
      .call("dataStateMap", this.scope)
      .then((map) => {
        if (generation !== this.invalidations) fail("unavailable");
        return map;
      })
      .finally(() => {
        if (generation === this.invalidations) this.loadingMap = undefined;
      });
    return join(this.loadingMap, d.signal);
  }
  reconciled?: string;
  linkFull = 0;
  full = 0;
  delta = 0;
  refetch = 0;
  stale = false;
  retry = 0;
  problem?: "invalid_state_map" | "unauthorized";
  checkProblem() {
    if (this.problem === "unauthorized") throw new MissingGrant();
    if (this.problem) fail(this.problem);
  }
  truncated = false;
  constructor(
    readonly scope: Scope,
    private readonly stop: AbortSignal,
  ) {}
  confirmLink(issueId: string, id: string, row: Attachment | null) {
    if (row) this.links.set(id, row);
    else this.links.delete(id);
    this.linkJournal?.set(id, row);
    this.change([issueId]);
  }
  markUncertain(immediate = false) {
    this.forgetLive();
    const previous = this.uncertain;
    this.uncertain = {
      since: previous?.since ?? (immediate ? this.lastUncertainScan : Date.now()),
    };
    if (previous) return;
    this.change([], false, true);
  }
  needsFull(now: number, policy: ReturnType<typeof budget>) {
    return (
      now - this.full >= policy.full ||
      (!!this.uncertain &&
        now - Math.max(this.uncertain.since, this.lastUncertainScan) >= policy.window)
    );
  }
  /** A stale team reads live until a scan succeeds, so it does not wait for its next one. */
  needsDelta(now: number, policy: ReturnType<typeof budget>) {
    return this.stale || now - this.delta >= policy.delta;
  }
  due(now: number, policy: ReturnType<typeof budget>) {
    return (
      now >= this.retry &&
      (this.needsFull(now, policy) ||
        this.needsDelta(now, policy) ||
        (this.refetch !== 0 && now - this.refetch >= policy.window))
    );
  }
  // Every event records the revision it superseded. Dropping the history
  // breaks the chain, so a watcher can never cross a grant or feed gap.
  change(ids: string[], workflowChanged = false, reset = false) {
    const now = Date.now();
    if (reset) this.forgetLive();
    else for (const id of ids) this.forgetLive(id);
    // A changed issue may now belong to a list it was not in.
    this.liveChildren.clear();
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
    this.invalidations++;
    this.coldAttempted = false;
    this.loadingMap = undefined;
    this.uncertain = undefined;
    this.lastUncertainScan = 0;

    this.linkFull = this.full = this.delta = 0;
    this.issues.clear();
    this.links.clear();
    this.linkJournal = undefined;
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
export type LiveQuery = { ids: string[] } | { parentId: string };
type Team = { id: string; key: string; name: string };
class Organization {
  bindings = new Map<string, Binding>();
  epoch = "";
  seq = 0;
  renewal = 0;
  links = 0;
  linkFull = 0;
  linkGeneration = 0;
  linkUncertain = false;
  linkStale = false;
  linkDirtySeq = 0;
  private nextGrantCheck = 0;
  checkMissingGrant(d: Data) {
    const now = Date.now();
    if (now < this.nextGrantCheck) return;
    this.nextGrantCheck = now + 30000;
    this.teams = 0;
    // loadTeams owns the shared request and resets on confirmed grant loss.
    void this.loadTeams(d).catch(() => {});
  }
  hasColdLinks() {
    return [...this.bindings.values()].some((b) => !b.linkFull && b.problem !== "unauthorized");
  }
  needsLinkFull(now: number, policy: ReturnType<typeof budget>) {
    return (
      this.linkUncertain ||
      now - this.linkFull >= policy.full ||
      (this.linkDirty !== 0 && now - this.linkDirty >= policy.window) ||
      // A denied team waits for its issue retry, even if discovery still lists it.
      this.hasColdLinks()
    );
  }
  confirmLinkFull(bindings: Binding[], now: number, dirtySeq: number) {
    this.linkFull = now;
    this.linkUncertain = false;
    for (const b of bindings) b.linkFull = now;
    this.linkDirty = this.linkDirtySeq === dirtySeq ? 0 : Date.now();
  }
  teams = 0;
  private rows?: Team[];
  private loadingTeams?: Promise<Team[]>;
  loadTeams(d: Data) {
    if (this.rows && Date.now() - this.teams < 10 * minute) return Promise.resolve(this.rows);
    const generation = this.resets;
    this.loadingTeams ??= sharedData(d, this.stop)
      .pages("dataTeams", { organizationId: this.organizationId })
      .then((rows) => {
        if (generation !== this.resets) fail("unavailable");
        this.checkTeams(rows);
        this.rows = rows;
        this.teams = Date.now();
        return rows;
      })
      .catch((error) => {
        if (
          generation === this.resets &&
          failure.safeParse(error).data?.error.code === "unauthorized"
        )
          this.reset();
        throw error;
      })
      .finally(() => {
        if (generation === this.resets) this.loadingTeams = undefined;
      });
    return join(this.loadingTeams, d.signal);
  }
  level = 0;
  lastLimit = 0;
  /** When the rate gate or Linear last refused a refresh or a live list. */
  refusedAt = 0;
  /** Until when a refused background refresh keeps the next one waiting. */
  backgroundUntil = 0;
  /** Calls are short: refreshes that would end live reads go ahead of them, and live reads are reused. */
  get throttled() {
    const now = Date.now();
    return now < this.backgroundUntil || now - this.refusedAt < 5 * minute;
  }
  /**
   * Whether this refresh may go ahead of live reads. They can hold the
   * allowance at zero for as long as a background refresh, which would end
   * them, waits for it.
   */
  mayOvertake(next?: Binding) {
    return this.throttled && (!!next?.readsLive || this.linkUncertain);
  }
  /**
   * Which refreshes wait after a failure. A long wait told to a background
   * refresh holds one that may go ahead of live reads for a minute only,
   * whether those reads began before or after the refusal.
   */
  waits(now: number) {
    if (now >= this.retry) return "none";
    return now < this.backgroundUntil && now - this.lastLimit >= minute ? "background" : "all";
  }
  /** Records a refused refresh and returns how long to wait before the next. */
  refused(retryAfterMs: number | null, cold: boolean, background: boolean) {
    const now = Date.now();
    this.refusedAt = now;
    if (retryAfterMs !== null && retryAfterMs <= 15000)
      return Math.max(cold ? 1000 : 10000, retryAfterMs);
    this.lastLimit = now;
    this.level = Math.min(4, this.level + 1);
    const wait = Math.max(30000, retryAfterMs ?? 0);
    if (background) this.backgroundUntil = now + wait;
    return cold || !background ? Math.min(wait, 2 * minute) : wait;
  }
  /** In every team: an issue that left one is announced for its new team only. */
  forgetLive(issueId?: string | null) {
    if (issueId) for (const b of this.bindings.values()) b.forgetLive(issueId);
  }
  /** Reuse needs a feed that would have reported a later change. */
  mayReuseLive(b: Binding) {
    return this.throttled && !!b.full && !b.stale && Date.now() - this.renewal < 5 * minute;
  }
  linkDirty = 0;
  resets = 0;
  grant = "";
  nextCold = 0;
  retry = 0;
  busy = false;
  constructor(
    readonly organizationId: string,
    private readonly stop: AbortSignal,
  ) {}
  reconcileGap() {
    // Even a cold binding may have started its first scan before the gap.
    for (const b of this.bindings.values()) b.markUncertain(true);
    this.linkUncertain = true;
    this.linkGeneration++;
  }
  checkGrant(actor: string, scopes: string[]) {
    const grant = JSON.stringify([actor, [...scopes].sort()]);
    if (this.grant && this.grant !== grant) this.reset();
    this.grant = grant;
  }
  sameBindings(all: Binding[]) {
    return (
      all.length === this.bindings.size && all.every((b) => this.bindings.get(b.scope.teamId) === b)
    );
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
    this.resets++;
    this.linkGeneration++;
    this.rows = this.loadingTeams = undefined;
    this.nextCold = 0;
    this.nextGrantCheck = 0;
    this.linkUncertain = false;
    this.linkStale = false;
    this.linkDirtySeq = 0;
    this.linkDirty = 0;
    this.links = this.linkFull = this.teams = 0;
    for (const b of this.bindings.values()) b.invalidate();
  }
}
function diff<T extends { id: string }>(
  old: Map<string, T>,
  next: Map<string, T>,
  key: (v: T) => string,
  journal?: Map<string, T | null>,
) {
  const ids = new Set<string>();
  for (const [id, row] of old) {
    if (next.has(id)) continue;
    journal?.set(id, null);
    ids.add(key(row));
  }
  for (const [id, row] of next) {
    const previous = old.get(id);
    if (row === previous || JSON.stringify(row) === JSON.stringify(previous)) continue;
    journal?.set(id, row);
    ids.add(key(row));
  }
  return [...ids];
}
type LinkSource = "full" | "delta" | { issueId: string };
function projectLinks(b: Binding, rows: Attachment[], source: LinkSource) {
  const fresh = typeof source === "object";
  const next = source === "full" ? new Map<string, Attachment>() : new Map(b.links);
  if (fresh) for (const [id, row] of next) if (row.issue.id === source.issueId) next.delete(id);
  for (const row of rows) {
    if (row.issue.team.id !== b.scope.teamId || (fresh && row.issue.id !== source.issueId))
      continue;
    const previous = next.get(row.id) ?? b.links.get(row.id);
    next.set(
      row.id,
      previous && Date.parse(previous.updatedAt) > Date.parse(row.updatedAt) ? previous : row,
    );
  }
  return next;
}
export function applyLinks(b: Binding, rows: Attachment[], source: LinkSource) {
  const next = projectLinks(b, rows, source);
  const fresh = typeof source === "object";
  // Reads contribute only the exact changes they observed. A scan consumes
  // the journal after its final page and must never journal its own results.
  if (!fresh && b.linkJournal)
    for (const [id, row] of b.linkJournal) {
      if (row) next.set(id, row);
      else next.delete(id);
    }
  const ids = diff(b.links, next, (x) => x.issue.id, fresh ? b.linkJournal : undefined);
  b.links = next;
  if (ids.length) b.change(ids);
}
type IssueScan = {
  kind: "full" | "delta" | "targeted";
  before: Map<string, Issue>;
  pending: Map<string, symbol>;
  now: number;
};
export class Cache {
  version = { verified: false };
  invalidateVersion = () => {
    // A late handshake can only mark its own generation verified.
    this.version = { verified: false };
  };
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
  organization(id: string) {
    let org = this.orgs.get(id);
    if (!org) {
      org = new Organization(id, this.stop.signal);
      this.orgs.set(id, org);
    }
    return org;
  }
  bind(scope: Scope) {
    const org = this.organization(scope.organizationId);
    let b = org.bindings.get(scope.teamId);
    if (!b) {
      b = new Binding(scope, this.stop.signal);
      org.bindings.set(scope.teamId, b);
      this.tick();
    }
    return { b, org };
  }
  notify({ feedEpoch, seq, changes }: z.infer<typeof feed>) {
    for (const id of new Set(changes.map((c) => c.organizationId))) {
      const org = this.orgs.get(id);
      if (!org) continue;
      if (org.epoch && org.epoch !== feedEpoch) {
        this.invalidateVersion();
        org.reset();
        org.renewal = 0;
        org.seq = 0;
      }
      if (org.epoch === feedEpoch && seq !== org.seq + 1) org.reconcileGap();
      org.epoch = feedEpoch;
      org.seq = Math.max(org.seq, seq);
      for (const c of changes) {
        if (c.organizationId !== id) continue;
        this.invalidate(org, c);
      }
    }
  }
  private invalidate(org: Organization, c: z.infer<typeof feed>["changes"][number]) {
    const key = c.entity === "Issue" ? c.id : c.issueId;
    org.forgetLive(key);
    if (c.entity === "Attachment") {
      org.linkDirty ||= Date.now();
      org.linkDirtySeq++;
    }
    for (const b of org.bindings.values()) {
      if (c.teamId !== b.scope.teamId && !(key && b.issues.has(key))) continue;
      if (!key || !z.uuid().safeParse(key).success) {
        // An issue-only rescan must not clear the independent link index.
        b.markUncertain(true);
        continue;
      }
      b.dirty.set(key, Symbol());
      if (c.entity === "Issue") b.expediteWrite(key);
      b.change([key]);
      if (!b.refetch) b.refetch = Date.now();
    }
    if (!c.teamId && (!key || ![...org.bindings.values()].some((b) => b.issues.has(key))))
      for (const b of org.bindings.values()) b.markUncertain();
  }
  private readonly warnings = new Map<string, number>();
  tick() {
    const now = Date.now();
    for (const org of this.orgs.values()) {
      if (this.active >= 2 || this.stop.signal.aborted) return;
      const waits = org.waits(now);
      if (!org.bindings.size || org.busy || waits === "all") continue;
      const policy = budget(org.level);
      const due = [...org.bindings.values()]
        .filter((b) => waits === "none" || b.readsLive)
        .filter((b) => (b.full !== 0 || now >= org.nextCold) && b.due(now, policy))
        .sort((a, b) => Number(b.firstFill) - Number(a.firstFill) || a.lastAttempt - b.lastAttempt);
      if (
        !due.length &&
        now - org.renewal < 5 * minute &&
        now - org.links < policy.delta &&
        !org.needsLinkFull(now, policy)
      )
        continue;
      const overtake = org.mayOvertake(due[0]);
      if (waits === "background" && !overtake) continue;
      org.busy = true;
      this.active++;
      // Renewal or discovery can fail before the selected team gets its scan.
      if (due[0]) due[0].lastAttempt = now;
      const startsCold = due[0]?.full === 0 || org.hasColdLinks();
      const data = new Data(
        this.bb,
        AbortSignal.any([this.stop.signal, AbortSignal.timeout(120000)]),
        !startsCold && !overtake,
        this.invalidateVersion,
        overtake ? "refresh" : undefined,
      );
      const resets = org.resets;
      void this.refresh(org, data, now, due)
        .catch((error) => {
          const e = failure.safeParse(error).data?.error;
          const code = e?.code ?? "unknown";
          const retryAfterMs = e?.retryAfterMs ?? null;
          const failedAt = Date.now();
          const cold = [...org.bindings.values()].some(
            (b) => (!b.full || !b.linkFull) && b.problem !== "unauthorized",
          );
          org.backgroundUntil = 0;
          const retryInMs =
            code === "rate_limited"
              ? org.refused(retryAfterMs, cold, !startsCold && !overtake)
              : Math.max(30000, retryAfterMs ?? 0);
          if (code === "unauthorized" && resets === org.resets) org.reset();
          org.retry = failedAt + retryInMs;
          const key = JSON.stringify([org.organizationId, code]);
          for (const [id, expires] of this.warnings) {
            if (expires > failedAt) break;
            this.warnings.delete(id);
          }
          if (!this.warnings.has(key) && this.warnings.size < 1024) {
            this.warnings.set(key, failedAt + 30000);
            this.bb.log.warn(
              `Linear refresh failed organizationId=${org.organizationId} code=${code} retryAfterMs=${retryAfterMs} retryInMs=${retryInMs} level=${org.level} cold=${cold}`,
            );
          }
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
    try {
      await this.refreshIssues(org, d, now, due, policy);
    } catch (error) {
      const code = failure.safeParse(error).data?.error.code;
      if (code !== "rate_limited" && code !== "unauthorized")
        for (const b of org.bindings.values()) b.stale = true;
      throw error;
    }
    if (!this.orgs.has(organizationId)) return;
    await this.refreshLinks(org, d, now, policy);
    if (org.level && now - org.lastLimit >= 5 * minute) org.level = 0;
  }
  private async refreshIssues(
    org: Organization,
    d: Data,
    now: number,
    due: Binding[],
    policy: ReturnType<typeof budget>,
  ) {
    const { organizationId } = org;
    if (now - org.renewal >= 5 * minute) await this.renew(org, d, now);
    if (!this.orgs.has(organizationId)) return;
    // Renewal can invalidate every binding after tick chose background priority.
    if (org.hasColdLinks()) d = foreground(d);
    await org.loadTeams(d);
    // One team per turn keeps slow fills from monopolizing a worker or delaying renewal.
    const b = due.find((candidate) => org.bindings.has(candidate.scope.teamId));
    if (b) {
      if (!b.full && org.bindings.size > 1) org.nextCold = now + 1000;

      try {
        await this.refreshTeam(b, d, now, policy);
      } catch (error) {
        const denied = error instanceof MissingGrant;
        if (!denied && failure.safeParse(error).data?.error.code !== "invalid_state_map")
          throw error;
        b.invalidate();
        b.problem = denied ? "unauthorized" : "invalid_state_map";
        b.retry = now + 5 * minute;
        if (denied) {
          org.teams = 0;
          await org.loadTeams(d);
        }
      }
    }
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
      this.invalidateVersion();
      org.reset();
      org.seq = 0;
    }
    org.epoch = feedEpoch;
    org.renewal = now;
  }
  private async refreshTeam(b: Binding, d: Data, now: number, policy: ReturnType<typeof budget>) {
    b.lastAttempt = now;
    if (!b.full) {
      b.coldAttempted = true;
      d = foreground(d);
    }
    const invalidations = b.invalidations;
    const full = b.needsFull(now, policy);
    const delta = b.needsDelta(now, policy);
    const scan: IssueScan = {
      kind: full ? "full" : delta ? "delta" : "targeted",
      before: new Map(b.issues),
      pending: new Map(b.dirty),
      now,
    };
    if (full && b.uncertain) b.lastUncertainScan = now;
    if (b.refetch) b.refetch = now;
    const workflow = b.workflow;
    const uncertainty = b.uncertain;

    const map = full ? await b.loadMap(d) : undefined;
    const ids = [...scan.pending.keys()];
    const query = full ? {} : delta ? { since: new Date(b.delta - minute).toISOString() } : { ids };
    const rows = await d.pages("dataIssues", { ...b.scope, ...query }, 2000);
    // Grant loss and feed resets fence old responses. Ordinary webhooks do not:
    // a new token for the same ID keeps that ID queued for the next window.
    if (b.invalidations !== invalidations) return;
    if (map && workflow === b.workflow) b.setMap(map, true);
    if (full) b.uncertain = b.uncertain === uncertainty ? undefined : { since: now };
    b.problem = undefined;
    this.merge(b, rows, scan);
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
  private consumePending(
    b: Binding,
    rows: Issue[],
    { kind, before, pending }: IssueScan,
    next: Map<string, Issue>,
  ) {
    // A delta can confirm a changed row but cannot prove deletion.
    const fetched = new Set(rows.map((row) => row.id));
    for (const [id, token] of pending) {
      if (b.dirty.get(id) !== token) continue;
      if (kind === "delta" && !fetched.has(id)) continue;
      b.dirty.delete(id);
      if (kind === "targeted" && before.get(id) === next.get(id)) next.delete(id);
    }
    if (kind === "full")
      for (const [id, row] of b.issues)
        if (before.get(id) !== row || b.dirty.has(id)) next.set(id, row);
  }
  private merge(b: Binding, rows: Issue[], scan: IssueScan) {
    const { kind, now } = scan;
    const full = kind === "full";
    const next = full ? new Map<string, Issue>() : new Map(b.issues);
    this.consumePending(b, rows, scan, next);
    b.refetch = b.dirty.size ? now : 0;

    if (full) b.truncated = false;
    this.applyRows(b, next, rows);
    const changed = diff(b.issues, next, (x) => x.id);
    b.issues = next;
    if (full) {
      b.full = now;
      b.coldAttempted = false;
    }
    if (kind !== "targeted") b.delta = now;
    b.stale = false;
    if (changed.length) b.change(changed);
    if (!b.readsLive) b.forgetLive();
  }
  private async refreshLinks(
    org: Organization,
    d: Data,
    now: number,
    policy: ReturnType<typeof budget>,
    retry = false,
  ) {
    const full = org.needsLinkFull(now, policy);
    if (!retry && !full && now - org.links < policy.delta) return;
    if (org.hasColdLinks()) d = foreground(d);
    const all = [...org.bindings.values()];
    try {
      await this.scanLinks(org, d, now, full, all);
    } catch (error) {
      org.linkStale = true;
      if (!(error instanceof MissingGrant)) throw error;
      // Discovery can distinguish a revoked team from installation loss.
      if (retry) fail("unavailable");
      org.teams = 0;
      await org.loadTeams(d);
      if (org.sameBindings(all)) fail("unavailable");
      await this.refreshLinks(org, d, now, policy, true);
    }
  }
  private async scanLinks(org: Organization, d: Data, now: number, full: boolean, all: Binding[]) {
    const { organizationId } = org;
    const bindings = all.filter((b) => b.problem !== "unauthorized");
    const dirtySeq = org.linkDirtySeq;
    const generation = org.linkGeneration;
    const source = full ? "full" : "delta";
    if (this.prefix && bindings.length) {
      for (const b of bindings) b.linkJournal = new Map();
      try {
        const rows = await d.pages("dataAttachments", {
          organizationId,
          teamIds: bindings.map((b) => b.scope.teamId),
          urlPrefix: this.prefix,
          ...(full ? {} : { since: new Date(org.links - minute).toISOString() }),
        });
        if (generation !== org.linkGeneration || !org.sameBindings(all)) return;
        for (const b of bindings) applyLinks(b, rows, source);
      } finally {
        for (const b of bindings) b.linkJournal = undefined;
      }
    }
    org.linkStale = false;
    org.links = now;
    if (full) org.confirmLinkFull(bindings, now, dirtySeq);
  }
}
