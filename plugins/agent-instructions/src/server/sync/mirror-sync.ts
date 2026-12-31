import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  Clock,
  Context,
  Effect,
  Fiber,
  FiberMap,
  FiberSet,
  Layer,
  Schedule,
  Semaphore,
  type Duration,
} from "effect";
import { composeDevinAgentsMd } from "../../core/devin-text.ts";
import { buildPushWriteSpecs, computeNextBase, type FetchedHostFile } from "../../core/pulls.ts";
import { planSync, type SyncPlan } from "../../core/reconcile.ts";
import {
  conflictTimestamp,
  sameManifest,
  sanitizeSlug,
  type SyncManifest,
} from "../../core/sync-paths.ts";
import { Hosts } from "../hosts.ts";
import { attempt, messageOf, PluginApi, Refused } from "../plugin-api.ts";
import { SourceStore } from "../source/store.ts";
import { baseManifests } from "./bases.ts";
import { mergePulls, type Merged } from "./merge.ts";
import { fetchFiles, mirrorOn, pushFiles, type Mirror } from "./transfer.ts";

type HostSyncStatus = {
  hostId: string;
  hostName: string;
  mirrorDir: string | null;
  lastSyncedAt: number | null;
  lastError: string | null;
};

/** How often every machine syncs even when nothing said it changed. */
const SYNC_EVERY = "5 minutes";
/** Machines that sync at once, which bounds the memory their files take. */
const MACHINES_AT_ONCE = 4;
/** Syncs repeated at once because the machine changed a file as it was being pushed. */
const RACE_RETRIES = 2;
/** The longest wait before the watch on a machine whose worker keeps stopping starts again. */
const REWATCH_AT_MOST = "1 minute";

/** What this server knows of one machine's mirror since the plugin loaded. */
type Machine = {
  name: string;
  mirrorDir: string | null;
  lastSyncedAt: number | null;
  lastError: string | null;
  /** The watch on its mirror has to start, with the next sync that works. */
  needsWatch: boolean;
  /** Something asked for a sync since the running one began. */
  again: boolean;
  running: boolean;
  /** Ends when `running` turns false. */
  loop: Fiber.Fiber<void> | null;
  /** Waits before each restart of its watch, longer every time until one holds. */
  rewatchWait: Effect.Effect<unknown> | null;
};

const newMachine = (hostId: string): Machine => ({
  name: hostId,
  mirrorDir: null,
  lastSyncedAt: null,
  lastError: null,
  needsWatch: false,
  again: false,
  running: false,
  loop: null,
  rewatchWait: null,
});

const NOTHING_MERGED: Merged = {
  wrote: false,
  conflictCopies: [],
  pushWrites: [],
  pushDeletes: [],
};

const make = Effect.fnUntraced(function* ({ rewatchAfter }: { rewatchAfter: Duration.Input }) {
  const bb = yield* PluginApi;
  const hosts = yield* Hosts;
  const store = yield* SourceStore;
  const { source } = store;
  const bases = baseManifests(source);
  const slots = yield* Semaphore.make(MACHINES_AT_ONCE);
  const loops = yield* FiberSet.make<void>();
  const startLoop = yield* FiberSet.runtime(loops)<never>();
  const machines = new Map<string, Machine>();
  /** `idle` until bb starts the service. Syncs someone asks for by hand run then too. */
  let phase: "idle" | "running" | "stopped" = "idle";

  function machineOf(hostId: string): Machine {
    const known = machines.get(hostId);
    if (known) return known;
    const machine = newMachine(hostId);
    machines.set(hostId, machine);
    return machine;
  }

  /** The connected machines with a mirror, which is every one but the server's own. */
  const connected = Effect.gen(function* () {
    const primary = yield* hosts.primaryId;
    const listed = (yield* hosts.list).filter((host) => host.id !== primary);
    for (const { id, name } of listed) machineOf(id).name = name;
    return listed.filter((h) => h.status === "connected" && h.lifecycle.phase === "active");
  });

  const refuseBlocked = Effect.suspend(() => {
    const blocked = source.blocked();
    return blocked === null
      ? Effect.void
      : Effect.fail(new Refused({ message: `Mirror sync blocked: ${blocked}` }));
  });

  const snapshotOf = Effect.fnUntraced(function* (
    mirror: Mirror,
    machine: Machine,
    watch: boolean,
  ) {
    const snapshot = yield* mirror.snapshot(watch);
    machine.mirrorDir = snapshot.mirrorDir;
    const ignored = (what: string, paths: string[]) =>
      paths.length === 0
        ? Effect.void
        : Effect.logWarning(
            `sync(${mirror.hostId}): ignored ${what} in mirror: ${paths.slice(0, 5).join(", ")}`,
          );
    yield* ignored("symlinks", snapshot.symlinks);
    yield* ignored("oversized files", snapshot.tooLarge);
    // A file the walk never reached would read as deleted.
    if (snapshot.truncated)
      return yield* new Refused({
        message: `Mirror on ${mirror.hostId} exceeded the sync file/size budget; refusing partial reconcile to protect source files`,
      });
    return snapshot;
  });

  /** Takes the machine's changes into the source folder. Only locks it when there are some. */
  const pull = Effect.fnUntraced(function* (
    mirror: Mirror,
    machine: { hostId: string; slug: string; manifest: SyncManifest },
    planned: SyncManifest,
    plan: SyncPlan,
  ) {
    const paths = [...plan.pullWrites, ...plan.conflicts.map(({ path }) => path)];
    if (paths.length === 0 && plan.pullDeletes.length === 0)
      return { merged: NOTHING_MERGED, server: planned };
    const fetched: ReadonlyMap<string, FetchedHostFile> = yield* fetchFiles(
      mirror,
      paths,
      machine.manifest,
    );
    return yield* store.pull(mirror.hostId, (current) =>
      mergePulls({ source, machine, plan, fetched, planned, current, log: bb.log }),
    );
  });

  /**
   * Makes one machine's mirror and the source folder the same: a three-way
   * merge from the manifest they last agreed on. Returns false when the machine
   * changed a file while it was being pushed, so a second one settles it.
   */
  const reconcile = Effect.fnUntraced(function* (
    mirror: Mirror,
    machine: Machine,
    { watch, fresh }: { watch: boolean; fresh: boolean },
  ) {
    const { hostId } = mirror;
    yield* refuseBlocked;
    const snapshot = yield* snapshotOf(mirror, machine, watch);
    if (!fresh) yield* store.refresh;
    const walk = source.lastWalk();
    if (walk.truncated)
      return yield* new Refused({
        message:
          "Server source folder exceeded the sync file/size budget; refusing partial reconcile",
      });

    const planned = source.manifest();
    const base = yield* attempt(() => bases.read(hostId));
    const slug = sanitizeSlug(machine.name);
    const excludedHostPaths = [...snapshot.symlinks, ...snapshot.tooLarge];
    const excludedServerPaths = [...walk.symlinks, ...walk.tooLarge];
    const plan = planSync({
      server: planned,
      host: snapshot.manifest,
      base,
      hostSlug: slug,
      timestamp: conflictTimestamp(),
      excludedHostPaths,
      excludedServerPaths,
    });

    const { merged, server } = yield* pull(
      mirror,
      { hostId, slug, manifest: snapshot.manifest },
      planned,
      plan,
    );
    const pushed = yield* pushFiles(mirror, source.sourceDir, {
      writes: buildPushWriteSpecs(
        [...plan.pushWrites, ...merged.pushWrites],
        merged.conflictCopies,
        snapshot.manifest,
      ),
      deletes: [...plan.pushDeletes, ...merged.pushDeletes].flatMap((push) => {
        const theirs = snapshot.manifest[push.path];
        return theirs === undefined
          ? []
          : [
              {
                path: push.path,
                expectedSha256: push.expectedHostSha256,
                expectedExecutable: theirs.executable,
              },
            ];
      }),
    });

    const agreed = computeNextBase({
      serverAfterPull: server,
      hostFinal: pushed.manifest ?? snapshot.manifest,
      base,
      pushConflicts: pushed.conflicts,
      excludedHostPaths,
      excludedServerPaths,
    });
    if (!sameManifest(agreed, base))
      yield* Effect.uninterruptible(attempt(() => bases.write(hostId, agreed)));
    return pushed.conflicts.size === 0;
  });

  /** Links the machine's own Devin to its mirror. A failure there never fails the sync. */
  const syncDevin = (mirror: Mirror) =>
    Effect.gen(function* () {
      const report = yield* mirror.syncDevin({
        agentsMd: composeDevinAgentsMd(source.docs(), source.rulesState().rules, mirror.hostId),
        skills: source.publishable().map(({ name }) => name),
      });
      if (report.status === "synced" && report.conflicts.length > 0)
        yield* Effect.logWarning(
          `devin sync(${mirror.hostId}): left alone entries this plugin did not make: ${report.conflicts.join(", ")}`,
        );
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`devin sync for ${mirror.hostId} failed: ${messageOf(error)}`),
      ),
    );

  const syncMachine = Effect.fnUntraced(function* (
    hostId: string,
    machine: Machine,
    fresh: boolean,
  ) {
    if ((yield* hosts.primaryId) === hostId) return;
    const mirror = mirrorOn(hosts.client, hostId);
    const watch = machine.needsWatch;
    machine.needsWatch = false;
    yield* Effect.gen(function* () {
      let settled = yield* reconcile(mirror, machine, { watch, fresh });
      for (let retry = 0; !settled && retry < RACE_RETRIES; retry++)
        settled = yield* reconcile(mirror, machine, { watch: false, fresh: false });
      yield* syncDevin(mirror);
      if (watch) machine.rewatchWait = null;
      machine.lastSyncedAt = yield* Clock.currentTimeMillis;
      machine.lastError = null;
    }).pipe(
      Effect.catch((error) => {
        machine.needsWatch ||= watch;
        machine.lastError = messageOf(error);
        return Effect.logWarning(`mirror sync for ${hostId} failed: ${machine.lastError}`);
      }),
    );
  });

  /** Syncs one machine until nothing has asked for another sync. */
  const loop = Effect.fnUntraced(function* (hostId: string, machine: Machine, fresh: boolean) {
    let skipRead = fresh;
    do {
      yield* slots.withPermit(
        Effect.suspend(() => {
          machine.again = false;
          return syncMachine(hostId, machine, skipRead);
        }),
      );
      skipRead = false;
    } while (machine.again);
    // In the same step as the check above, so no request falls between them.
    machine.running = false;
  });

  /**
   * Has a machine synced: at most one sync runs, and any number of requests
   * meanwhile make one more. Returns the fiber that ends once all are done.
   * With `fresh`, the caller has just read the source folder.
   */
  function request(
    hostId: string,
    { watch = false, fresh = false }: { watch?: boolean; fresh?: boolean } = {},
  ): Fiber.Fiber<void> | null {
    if (phase === "stopped") return null;
    const machine = machineOf(hostId);
    machine.needsWatch ||= watch;
    if (machine.running) machine.again = true;
    else {
      machine.running = true;
      machine.loop = startLoop(
        loop(hostId, machine, fresh).pipe(
          Effect.onInterrupt(() => Effect.sync(() => (machine.running = false))),
        ),
      );
    }
    return machine.loop;
  }

  /** Has every connected machine synced, without waiting. Does nothing outside the service. */
  const syncAll = Effect.fnUntraced(function* ({
    except,
    watch = false,
  }: { except?: string | undefined; watch?: boolean } = {}) {
    if (phase !== "running" || source.blocked() !== null) return;
    for (const { id } of yield* connected) if (id !== except) request(id, { watch });
  });

  /** Reads the source folder, then syncs every connected machine, or only `target`, and waits. */
  const syncNow = Effect.fnUntraced(function* (target?: string) {
    yield* store.reload;
    yield* refuseBlocked;
    const targets = (yield* connected).filter(({ id }) => target === undefined || id === target);
    const loops = targets.map(({ id }) => request(id, { watch: true, fresh: true }));
    yield* Fiber.awaitAll(loops.filter((running) => running !== null));
    return targets.map(({ id }): HostSyncStatus => {
      const { name, mirrorDir, lastSyncedAt, lastError } = machineOf(id);
      return { hostId: id, hostName: name, mirrorDir, lastSyncedAt, lastError };
    });
  });

  /** Where agents on `hostId` edit the files: the source folder on the server, else its mirror. */
  const editablePath = Effect.fnUntraced(function* (hostId: string | undefined) {
    const primary = yield* hosts.primaryId;
    if (hostId === undefined || hostId === primary)
      return { hostId: hostId ?? primary, path: source.sourceDir, role: "server" as const };
    const machine = machineOf(hostId);
    machine.mirrorDir ??= (yield* mirrorOn(hosts.client, hostId).info).mirrorDir;
    return { hostId, path: machine.mirrorDir, role: "mirror" as const };
  });

  const stop = Effect.suspend(() => {
    phase = "stopped";
    return FiberSet.clear(loops);
  });

  const rewatchSchedule = Schedule.min([
    Schedule.exponential(rewatchAfter),
    Schedule.spaced(REWATCH_AT_MOST),
  ]);

  /** Starts the watch again after the machine's worker, which held it, stopped. */
  const rewatch = Effect.fnUntraced(function* (hostId: string) {
    if (!(yield* connected).some(({ id }) => id === hostId)) return;
    const machine = machineOf(hostId);
    if (machine.rewatchWait === null) {
      const step = yield* Schedule.toStepWithSleep(rewatchSchedule);
      machine.rewatchWait = Effect.ignore(step(undefined));
    }
    yield* machine.rewatchWait;
    request(hostId, { watch: true });
  });

  const service = Effect.gen(function* () {
    phase = "running";
    yield* Effect.addFinalizer(() => stop);
    const fork = yield* FiberSet.makeRuntime<never>();
    const rewatches = yield* FiberMap.make<string, void>();

    const reconnected = Effect.fnUntraced(function* (hostId: string) {
      yield* FiberMap.remove(rewatches, hostId);
      machineOf(hostId).rewatchWait = null;
      yield* connected;
      request(hostId, { watch: true });
    });
    yield* Effect.acquireRelease(
      Effect.sync(() =>
        listen(bb, hosts, {
          connected: (hostId) => fork(reconnected(hostId)),
          changed: (hostId) => request(hostId),
          workerStopped: (hostId) =>
            fork(FiberMap.run(rewatches, hostId, rewatch(hostId), { onlyIfMissing: true })),
        }),
      ),
      (unsubscribe) => Effect.sync(unsubscribe),
    );

    yield* syncAll({ watch: true });
    yield* Effect.forever(Effect.andThen(Effect.sleep(SYNC_EVERY), syncAll()));
  }).pipe(Effect.scoped);

  return {
    /** The background service: syncs when a machine connects or changes, and on a schedule. */
    service,
    syncAll,
    syncNow,
    editablePath,
    /** Forgets a machine bb removed. */
    forget: Effect.fnUntraced(function* (hostId: string) {
      const running = machines.get(hostId)?.loop;
      machines.delete(hostId);
      if (running) yield* Fiber.interrupt(running);
      yield* attempt(() => bases.remove(hostId));
    }),
    /** Ends every sync under way and refuses new ones. */
    stop,
  };
});

function listen(
  bb: BbPluginApi,
  hosts: Hosts["Service"],
  on: Record<"connected" | "changed" | "workerStopped", (hostId: string) => unknown>,
): () => void {
  const unsubscribes = [
    bb.sdk.subscribe({
      event: "host:changed",
      callback: ({ id, changes }) => {
        if (id && changes.includes("host-connected")) on.connected(id);
      },
    }),
    hosts.client.experimental_onSignal("mirrorChanged", ({ hostId }) => void on.changed(hostId)),
    hosts.client.experimental_onWorkerExit(({ hostId }) => void on.workerStopped(hostId)),
  ];
  return () => unsubscribes.forEach((unsubscribe) => unsubscribe());
}

/**
 * Keeps an editable copy of the source folder on every machine: agents edit the
 * mirror where they run, and changes on either side reach the other. Machines
 * sync independently, so a slow or offline one never holds up the rest.
 */
export class MirrorSync extends Context.Service<
  MirrorSync,
  Effect.Success<ReturnType<typeof make>>
>()("agent-instructions/server/MirrorSync") {
  static readonly layer = (
    options: { rewatchAfter: Duration.Input } = { rewatchAfter: "1 second" },
  ) => Layer.effect(MirrorSync, make(options));
}
