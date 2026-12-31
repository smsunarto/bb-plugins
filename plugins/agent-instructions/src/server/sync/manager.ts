import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { composeDevinAgentsMd } from "../../core/devin-text.ts";
import type { SourceStore } from "../source/store.ts";
import { throwIfAborted } from "../../core/abort.ts";
import {
  conflictTimestamp,
  sameManifest,
  sanitizeSlug,
  type SyncManifest,
  type WalkResult,
} from "../../core/sync-paths.ts";
import { writeJsonAtomic } from "../../files/json.ts";
import { planSync, type SyncPlan } from "../../core/reconcile.ts";
import {
  assertPullBudget,
  buildPushWriteSpecs,
  classifyServerPulls,
  computeNextBase,
  projectPullBudget,
  type FetchedHostFile,
} from "../../core/pulls.ts";
import {
  applyServerPulls,
  fetchHostFiles,
  hostCallOptions,
  HostSlotSemaphore,
  pushToHost,
  type HostClient,
} from "./transfer.ts";

export type HostSyncStatus = {
  hostId: string;
  hostName: string;
  mirrorDir: string | null;
  lastSyncedAt: number | null;
  lastError: string | null;
};

type PersistedSyncState = {
  version: 1;
  syncedAt: number;
  files: SyncManifest;
};

const PERIODIC_RECONCILE_MS = 5 * 60_000;
const WORKER_EXIT_BASE_DELAY_MS = 1_000;
const WORKER_EXIT_MAX_DELAY_MS = 60_000;
const MAX_CAS_RETRIES = 2;
const MAX_CONCURRENT_HOSTS = 4;

function isSafeHostId(hostId: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(hostId);
}

function stateFilePath(syncStateDir: string, hostId: string): string {
  if (!isSafeHostId(hostId)) throw new Error(`Invalid host id: ${JSON.stringify(hostId)}`);
  return join(syncStateDir, `${hostId}.json`);
}

async function readBaseManifest(syncStateDir: string, hostId: string): Promise<SyncManifest> {
  try {
    const parsed = JSON.parse(
      await readFile(stateFilePath(syncStateDir, hostId), "utf8"),
    ) as PersistedSyncState;
    if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object") {
      return Object.assign(Object.create(null) as SyncManifest, parsed.files);
    }
  } catch {
    // Cold start: empty base manifest.
  }
  return Object.create(null) as SyncManifest;
}

async function writeBaseManifest(
  syncStateDir: string,
  tmpDir: string,
  hostId: string,
  files: SyncManifest,
): Promise<void> {
  const payload: PersistedSyncState = { version: 1, syncedAt: Date.now(), files };
  await writeJsonAtomic(stateFilePath(syncStateDir, hostId), tmpDir, payload, { pretty: true });
}

class MirrorSyncManager {
  private readonly bb: BbPluginApi;
  private readonly store: SourceStore;
  private readonly host: HostClient;
  private readonly workerExitBaseDelayMs: number;
  private readonly syncStateDir: string;
  private readonly hostSlots = new HostSlotSemaphore(MAX_CONCURRENT_HOSTS);

  private primaryHostId: string | null | undefined;
  private started = false;
  private disposed = false;
  private serviceSignal: AbortSignal | undefined;
  private inFlightReload: Promise<void> | null = null;

  private readonly mirrorDirs = new Map<string, string>();
  private readonly hostNames = new Map<string, string>();
  private readonly hostStatus = new Map<string, HostSyncStatus>();
  private readonly inFlight = new Set<string>();
  private readonly pendingAgain = new Set<string>();
  private readonly pendingWatch = new Set<string>();
  private readonly hostPromises = new Map<string, Promise<void>>();
  private readonly workerExitAttempts = new Map<string, number>();
  private readonly workerExitTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(args: {
    bb: BbPluginApi;
    store: SourceStore;
    host: HostClient;
    workerExitBaseDelayMs?: number;
  }) {
    this.bb = args.bb;
    this.store = args.store;
    this.host = args.host;
    this.workerExitBaseDelayMs = args.workerExitBaseDelayMs ?? WORKER_EXIT_BASE_DELAY_MS;
    this.syncStateDir = join(args.store.pluginDir, "sync-state");
    this.registerLifecycle();
  }

  private registerLifecycle(): void {
    // Register lifecycle background service (host RPC calls cannot run before the factory finishes).
    this.bb.background.service("mirror-sync", {
      start: (signal) => this.runService(signal),
    });

    this.bb.events.on("experimental_host.deleted", ({ host: deletedHost }) => {
      void this.removeBase(deletedHost.id);
    });
  }

  private clearWorkerExitTimer(hostId: string): void {
    const timer = this.workerExitTimers.get(hostId);
    if (timer) {
      clearTimeout(timer);
      this.workerExitTimers.delete(hostId);
    }
  }

  private clearAllWorkerExitTimers(): void {
    for (const timer of this.workerExitTimers.values()) clearTimeout(timer);
    this.workerExitTimers.clear();
  }

  // Coalesce concurrent server disk reloads and skip them when the source watcher confirms disk is clean.
  private async ensureFreshServerState(force: boolean): Promise<void> {
    if (!force && this.store.isDiskClean()) return;
    if (!this.inFlightReload) {
      this.inFlightReload = this.store
        .reloadFromDisk("disk")
        .then(() => undefined)
        .finally(() => {
          this.inFlightReload = null;
        });
    }
    await this.inFlightReload;
  }

  private async removeBase(hostId: string): Promise<void> {
    if (!isSafeHostId(hostId)) return;
    await unlink(stateFilePath(this.syncStateDir, hostId)).catch(() => undefined);
    this.mirrorDirs.delete(hostId);
    this.hostNames.delete(hostId);
    this.hostStatus.delete(hostId);
    this.workerExitAttempts.delete(hostId);
    this.clearWorkerExitTimer(hostId);
  }

  private async resolvePrimaryHostId(): Promise<string | null> {
    if (this.primaryHostId !== undefined) return this.primaryHostId;
    try {
      const cfg = await this.bb.sdk.system.config();
      this.primaryHostId = cfg.primaryHostId ?? null;
      return this.primaryHostId;
    } catch {
      // Do not permanently cache null on a transient failure; retry on next call.
      return null;
    }
  }

  private async refreshHostNames(): Promise<void> {
    const hosts = await this.bb.sdk.hosts.list().catch(() => []);
    for (const h of hosts) this.hostNames.set(h.id, h.name);
  }

  private logSnapshotWarnings(hostId: string, snapshot: WalkResult): void {
    if (snapshot.symlinks.length > 0) {
      this.bb.log.warn(
        `sync(${hostId}): ignored symlinks in mirror: ${snapshot.symlinks.slice(0, 5).join(", ")}`,
      );
    }
    if (snapshot.tooLarge.length > 0) {
      this.bb.log.warn(
        `sync(${hostId}): ignored oversized files in mirror: ${snapshot.tooLarge.slice(0, 5).join(", ")}`,
      );
    }
  }

  /** Throws while the source guard blocks boot: nothing mirror-syncs into or out of a blocked `source/`. */
  private assertSyncAllowed(): void {
    const blocked = this.store.blocked();
    if (blocked) throw new Error(`Mirror sync blocked: ${blocked}`);
  }

  private async applyPullsLocked(args: {
    hostId: string;
    hostSlug: string;
    serverBefore: SyncManifest;
    snapshotManifest: SyncManifest;
    plan: SyncPlan;
    fetched: ReadonlyMap<string, FetchedHostFile>;
  }): Promise<{ serverAfterPull: SyncManifest; extraConflictPushes: string[] }> {
    const { hostId, hostSlug, serverBefore, snapshotManifest, plan, fetched } = args;
    const extraConflictPushes: string[] = [];
    const serverAfterPull = await this.store.withLock(async () => {
      // Re-check inside the lock so a blocked store never writes into source/.
      this.assertSyncAllowed();
      await this.store.reloadUnlocked("disk");
      const currentServer = this.store.manifest();
      const classified = classifyServerPulls(currentServer, serverBefore, plan, fetched);
      assertPullBudget(hostId, projectPullBudget(currentServer, classified));

      const applied = await applyServerPulls({
        sourceDir: this.store.sourceDir,
        tmpDir: this.store.tmpDir,
        hostId,
        hostSlug,
        currentServer,
        snapshotManifest,
        classified,
        log: this.bb.log,
      });
      extraConflictPushes.push(...applied.extraConflictPushes);
      plan.pushWrites.push(...applied.racePushWrites);
      plan.pushDeletes.push(...applied.racePushDeletes);

      if (applied.serverMutated) {
        await this.store.reloadUnlocked("sync", hostId);
      }
      return this.store.manifest();
    });
    return { serverAfterPull, extraConflictPushes };
  }

  private async fetchHostSnapshot(hostId: string, ensureWatchFirst: boolean, signal?: AbortSignal) {
    const snapshot = await this.host.call(
      ensureWatchFirst ? "mirrorEnsureWatch" : "mirrorSnapshot",
      null,
      hostCallOptions(hostId, signal),
    );
    this.mirrorDirs.set(hostId, snapshot.mirrorDir);
    this.logSnapshotWarnings(hostId, snapshot);
    // Abort safely on truncated host walk so omitted files can never be treated as deletes.
    if (snapshot.truncated) {
      throw new Error(
        `Mirror on ${hostId} exceeded the sync file/size budget; refusing partial reconcile to protect source files`,
      );
    }
    return snapshot;
  }

  private async pushPlanToHost(args: {
    hostId: string;
    plan: SyncPlan;
    extraConflictPushes: readonly string[];
    snapshotManifest: SyncManifest;
    signal?: AbortSignal;
  }) {
    const { hostId, plan, extraConflictPushes, snapshotManifest, signal } = args;
    const writeSpecs = buildPushWriteSpecs(plan.pushWrites, extraConflictPushes, snapshotManifest);
    const deletes = plan.pushDeletes.flatMap(({ path, expectedHostSha256 }) => {
      const snapshot = snapshotManifest[path];
      return snapshot
        ? [{ path, expectedSha256: expectedHostSha256, expectedExecutable: snapshot.executable }]
        : [];
    });
    if (writeSpecs.length === 0 && deletes.length === 0) {
      return {
        applied: new Set<string>(),
        conflicts: new Set<string>(),
        manifest: snapshotManifest,
      };
    }
    return pushToHost({
      host: this.host,
      hostId,
      sourceDir: this.store.sourceDir,
      writeSpecs,
      deletes,
      signal,
    });
  }

  /** Performs one full 3-way reconcile pass with `hostId`. */
  private async reconcileOnce(
    hostId: string,
    ensureWatchFirst: boolean,
    attempt: number,
    signal?: AbortSignal,
    skipDiskReload = false,
  ): Promise<void> {
    if (this.disposed) return;
    throwIfAborted(signal);
    this.assertSyncAllowed();
    if ((await this.resolvePrimaryHostId()) === hostId) return;

    const snapshot = await this.fetchHostSnapshot(hostId, ensureWatchFirst, signal);

    // Snapshot server state and base manifest (skip disk walk when the source watcher confirms disk is clean).
    if (!skipDiskReload) await this.ensureFreshServerState(false);
    throwIfAborted(signal);
    const serverWalk = this.store.lastWalk();
    if (serverWalk.truncated) {
      throw new Error(
        `Server source folder exceeded the sync file/size budget; refusing partial reconcile`,
      );
    }

    const serverBefore = this.store.manifest();
    const base = await readBaseManifest(this.syncStateDir, hostId);
    const hostSlug = sanitizeSlug(this.hostNames.get(hostId) ?? hostId);
    const excludedHostPaths = [...snapshot.symlinks, ...snapshot.tooLarge];
    const excludedServerPaths = [...serverWalk.symlinks, ...serverWalk.tooLarge];

    const plan = planSync({
      server: serverBefore,
      host: snapshot.manifest,
      base,
      hostSlug,
      timestamp: conflictTimestamp(),
      excludedHostPaths,
      excludedServerPaths,
    });

    const pathsToRead = [...plan.pullWrites, ...plan.conflicts.map((c) => c.path)];
    const fetched =
      pathsToRead.length > 0
        ? await fetchHostFiles({
            host: this.host,
            hostId,
            paths: pathsToRead,
            expectedDigests: snapshot.manifest,
            log: this.bb.log,
            signal,
          })
        : new Map<string, FetchedHostFile>();

    // Only acquire the server source lock when there are actual pulls or conflicts to write/delete.
    const hasServerPulls =
      plan.pullDeletes.length > 0 || plan.pullWrites.length > 0 || plan.conflicts.length > 0;
    const { serverAfterPull, extraConflictPushes } = hasServerPulls
      ? await this.applyPullsLocked({
          hostId,
          hostSlug,
          serverBefore,
          snapshotManifest: snapshot.manifest,
          plan,
          fetched,
        })
      : { serverAfterPull: serverBefore, extraConflictPushes: [] };

    const pushed = await this.pushPlanToHost({
      hostId,
      plan,
      extraConflictPushes,
      snapshotManifest: snapshot.manifest,
      signal,
    });

    const nextBase = computeNextBase({
      serverAfterPull,
      hostFinal: pushed.manifest ?? snapshot.manifest,
      base,
      pushConflicts: pushed.conflicts,
      excludedHostPaths,
      excludedServerPaths,
    });
    if (!sameManifest(nextBase, base)) {
      await writeBaseManifest(this.syncStateDir, this.store.tmpDir, hostId, nextBase);
    }

    // If the host raced with our push (CAS refusal), run one more reconcile to resolve cleanly.
    if (pushed.conflicts.size > 0 && attempt < MAX_CAS_RETRIES) {
      await this.reconcileOnce(hostId, false, attempt + 1, signal, false);
      return;
    }

    await this.syncDevinForHost(hostId, signal);
    this.recordHostSuccess(hostId);
  }

  /** Publishes this host's share of the catalog into its Devin config; never fails the mirror sync. */
  private async syncDevinForHost(hostId: string, signal?: AbortSignal): Promise<void> {
    try {
      const agentsMd = composeDevinAgentsMd(
        this.store.docs(),
        this.store.rulesState().rules,
        hostId,
      );
      const skills = this.store.publishable().map((s) => s.name);
      const report = await this.host.call(
        "devinSync",
        { agentsMd, skills },
        hostCallOptions(hostId, signal),
      );
      if (report.status === "synced" && report.conflicts.length > 0) {
        this.bb.log.warn(
          `devin sync(${hostId}): left alone entries this plugin did not make: ${report.conflicts.join(", ")}`,
        );
      }
    } catch (error) {
      if (signal?.aborted || this.disposed) throw error;
      this.bb.log.warn(
        `devin sync for ${hostId} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  private recordHostSuccess(hostId: string): void {
    this.workerExitAttempts.delete(hostId);
    this.clearWorkerExitTimer(hostId);
    this.hostStatus.set(hostId, {
      hostId,
      hostName: this.hostNames.get(hostId) ?? hostId,
      mirrorDir: this.mirrorDirs.get(hostId) ?? null,
      lastSyncedAt: Date.now(),
      lastError: null,
    });
  }

  private recordHostError(hostId: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.hostStatus.set(hostId, {
      hostId,
      hostName: this.hostNames.get(hostId) ?? hostId,
      mirrorDir: this.mirrorDirs.get(hostId) ?? null,
      lastSyncedAt: this.hostStatus.get(hostId)?.lastSyncedAt ?? null,
      lastError: message,
    });
    this.bb.log.warn(`mirror sync for ${hostId} failed: ${message}`);
  }

  /** Serializes reconciles per host: at most 1 active + 1 coalesced rerun, preserving ensureWatchFirst. */
  syncHost(
    hostId: string,
    ensureWatchFirst = false,
    options: { signal?: AbortSignal; skipDiskReload?: boolean } = {},
  ): Promise<void> {
    const effectiveSignal = options.signal ?? this.serviceSignal;
    if (this.disposed || effectiveSignal?.aborted) return Promise.resolve();
    if (this.inFlight.has(hostId)) {
      this.pendingAgain.add(hostId);
      if (ensureWatchFirst) this.pendingWatch.add(hostId);
      return this.hostPromises.get(hostId) ?? Promise.resolve();
    }
    this.inFlight.add(hostId);
    const run = this.runHostLoop(
      hostId,
      ensureWatchFirst,
      options.skipDiskReload ?? false,
      effectiveSignal,
    ).finally(() => {
      this.inFlight.delete(hostId);
      this.hostPromises.delete(hostId);
    });
    this.hostPromises.set(hostId, run);
    return run;
  }

  private async runHostLoop(
    hostId: string,
    initialWatch: boolean,
    initialSkipDiskReload: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    let needWatch = initialWatch;
    let skipDiskReload = initialSkipDiskReload;
    let shouldRun = !this.disposed && !signal?.aborted;
    while (shouldRun) {
      this.pendingAgain.delete(hostId);
      if (this.pendingWatch.delete(hostId)) needWatch = true;
      try {
        await this.hostSlots.run(
          () => this.reconcileOnce(hostId, needWatch, 0, signal, skipDiskReload),
          signal,
        );
        needWatch = false;
        skipDiskReload = false;
      } catch (error) {
        if (this.disposed || signal?.aborted) break;
        this.recordHostError(hostId, error);
      }
      shouldRun =
        !this.disposed &&
        !signal?.aborted &&
        (this.pendingAgain.has(hostId) || this.pendingWatch.has(hostId));
    }
  }

  async syncAllConnected(
    options: {
      excludeHostId?: string;
      ensureWatch?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const effectiveSignal = options.signal ?? this.serviceSignal;
    if (
      this.disposed ||
      !this.started ||
      effectiveSignal?.aborted ||
      this.store.blocked() !== null
    ) {
      return;
    }
    const primary = await this.resolvePrimaryHostId();
    const hosts = await this.bb.sdk.hosts.list().catch(() => []);
    for (const h of hosts) {
      this.hostNames.set(h.id, h.name);
      if (h.id === primary || h.id === options.excludeHostId) continue;
      if (h.status !== "connected" || h.lifecycle.phase !== "active") continue;
      void this.syncHost(h.id, options.ensureWatch ?? false, { signal: effectiveSignal });
    }
  }

  /** Awaits sync across connected non-primary hosts (or one specific host when `targetHostId` is set). */
  async syncNowAll(targetHostId?: string): Promise<HostSyncStatus[]> {
    this.assertSyncAllowed();
    const primary = await this.resolvePrimaryHostId();
    const hosts = await this.bb.sdk.hosts.list().catch(() => []);
    const targets = hosts.filter(
      (h) =>
        h.id !== primary &&
        h.status === "connected" &&
        h.lifecycle.phase === "active" &&
        (targetHostId === undefined || h.id === targetHostId),
    );
    for (const h of targets) this.hostNames.set(h.id, h.name);
    if (targets.length > 0) await this.ensureFreshServerState(true);
    await Promise.all(targets.map((h) => this.syncHost(h.id, true, { skipDiskReload: true })));
    return targets.map(
      (h) =>
        this.hostStatus.get(h.id) ?? {
          hostId: h.id,
          hostName: h.name,
          mirrorDir: this.mirrorDirs.get(h.id) ?? null,
          lastSyncedAt: null,
          lastError: null,
        },
    );
  }

  /** Resolves the editable instruction folder path on `hostId` (server source or host mirror). */
  async editablePathForHost(hostId: string | undefined): Promise<{
    hostId: string | null;
    path: string;
    role: "server" | "mirror";
  }> {
    const primary = await this.resolvePrimaryHostId();
    if (!hostId || hostId === primary) {
      return { hostId: hostId ?? primary, path: this.store.sourceDir, role: "server" };
    }
    let mirrorDir = this.mirrorDirs.get(hostId);
    if (!mirrorDir) {
      const info = await this.host.call(
        "mirrorInfo",
        null,
        hostCallOptions(hostId, this.serviceSignal),
      );
      mirrorDir = info.mirrorDir;
      this.mirrorDirs.set(hostId, mirrorDir);
    }
    return { hostId, path: mirrorDir, role: "mirror" };
  }

  private async handleWorkerExit(hostId: string, signal: AbortSignal): Promise<void> {
    if (this.disposed || signal.aborted || this.workerExitTimers.has(hostId)) return;
    if ((await this.resolvePrimaryHostId()) === hostId) return;
    const hosts = await this.bb.sdk.hosts.list().catch(() => []);
    const target = hosts.find((h) => h.id === hostId);
    if (!target || target.status !== "connected" || target.lifecycle.phase !== "active") return;
    if (this.disposed || signal.aborted || this.workerExitTimers.has(hostId)) return;

    const attempt = this.workerExitAttempts.get(hostId) ?? 0;
    this.workerExitAttempts.set(hostId, attempt + 1);
    const delayMs = Math.min(
      WORKER_EXIT_MAX_DELAY_MS,
      this.workerExitBaseDelayMs * 2 ** Math.min(attempt, 10),
    );
    const retryTimer = setTimeout(() => {
      this.workerExitTimers.delete(hostId);
      if (this.disposed || signal.aborted) return;
      void this.syncHost(hostId, true, { signal });
    }, delayMs);
    retryTimer.unref?.();
    this.workerExitTimers.set(hostId, retryTimer);
  }

  private async runService(signal: AbortSignal): Promise<void> {
    this.disposed = false;
    this.started = true;
    this.serviceSignal = signal;
    await this.syncAllConnected({ ensureWatch: true, signal });

    const unsubHosts = this.bb.sdk.subscribe({
      event: "host:changed",
      callback: (event) => {
        if (event.id && event.changes.includes("host-connected")) {
          this.workerExitAttempts.delete(event.id);
          this.clearWorkerExitTimer(event.id);
          void this.refreshHostNames().then(() => this.syncHost(event.id!, true, { signal }));
        }
      },
    });
    const unsubSignals = this.host.experimental_onSignal("mirrorChanged", ({ hostId }) => {
      void this.syncHost(hostId, false, { signal });
    });
    const unsubExits = this.host.experimental_onWorkerExit(({ hostId }) => {
      if (this.disposed || signal.aborted || this.workerExitTimers.has(hostId)) return;
      void this.handleWorkerExit(hostId, signal);
    });
    const timer = setInterval(() => {
      void this.syncAllConnected({ ensureWatch: false, signal });
    }, PERIODIC_RECONCILE_MS);
    timer.unref?.();

    if (!signal.aborted) {
      await new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      );
    }
    this.disposed = true;
    clearInterval(timer);
    this.clearAllWorkerExitTimers();
    unsubHosts();
    unsubSignals();
    unsubExits();
  }

  dispose(): void {
    this.disposed = true;
    this.clearAllWorkerExitTimers();
  }
}

/**
 * Coordinates two-way synchronization between the server's `source/` folder and
 * each enrolled non-primary host's `<daemonDataDir>/plugins/agent-instructions/host-data/mirror/` folder.
 *
 * Hosts reconcile independently (bounded to `MAX_CONCURRENT_HOSTS` in parallel)
 * so a slow or offline machine never blocks others.
 */
export function openSyncManager(args: {
  bb: BbPluginApi;
  store: SourceStore;
  host: HostClient;
  workerExitBaseDelayMs?: number;
}) {
  const manager = new MirrorSyncManager(args);
  return {
    syncHost: manager.syncHost.bind(manager),
    syncAllConnected: manager.syncAllConnected.bind(manager),
    syncNowAll: manager.syncNowAll.bind(manager),
    editablePathForHost: manager.editablePathForHost.bind(manager),
    dispose: manager.dispose.bind(manager),
  };
}

export type SyncManager = ReturnType<typeof openSyncManager>;
