import { CloudError } from "./connection.ts";
import type { Binding, Journal } from "./store.ts";
import { identity, snapshot, sourceKey } from "./store.ts";
import {
  allowReply,
  inclusion,
  running,
  needsInput,
  repoForGitRemote,
  type Session,
  type Principal,
} from "./metadata.ts";
import { restSession, type Details } from "./api.ts";
import { Archives } from "./archive.ts";
import { Live, promptText } from "./live.ts";
import type {
  CloudHost,
  Connection,
  Network,
  Turn,
  Launch,
  Identity,
  Transcript,
} from "./types.ts";

const POLL = 30_000;
const FULL = 300_000;
const OVERLAP = 60_000;
const timing = (job: Session) => (running(job) || needsInput(job) ? 0 : job.archived ? 2 : 1);
const isEligible = (b: Binding | undefined) => b?.access === "eligible" || b?.access === "draft";
export interface Options {
  host: CloudHost;
  store: Journal;
  network: Network;
  who: Principal;
  signal: AbortSignal;
  notify: (threadId?: string) => void;
  filter?: ReadonlySet<string>;
}
const warning = "Devin Cloud is unavailable. History may be out of date.";
export const describeError = (e: unknown) => (e instanceof CloudError ? e.message : warning);
function safeLinks(info: Details) {
  return info.pull_requests
    .map((r) => r.pr_url)
    .filter((url) => {
      try {
        const u = new URL(url);
        return u.protocol === "https:" && !u.username && !u.password;
      } catch {
        return false;
      }
    })
    .slice(0, 20);
}
function wantsLiveUpdates(row: Binding, job: Session) {
  return !row.archived && job.lifecycle !== "suspended" && (running(job) || needsInput(job));
}
function changed(row: Binding, old?: Binding) {
  return (
    !old ||
    old.title !== row.title ||
    old.updatedAt !== row.updatedAt ||
    old.access !== row.access ||
    old.archived !== row.archived ||
    old.state !== row.state ||
    old.readOnly !== row.readOnly
  );
}
export class CloudSync {
  private readonly opts: Options;
  readonly archives: Archives;
  private readonly live = new Map<string, Live>();
  private readonly attaching = new Map<string, Promise<Live>>();
  private readonly failures = new Map<string, string>();
  private readonly generations = new Map<string, number>();
  private readonly hydrating = new Map<string, Promise<void>>();
  private connection: Connection | undefined;
  private opening: Promise<Connection> | undefined;
  private projectId: string;
  private lastFull = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scan: Promise<void> | undefined;
  private again = false;
  private errors = 0;
  private stopped = false;
  private readonly resolving = new Map<string, number>();
  private readonly interrupted = new Set<string>();
  private lastScan = 0;
  private partial = false;
  private status: string | null = "Connecting to Devin Cloud…";
  private catalog: ReadonlySet<string> | null = null;
  private listed = false;
  private creating = 0;
  constructor(opts: Options) {
    this.opts = opts;
    this.projectId = opts.store.connect(
      opts.who,
      (projectId) => opts.host.externalSessions.project({ name: "Devin Cloud", projectId }),
      opts.host.externalSessions.compatibility,
      opts.filter,
    );
    this.archives = new Archives({
      store: opts.store,
      detail: (id) => this.detail(id),
      write: (id, value) => {
        opts.host.externalSessions.assertOwner();
        return opts.network.api.setArchived(opts.who, id, value);
      },
      verify: (ref) => this.validate(ref),
      project: (row, archived) => this.reflect(row, archived),
      notify: () => opts.notify(),
      refresh: () => this.refreshSoon(),
    });
    opts.signal.addEventListener("abort", () => this.dispose(), { once: true });
  }
  private guard() {
    if (this.stopped || this.opts.signal.aborted)
      throw new CloudError("This Cloud connection is no longer active.");
  }
  get connected() {
    return !this.stopped && this.listed && this.connection?.connected === true;
  }
  summary() {
    return {
      online: this.connected,
      lastSync: this.lastScan,
      issue: this.status,
      partial: this.partial,
      projectId: this.projectId,
    };
  }
  view(threadId: string) {
    const row = this.opts.store.forThread(threadId);
    if (!row || row.access === "revoked") return null;
    const live = this.live.get(row.id);
    return {
      sessionId: row.id,
      archived: row.archived,
      state: row.state,
      access: row.access,
      readOnly: row.readOnly,
      syncedAt: row.syncedAt,
      incomplete: row.incomplete,
      repos: row.repos,
      prs: row.prs,
      background: live?.background ?? 0,
      deliveryUncertain: this.opts.store.uncertain(threadId),
      issue: this.failures.get(row.id) ?? null,
    };
  }
  async start() {
    await this.sync(true);
    this.archives.schedule();
  }
  private refreshSoon() {
    if (this.stopped) return;
    if (this.scan) {
      this.again = true;
      return;
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(true), 500);
    this.timer.unref?.();
  }
  private schedule() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const delay = this.again
      ? 500
      : this.errors
        ? Math.min(POLL * 10, 5000 * 2 ** Math.min(6, this.errors))
        : POLL;
    this.again = false;
    this.timer = setTimeout(() => void this.sync(), delay);
    this.timer.unref?.();
  }
  sync(force = false) {
    if (this.scan) {
      if (force) this.again = true;
      return this.scan;
    }
    clearTimeout(this.timer);
    this.scan = this.discover(force)
      .catch((error) => {
        if (this.stopped) return;
        this.errors++;
        this.listed = false;
        this.status = describeError(error);
        this.opts.host.modelsChanged();
      })
      .finally(() => {
        this.scan = undefined;
        if (!this.stopped) {
          this.opts.notify();
          this.schedule();
        }
      });
    return this.scan;
  }
  private async directory() {
    this.guard();
    if (this.connection?.connected) return this.connection;
    if (this.opening) return this.opening;
    const task = this.opts.network
      .open(
        (packet) => {
          if (packet.id !== undefined) this.connection?.unsupported(packet.id);
        },
        () => {
          if (this.stopped) return;
          this.listed = false;
          this.status = warning;
          this.opts.notify();
          this.opts.host.modelsChanged();
          if (!this.scan) this.refreshSoon();
        },
      )
      .then((c) => {
        if (this.stopped) {
          c.dispose();
          throw new CloudError(warning);
        }
        this.connection = c;
        return c;
      });
    this.opening = task;
    try {
      return await task;
    } finally {
      this.opening = undefined;
    }
  }
  private async list(since?: number) {
    const connection = await this.directory();
    const records = new Map<string, Session>();
    let skipped = 0;
    for await (const page of connection.list(this.opts.who.org, since)) {
      this.guard();
      skipped += page.skipped;
      for (const job of page.sessions) {
        if (this.opts.filter && !this.opts.filter.has(job.id)) continue;
        if ((records.get(job.id)?.updatedAt ?? -1) <= job.updatedAt) records.set(job.id, job);
      }
    }
    return { records, skipped };
  }
  private async httpDirectory(since?: number) {
    const records = new Map<string, Details>();
    const { network, who, filter } = this.opts;
    for await (const page of network.api.sessions(who, since)) {
      this.guard();
      for (const info of page) {
        if (info.org_id !== who.org || (filter && !filter.has(info.session_id))) continue;
        const previous = records.get(info.session_id);
        if (!previous || previous.updated_at <= info.updated_at) records.set(info.session_id, info);
      }
    }
    return records;
  }
  private addRestOnly(records: Map<string, Session>, summaries: Map<string, Details> | null) {
    const { who, store } = this.opts;
    if (summaries)
      for (const info of summaries.values()) {
        if (records.has(info.session_id)) continue;
        const old = store.get(info.session_id);
        const job = restSession(info, who, this.catalog);
        if (job && (!old || old.fromRest)) records.set(job.id, job);
      }
  }
  private async processJobs(
    records: Map<string, Session>,
    summaries: Map<string, Details> | null,
    full: boolean,
  ) {
    const { store } = this.opts;
    const jobs = Array.from(records.values()).sort(
      (a, b) => timing(a) - timing(b) || b.updatedAt - a.updatedAt,
    );
    let complete = !this.partial;
    const queue = jobs.map((job) => async () => {
      try {
        await this.accept(job, full, summaries?.get(job.id));
      } catch (e) {
        complete = false;
        if (this.stopped) return;
        if (store.get(job.id)) this.warn(job.id, describeError(e));
        else if (e instanceof CloudError) this.status ??= e.message;
      }
    });
    if (full)
      for (const old of store.all()) {
        if (!records.has(old.id) && old.access !== "draft")
          queue.push(async () => {
            if (this.opts.filter && !this.opts.filter.has(old.id)) return;
            try {
              const latest = store.get(old.id);
              if (!latest || latest.updatedAt !== old.updatedAt) return;
              if (latest.access === "revoked") {
                await this.revoke(latest);
                return;
              }
              if (latest.access !== "assigned-away") await this.pause(latest, "unverified");
              await this.detail(old.id);
            } catch {
              complete = false;
            }
          });
      }
    await this.runQueue(queue);
    return complete && !this.partial;
  }
  private async runQueue(queue: (() => Promise<void>)[]) {
    const jobs = queue.values();
    const take = (): Promise<void> => {
      this.guard();
      const job = jobs.next();
      return job.done ? Promise.resolve() : job.value().then(take);
    };
    await Promise.all(Array.from({ length: Math.min(queue.length, 4) }, take));
    this.guard();
  }
  private async discover(force: boolean) {
    this.guard();
    const { store, who, host, network } = this.opts;
    const started = Date.now();
    const previous = store.connection();
    const full = force || !this.lastFull || started - this.lastFull >= FULL;
    this.projectId = host.externalSessions.project({
      name: "Devin Cloud",
      projectId: this.projectId,
    });
    await host.externalSessions.checkProject?.(this.projectId);
    this.guard();
    const since = !full && previous?.through_ms ? previous.through_ms - OVERLAP : undefined;
    const catalog = full
      ? network.api.automations(who).catch(() => null)
      : Promise.resolve(this.catalog);
    const metadata = this.httpDirectory(since).catch(() => null);
    let result;
    try {
      result = await this.list(since);
    } catch (error) {
      this.catalog = await catalog;
      this.guard();
      const http = await metadata;
      if (http) await this.passiveFallback(http);
      throw error;
    }
    this.catalog = await catalog;
    const summaries = await metadata;
    this.guard();
    const { records, skipped } = result;
    this.addRestOnly(records, summaries);
    const wasOnline = this.connected;
    this.listed = true;
    this.errors = 0;
    this.status = null;
    this.partial = skipped > 0 || this.catalog === null || !summaries;
    if (!wasOnline) host.modelsChanged();
    if (await this.processJobs(records, summaries, full)) {
      if (full) this.lastFull = started;
      store.checkpoint(started);
    } else this.partial = true;
    this.lastScan = Date.now();
    if (this.partial)
      this.status ??= "Some Devin sessions could not be verified. Check permissions and retry.";
  }
  private async passiveFallback(records: Map<string, Details>) {
    const { who, store } = this.opts;
    const queue = Array.from(records.values(), (info) => async () => {
      const row = store.get(info.session_id);
      if (
        !row ||
        row.access !== "eligible" ||
        info.org_id !== who.org ||
        info.updated_at < row.updatedAt ||
        this.live.get(row.id)?.working
      )
        return;
      if (
        info.user_id !== who.user &&
        !(info.automation_id && this.catalog?.has(info.automation_id))
      )
        return;
      try {
        await this.hydrate({ ...row, updatedAt: info.updated_at }, info);
      } catch (error) {
        if (!this.stopped && store.get(row.id)?.access === "eligible")
          this.warn(row.id, describeError(error));
      }
    });
    await this.runQueue(queue);
  }
  private async detail(id: string) {
    try {
      const data = await this.opts.network.api.detail(this.opts.who, id);
      this.guard();
      return data;
    } catch (error) {
      if (
        !this.stopped &&
        error instanceof CloudError &&
        (error.code === 403 || error.code === 410)
      ) {
        const old = this.opts.store.get(id);
        if (old) await this.revoke(old);
      }
      throw error;
    }
  }
  private detach(id: string, finish = false) {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    this.live.get(id)?.dispose(finish);
    if (finish && this.interrupted.delete(id)) {
      const row = this.opts.store.get(id);
      if (row)
        this.opts.host.emit(row.threadId, [{ kind: "turn.boundary", status: "interrupted" }]);
    }
    this.live.delete(id);
    this.attaching.delete(id);
    this.hydrating.delete(id);
  }
  private async revoke(row: Binding) {
    this.detach(row.id);
    const next: Binding = {
      ...row,
      access: "revoked",
      archived: true,
      title: "",
      repos: [],
      prs: [],
      readOnly: true,
    };
    this.opts.store.save(next);
    await this.archives.reconcile(next, row);
    await this.opts.host.externalSessions.revoke(identity(row));
    this.opts.store.forget(row.threadId);
    this.opts.notify(row.threadId);
  }
  private checkLocalArchive(id: string) {
    // Older BB can commit a local archive while the listener is offline.
    // Only a recorded operation authorizes a write back to Devin on restart.
    return (
      this.failures.has(id) || (!this.lastScan && this.opts.host.externalSessions.compatibility)
    );
  }
  private async pause(row: Binding, reason: "assigned-away" | "unverified") {
    if (row.access === reason) {
      if (reason === "assigned-away" && this.checkLocalArchive(row.id)) {
        await this.reflect(row, true);
        this.failures.delete(row.id);
      }
      return;
    }
    this.detach(row.id, true);
    this.failures.delete(row.id);
    const next: Binding = { ...row, access: reason, readOnly: true };
    this.opts.store.save(next);
    await this.archives.reconcile(next, row);
    if (reason === "assigned-away") await this.reflect(next, true);
    this.opts.notify(row.threadId);
  }
  warn(id: string, message: string) {
    this.failures.set(id, message);
    const row = this.opts.store.get(id);
    if (row) this.opts.notify(row.threadId);
  }
  private async reflect(row: Binding, archived: boolean, old?: Binding) {
    await this.opts.host.externalSessions.reflect({
      ...identity(row),
      archived,
      title: row.title,
      previousTitle: old?.title,
    });
    if (archived && !this.archives.held(row.id)) this.detach(row.id, true);
    this.opts.notify(row.threadId);
  }
  private async eligible(job: Session, old?: Binding) {
    const reason = inclusion(job, this.opts.who, this.catalog);
    if (reason === "unknown") {
      this.partial = true;
      if (old) await this.pause(old, "unverified");
      return false;
    }
    if (reason === "other") {
      if (old && old.access !== "assigned-away") await this.pause(old, "unverified");
      if (old) {
        await this.detail(old.id);
        const latest = this.opts.store.get(old.id);
        if (latest?.updatedAt === old.updatedAt) await this.pause(latest, "assigned-away");
      }
      return false;
    }
    return true;
  }
  private async accept(job: Session, full: boolean, summary?: Details) {
    const { who, store, host } = this.opts;
    const old = store.get(job.id);
    if (!old && this.creating) {
      this.partial = true;
      return;
    }
    if (old?.access === "revoked") {
      await this.revoke(old);
      return;
    }
    if (old && old.updatedAt > job.updatedAt) return;
    if (!(await this.eligible(job, old))) return;
    this.guard();
    if (store.get(job.id)?.updatedAt !== old?.updatedAt) return;
    const threadId =
      old?.threadId ??
      (await host.externalSessions.bind({
        projectId: this.projectId,
        providerThreadId: job.id,
        title: job.title,
        createdAt: job.createdAt,
        archived: job.archived,
      }));
    this.guard();
    const row = snapshot(job, threadId, !allowReply(job, who), old);
    store.save(row);
    await this.archives.reconcile(row, old);
    if (changed(row, old) || this.checkLocalArchive(row.id) || (full && this.archives.held(row.id)))
      await this.reflect(row, this.archives.held(row.id) || row.archived, old);
    const attach = wantsLiveUpdates(row, job);
    if (attach) await this.attach(row);
    else if (row.lifecycle === "suspended") this.detachIdle(row.id);
    await this.refreshHistory(row, full, summary);
    if (this.opts.store.get(job.id)?.access !== "eligible") return;
    this.outcome(old, row, attach, job.createdAt);
  }
  private detachIdle(id: string) {
    const live = this.live.get(id);
    if (live && !live.busy && !live.working) this.detach(id);
  }
  private async refreshHistory(row: Binding, full: boolean, summary?: Details) {
    const { store } = this.opts;
    if (row.incomplete || row.hydratedThrough < row.updatedAt || (full && summary)) {
      const info = summary ?? (await this.detail(row.id));
      this.guard();
      const current = store.get(row.id);
      if (current?.updatedAt !== row.updatedAt || current.access !== "eligible") return;
      if (!this.live.get(row.id)?.working) await this.hydrate(current, info);
    }
  }
  private outcome(old: Binding | undefined, row: Binding, attach: boolean, createdAt: number) {
    const live = this.live.get(row.id);
    const resumed = this.interrupted.delete(row.id);
    if (live?.working) return;
    const status = row.state === "error" ? "failed" : "completed";
    if (resumed) {
      this.opts.host.emit(row.threadId, [{ kind: "turn.boundary", status }]);
      this.failures.delete(row.id);
      return;
    }
    const streamed = this.resolving.get(row.id);
    if (streamed && row.lastTurn !== old?.lastTurn) this.resolving.delete(row.id);
    if (streamed && Date.now() - streamed < OVERLAP) return;
    if (attach || row.archived || this.archives.held(row.id)) return;
    if (!old) {
      const previousScan = this.opts.store.connection()?.through_ms;
      if (!previousScan || createdAt < previousScan) return;
    } else if (old.access !== "eligible") return;
    if (row.lastTurn && old?.lastTurn !== row.lastTurn)
      this.opts.host.emit(row.threadId, [{ kind: "turn.open" }, { kind: "turn.boundary", status }]);
  }
  private async hydrate(row: Binding, info: Details) {
    const pending = this.hydrating.get(row.id);
    if (pending) {
      await pending;
      return;
    }
    const generation = this.generations.get(row.id);
    const { store, host, network, who } = this.opts;
    const current = () => {
      this.guard();
      const latest = store.get(row.id);
      if (
        !latest ||
        latest.access !== "eligible" ||
        this.generations.get(row.id) !== generation ||
        latest.updatedAt > row.updatedAt
      )
        return undefined;
      return latest;
    };
    const task = (async () => {
      if (!current()) return;
      if (row.incomplete || row.hydratedThrough < row.updatedAt) {
        for await (const messages of network.api.messages(who, row.id)) {
          if (!current() || this.live.get(row.id)?.working) return;
          const entries: Transcript[] = messages
            .filter((m) => !store.isEcho(row.threadId, m.event_id))
            .map((m) =>
              m.source === "devin"
                ? {
                    role: "assistant",
                    text: m.message,
                    id: sourceKey("agent", m.event_id),
                    createdAt: m.created_at,
                  }
                : {
                    role: "user",
                    text: m.message,
                    id: sourceKey("user", m.event_id),
                    createdAt: m.created_at,
                    author: m.username ?? m.user_id ?? undefined,
                  },
            );
          if (entries.length) await host.externalSessions.replay({ ...identity(row), entries });
        }
      }
      const latest = current();
      if (!latest) return;
      const prs = safeLinks(info);
      store.save({ ...latest, prs, incomplete: false, hydratedThrough: row.updatedAt });
      this.failures.delete(row.id);
      if (latest.incomplete || JSON.stringify(prs) !== JSON.stringify(latest.prs))
        this.opts.notify(row.threadId);
    })();
    this.hydrating.set(row.id, task);
    try {
      await task;
    } finally {
      if (this.hydrating.get(row.id) === task) this.hydrating.delete(row.id);
    }
  }
  private async attach(row: Binding, draft?: Connection) {
    const prior = this.attaching.get(row.id);
    if (prior) return prior;
    const existing = this.live.get(row.id);
    if (existing?.ready) return existing;
    const { store, network, host, notify } = this.opts;
    const current = () => !this.stopped && this.live.get(row.id) === peer;
    const peer: Live = new Live({
      host,
      store,
      row,
      network,
      current,
      changed: () => notify(row.threadId),
      lost: () => {
        if (!current()) return;
        this.live.delete(row.id);
        if (peer.working) {
          this.interrupted.add(row.id);
          this.warn(row.id, warning);
        }
        if (peer.working || peer.background) this.refreshSoon();
      },
      validate: async () => {
        await this.validate(identity(row));
      },
      finished: (state) => {
        if (!current()) return;
        const latest = store.get(row.id);
        this.resolving.set(row.id, Date.now());
        if (latest && isEligible(latest))
          store.save({
            ...latest,
            state:
              state.reason === "error"
                ? "error"
                : state.state === "requires_action"
                  ? "blocked"
                  : "finished",
            syncedAt: Date.now(),
          });
        notify(row.threadId);
        this.refreshSoon();
      },
      warn: (message) => this.warn(row.id, message),
    });
    this.live.set(row.id, peer);
    const task = peer.connect(draft).then(() => peer);
    this.attaching.set(row.id, task);
    try {
      const active = await task;
      if (this.failures.get(row.id) === warning) this.failures.delete(row.id);
      return active;
    } catch (error) {
      if (current()) this.detach(row.id);
      throw error;
    } finally {
      if (this.attaching.get(row.id) === task) this.attaching.delete(row.id);
    }
  }
  private row(ref: Identity) {
    this.guard();
    this.opts.host.externalSessions.assertOwner();
    const row = this.opts.store.get(ref.providerThreadId);
    if (
      !row ||
      row.threadId !== ref.threadId ||
      !isEligible(row) ||
      row.readOnly ||
      (this.opts.filter && !this.opts.filter.has(row.id))
    )
      throw new CloudError("This Devin session is read-only or no longer synced.");
    if (!this.connected) throw new CloudError(warning);
    return row;
  }
  async validate(ref: Identity) {
    const row = this.row(ref);
    if (row.access === "draft" && this.live.get(row.id)?.ready) return row;
    const { records } = await this.list();
    const job =
      records.get(row.id) ??
      (row.fromRest ? restSession(await this.detail(row.id), this.opts.who, this.catalog) : null);
    if (!job) throw new CloudError("Unable to verify this Devin session.");
    if (
      job.automation &&
      job.creator !== this.opts.who.user &&
      !job.assignees?.includes(this.opts.who.user)
    )
      this.catalog = await this.opts.network.api.automations(this.opts.who).catch(() => null);
    const reason = inclusion(job, this.opts.who, this.catalog);
    const current = this.row(ref);
    if (reason === "other" || reason === "unknown") {
      if (reason === "other") await this.detail(row.id);
      await this.pause(current, reason === "other" ? "assigned-away" : "unverified");
      throw new CloudError(
        "This session is no longer assigned to you or access could not be verified.",
      );
    }
    if (job.updatedAt < current.updatedAt)
      throw new CloudError("Waiting for Devin’s latest session state.");
    const next = snapshot(job, row.threadId, !allowReply(job, this.opts.who), current);
    this.opts.store.save(next);
    await this.archives.reconcile(next, current);
    if (next.archived !== current.archived && !this.archives.held(next.id))
      await this.reflect(next, next.archived, current);
    return this.row(ref);
  }
  checkSend(params: Identity & { input: Turn["input"] }) {
    const row = this.row(params);
    promptText(params.input);
    if (this.archives.held(row.id) || row.archived)
      throw new CloudError("Undo Settle or reopen this session before sending.");
    if (this.opts.store.uncertain(row.threadId))
      throw new CloudError("Check the previous delivery in Devin first.");
  }
  async send(params: Turn) {
    this.checkSend(params);
    const row = await this.validate(params);
    this.checkSend(params);
    const peer = await this.attach(row);
    this.checkSend(params);
    await peer.send(params);
    const current = this.opts.store.get(row.id);
    if (current?.access === "draft") {
      this.opts.store.save({ ...current, access: "eligible", state: "working", incomplete: true });
      this.opts.notify(row.threadId);
      this.refreshSoon();
    }
  }
  async stop(ref: Identity) {
    const row = this.row(ref);
    const peer = this.live.get(row.id);
    if (!peer?.ready || !peer.working)
      throw new CloudError("No live connection to the current turn.");
    const latest = await this.validate(ref);
    if (
      this.live.get(row.id) !== peer ||
      row.lastTurn !== latest.lastTurn ||
      this.archives.held(row.id)
    )
      throw new CloudError("The session changed. Check the current turn.");
    await peer.interrupt();
  }
  async prepare(params: Launch) {
    this.creating++;
    try {
      return await this.createDraft(params);
    } finally {
      this.creating--;
    }
  }
  private async createDraft(params: Launch) {
    this.guard();
    if (!this.connected)
      throw new CloudError("Connect Devin Cloud in Settings → Devin before sending.");
    if (this.opts.filter)
      throw new CloudError("Starting work is disabled in a session-limited QA connection.");
    promptText(params.input);
    const { host, who, store, network } = this.opts;
    const repo = repoForGitRemote(params.gitRemoteUrl);
    let active: Live | undefined;
    const draft = await network.open(
      (p) => active?.receive(p),
      () => active?.closed(),
    );
    try {
      const id = await draft.draft(who, repo);
      this.guard();
      const createdAt = Date.now();
      const threadId = await host.externalSessions.bind({
        threadId: params.threadId,
        projectId: params.projectId,
        providerThreadId: id,
        createdAt,
        title: "Devin Cloud session",
        archived: false,
      });
      this.guard();
      const row: Binding = {
        id,
        threadId,
        title: "Devin Cloud session",
        state: "draft",
        lifecycle: null,
        updatedAt: 0,
        lastTurn: null,
        archived: false,
        archivedAt: null,
        remoteArchived: false,
        access: "draft",
        readOnly: false,
        repos: repo ? [repo] : [],
        prs: [],
        syncedAt: createdAt,
        hydratedThrough: 0,
        incomplete: false,
        childCount: 0,
      };
      store.save(row);
      active = await this.attach(row, draft);
      return { providerThreadId: id };
    } catch (error) {
      draft.dispose();
      throw error;
    }
  }
  resume(ref: Identity) {
    this.row(ref);
    return { providerThreadId: ref.providerThreadId };
  }
  async recover(threads: readonly Identity[]) {
    if (!threads.length) return [];
    if (this.scan) await this.scan;
    if (!this.connected) return [];
    return threads
      .filter((ref) => {
        const row = this.opts.store.forThread(ref.threadId);
        return (
          row?.id === ref.providerThreadId &&
          row.access === "eligible" &&
          this.live.get(row.id)?.working
        );
      })
      .map((ref) => ref.threadId);
  }
  forget(threadId: string) {
    const row = this.opts.store.forThread(threadId);
    if (row) {
      this.detach(row.id);
      this.generations.delete(row.id);
      this.failures.delete(row.id);
      this.interrupted.delete(row.id);
      this.resolving.delete(row.id);
    }
    this.opts.store.forget(threadId);
  }
  dispose() {
    if (this.stopped) return;
    this.stopped = true;
    clearTimeout(this.timer);
    this.archives.dispose();
    this.connection?.dispose();
    for (const session of this.live.values()) session.dispose();
    this.live.clear();
  }
}
