import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Data, Effect, FiberMap } from "effect";
import { machinesHostContract, plain } from "../../shared/host-contract.ts";
import { Fleet, type MachineInfo } from "./fleet.ts";
import { MachineThreads, nameLoads } from "./threads.ts";

const RESTING_MS = 30_000;
const LOOKING_MS = 5_000;
/** Someone who looks asks every 5 seconds. Three missed ones mean they left. */
const LOOK_LASTS_MS = 15_000;
const HOST_TIMEOUT_MS = 15_000;
const SDK_TIMEOUT_MS = 10_000;
/** The turn of the list of machines, beside those of the machines. */
const HOSTS = "hosts";

class ReadError extends Data.TaggedError("ReadError")<{ readonly message: string }> {}

const attempt = <A>(call: (signal: AbortSignal) => Promise<A>, ms: number, who: string) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) => new ReadError({ message: reasonOf(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: ms,
      orElse: () =>
        Effect.fail(new ReadError({ message: `${who} didn’t answer in ${ms / 1000} seconds` })),
    }),
  );

/** One line for a person, whatever a failure carries with it. */
function reasonOf(cause: unknown): string {
  const [line = ""] = (cause instanceof Error ? cause.message : String(cause)).split(/[\r\n]/);
  return plain(line) || "unknown reason";
}

type Host = Awaited<ReturnType<BbPluginApi["sdk"]["hosts"]["list"]>>[number];

export function infoOf(host: Host): MachineInfo {
  const { os } = host;
  return {
    id: host.id,
    name: plain(host.name) || host.id,
    icon: { kind: host.kind, os: os && { family: os.family, id: os.id, idLike: os.idLike } },
    system: os && (plain([os.name, os.version].filter(Boolean).join(" ")) || null),
    online: host.status === "connected",
    seenAt: host.lastSeenAt,
  };
}

/** Machines of one's own. A cloud machine comes and goes with its thread. */
const isOwn = (host: Host) => host.type === "persistent" && host.kind !== "cloud";

interface RefreshOptions {
  signal?: AbortSignal;
  machineId?: string | undefined;
  retry?: boolean;
}

/**
 * Reads every connected machine on its own, so one that sleeps or is slow holds
 * up nobody. Machines that are online come first, each group in bb's order.
 */
export function createSampler(bb: BbPluginApi, now: () => number = Date.now) {
  const fleet = new Fleet();
  const client = bb.hosts.experimental_client({ contract: machinesHostContract });
  const wakers = new Map<string, () => void>();
  /** Turns wanted while the one before still ran. They come right after it. */
  const wanted = new Set<string>();
  /** Machines someone pressed Retry for. */
  const retried = new Set<string>();
  /** Ends the reading of a machine that runs, as one that hangs would hold up a Retry. */
  const cutters = new Map<string, () => void>();
  let lookedAt = -Infinity;
  const isLooking = () => now() - lookedAt < LOOK_LASTS_MS;

  /** The time until the next turn of `key`, cut short by `wake`. */
  const pause = (key: string) =>
    Effect.callback<void>((resume) => {
      if (wanted.delete(key)) return resume(Effect.void);
      const timer = setTimeout(() => wake(key), isLooking() ? LOOKING_MS : RESTING_MS);
      const done = () => {
        clearTimeout(timer);
        if (wakers.get(key) === done) wakers.delete(key);
        resume(Effect.void);
      };
      wakers.set(key, done);
      return Effect.sync(() => {
        clearTimeout(timer);
        if (wakers.get(key) === done) wakers.delete(key);
      });
    });
  const untilRetry = (hostId: string) =>
    Effect.callback<void>((resume) => {
      cutters.set(hostId, () => resume(Effect.void));
      return Effect.sync(() => void cutters.delete(hostId));
    });
  const wake = (key: string) => {
    const wakeOne = wakers.get(key);
    if (wakeOne) wakeOne();
    else wanted.add(key);
  };
  const wakeAll = () => [HOSTS, ...fleet.onlineIds()].forEach(wake);

  async function until(met: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
    const end = now() + ms;
    while (!met()) {
      if (signal?.aborted || now() >= end) return false;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return true;
  }

  const readMachine = (hostId: string, threads: MachineThreads) =>
    Effect.gen(function* () {
      const sdk = <A>(call: (signal: AbortSignal) => Promise<A>) =>
        attempt(call, SDK_TIMEOUT_MS, "bb");
      const fresh = retried.delete(hostId);
      const needsFolders = fleet.needsFolders(hostId);
      const known = yield* sdk((signal) =>
        threads.read({ now: now(), looking: isLooking(), needsFolders }, signal),
      ).pipe(Effect.orElseSucceed(() => null));
      const sample = yield* attempt(
        (signal) =>
          client.call(
            "sample",
            { looking: isLooking(), fresh, folders: [...(known?.folders ?? [])] },
            { hostId, signal, timeoutMs: HOST_TIMEOUT_MS },
          ),
        HOST_TIMEOUT_MS,
        "it",
      );
      const at = now();
      const { top } = sample;
      const book =
        known && top
          ? yield* sdk((signal) => threads.readMissing(top.loads, signal)).pipe(
              Effect.orElseSucceed(() => null),
            )
          : null;
      const named = !top
        ? (sample.topProblem ?? "unknown reason")
        : book
          ? nameLoads(top.loads, book, at - top.ageMs)
          : "bb didn’t list its threads";
      fleet.succeeded(hostId, sample, named, at);
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          fleet.failed(hostId, error.message);
          // Most often the machine has just gone, which bb knows before the next list is due.
          wake(HOSTS);
        }),
      ),
    );

  const watchMachine = (hostId: string) =>
    Effect.suspend(() => {
      const threads = new MachineThreads(bb, hostId);
      const turn = Effect.suspend(() => {
        const from = now();
        // Whoever asked for a turn before this one began gets this one.
        wanted.delete(hostId);
        return readMachine(hostId, threads).pipe(
          Effect.andThen(Effect.sync(() => fleet.tried(hostId, from))),
          Effect.raceFirst(untilRetry(hostId)),
        );
      });
      return turn.pipe(Effect.andThen(pause(hostId)), Effect.forever);
    });

  const listMachines = attempt(
    (signal) => bb.sdk.hosts.list({ signal }),
    SDK_TIMEOUT_MS,
    "bb",
  ).pipe(
    Effect.map((hosts) => {
      const infos = hosts.filter(isOwn).map(infoOf);
      fleet.setMachines([
        ...infos.filter((info) => info.online),
        ...infos.filter((info) => !info.online),
      ]);
    }),
    Effect.catch((error) => Effect.logDebug(`machines: listing failed: ${error.message}`)),
  );

  const service = Effect.gen(function* () {
    const watching = yield* FiberMap.make<string>();
    const follow = Effect.gen(function* () {
      yield* listMachines;
      const online = new Set(fleet.onlineIds());
      for (const [hostId] of watching) {
        if (!online.has(hostId)) yield* FiberMap.remove(watching, hostId);
      }
      // Nothing asked of a machine that is away waits for its return.
      if (fleet.isKnown)
        for (const ids of [wanted, retried])
          for (const id of ids) if (id !== HOSTS && !online.has(id)) ids.delete(id);
      for (const hostId of online)
        yield* FiberMap.run(watching, hostId, watchMachine(hostId), { onlyIfMissing: true });
    });
    return yield* follow.pipe(Effect.andThen(pause(HOSTS)), Effect.forever);
  }).pipe(Effect.scoped);

  return {
    service,
    overview(detail: boolean) {
      if (detail) {
        const wasLooking = isLooking();
        lookedAt = now();
        if (!wasLooking) wakeAll();
      }
      return { now: now(), machines: fleet.overview(now(), detail) };
    },
    /** Waits until bb has said which machines there are. False when it has not after `ms`. */
    whenKnown(ms: number, signal?: AbortSignal) {
      if (!fleet.isKnown) wake(HOSTS);
      return until(() => fleet.isKnown, ms, signal);
    },
    /**
     * Read every machine now, or only one. Ends once all have answered or
     * failed, or after `ms`. True when none was left out. A `retry` takes
     * nothing from an earlier reading, a failure included.
     */
    async refresh(
      ms: number,
      { signal, machineId, retry = false }: RefreshOptions = {},
    ): Promise<boolean> {
      const from = now();
      lookedAt = from;
      if (!fleet.isKnown) wake(HOSTS);
      if (machineId === undefined) wakeAll();
      else if (!fleet.isKnown || fleet.onlineIds().includes(machineId)) {
        if (retry) retried.add(machineId);
        wake(machineId);
        if (retry) cutters.get(machineId)?.();
      }
      return until(
        () =>
          fleet.isKnown &&
          fleet.onlineIds().every((id) => (machineId ?? id) !== id || fleet.triedAt(id) >= from),
        ms,
        signal,
      );
    },
  };
}

export type Sampler = ReturnType<typeof createSampler>;
