// Captain integration for the sidebar.
//
// Shelf membership does not depend on Captain plugin availability: root
// Captain-origin threads (`isLongLivedThread`) always land on the Captains shelf
// from first paint, unioned with Captain's `captains` RPC ids when that answer
// exists (the RPC only adds, never removes). Availability gates only the New
// Captain navigation row and Captain RPCs, via one per-SDK cached read raced
// against `AbortSignal.timeout` and refreshed on `plugins-changed` and real
// realtime reconnects.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcQuery as useRpcQuery,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { CAPTAIN_PLUGIN_ID, captainContract } from "../lib/captain-contract";
import { confirmNeedsYou, shelvedCaptainIds } from "../lib/project-groups";
import { useRetained } from "./use-retained";
import { isLongLivedThread } from "../lib/long-lived";

const NO_INPUT = {};
const NO_KEYS: string[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
const NO_COUNTS: Readonly<Record<string, number>> = {};
/** Statuses in which Captain's server answers its RPCs. */
const SERVING = new Set(["running", "degraded"]);
const AVAILABILITY_TIMEOUT_MS = 5_000;
/**
 * The last `hiddenCaptains` answer and each hidden Captain's last confirmed
 * Needs you count, kept in this browser. Hidden Captains draw in the Shelved
 * group at first paint rather than flashing in the main list until Captain
 * answers, and a count still loading keeps the last confirmed placement.
 */
export const HIDDEN_CAPTAINS_CACHE_KEY = "gtd-sidebar:hidden-captains";

interface HiddenCache {
  /** Hidden Captain ids, joined with commas. */
  ids: string;
  /** Each hidden Captain's last confirmed Needs you count. */
  counts: Readonly<Record<string, number>>;
}
const NO_HIDDEN: HiddenCache = { ids: "", counts: {} };
const isThreadId = (id: unknown): id is string => typeof id === "string" && id.startsWith("thr_");

function readHiddenCache(): HiddenCache {
  try {
    const parsed: unknown = JSON.parse(
      globalThis.localStorage?.getItem(HIDDEN_CAPTAINS_CACHE_KEY) ?? "null",
    );
    // A plain array is the first build's copy: ids only, no counts.
    if (Array.isArray(parsed)) return { ids: parsed.filter(isThreadId).join(","), counts: {} };
    if (typeof parsed !== "object" || parsed === null) return NO_HIDDEN;
    const { ids, counts } = parsed as { ids?: unknown; counts?: unknown };
    const confirmed: Record<string, number> = {};
    if (typeof counts === "object" && counts !== null) {
      for (const [id, count] of Object.entries(counts)) {
        if (isThreadId(id) && Number.isInteger(count) && (count as number) >= 0) {
          confirmed[id] = count as number;
        }
      }
    }
    return { ids: Array.isArray(ids) ? ids.filter(isThreadId).join(",") : "", counts: confirmed };
  } catch {
    return NO_HIDDEN;
  }
}

function writeHiddenCache(ids: string, counts: Readonly<Record<string, number>>): void {
  try {
    globalThis.localStorage?.setItem(
      HIDDEN_CAPTAINS_CACHE_KEY,
      JSON.stringify({ ids: ids === "" ? [] : ids.split(","), counts }),
    );
  } catch {
    // Private mode or a full quota: the next load waits for Captain's answers instead.
  }
}

// Geometry only. Never use a previous session to enable actions or RPCs.
const CAPTAIN_ROW_KEY = "gtd-sidebar:captain-row";

function rememberedCaptainRow(): boolean {
  try {
    return globalThis.localStorage.getItem(CAPTAIN_ROW_KEY) === "1";
  } catch {
    return false;
  }
}

interface SidebarPlugins {
  captain: boolean;
  sourceControl: boolean;
}

interface CaptainAvailabilityCache {
  available: SidebarPlugins | undefined;
  reserveRow: boolean;
  pending: Promise<void> | null;
  unsubscribes: (() => void)[];
  sawReconnect: boolean;
  listeners: Set<() => void>;
}

const availabilityCaches = new WeakMap<object, CaptainAvailabilityCache>();
const subscribedCaches = new Set<CaptainAvailabilityCache>();

function getAvailabilityCache(sdk: ReturnType<typeof useSdk>): CaptainAvailabilityCache {
  let cache = availabilityCaches.get(sdk);
  if (cache === undefined) {
    cache = {
      available: undefined,
      reserveRow: rememberedCaptainRow(),
      pending: null,
      unsubscribes: [],
      sawReconnect: false,
      listeners: new Set(),
    };
    availabilityCaches.set(sdk, cache);
  }
  return cache;
}

function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  const signal = AbortSignal.timeout(ms);
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
        return undefined;
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
        return undefined;
      },
    );
  });
}

function refreshAvailability(
  sdk: ReturnType<typeof useSdk>,
  cache: CaptainAvailabilityCache,
): void {
  const request = raceWithTimeout(sdk.plugins.list(), AVAILABILITY_TIMEOUT_MS)
    .then(
      ({ plugins }) => {
        const running = (id: string) =>
          plugins.some(
            (plugin) => plugin.id === id && plugin.enabled && SERVING.has(plugin.status),
          );
        return { captain: running(CAPTAIN_PLUGIN_ID), sourceControl: running("source-control") };
      },
      () => undefined,
    )
    .then((next) => {
      if (cache.pending !== request) return;
      const available = next ?? { captain: false, sourceControl: false };
      if (next !== undefined && cache.reserveRow !== next.captain) {
        cache.reserveRow = next.captain;
        try {
          globalThis.localStorage.setItem(CAPTAIN_ROW_KEY, next.captain ? "1" : "0");
        } catch {
          // Storage is optional. Keep the confirmed result in memory.
        }
      }
      if (
        cache.available?.captain !== available.captain ||
        cache.available.sourceControl !== available.sourceControl
      ) {
        cache.available = available;
        for (const listener of cache.listeners) listener();
      }
      return undefined;
    });
  cache.pending = request;
}

function ensureSubscribed(sdk: ReturnType<typeof useSdk>, cache: CaptainAvailabilityCache): void {
  if (cache.unsubscribes.length > 0 || typeof sdk.subscribe !== "function") return;
  cache.unsubscribes.push(
    sdk.subscribe({
      event: "system:changed",
      callback: (event) => {
        if (event.changes.includes("plugins-changed")) refreshAvailability(sdk, cache);
      },
    }),
    sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state === "disconnected" || (event.state === "connecting" && event.reconnected)) {
          cache.sawReconnect = true;
          return;
        }
        if (event.state === "connected" && (event.reconnected || cache.sawReconnect)) {
          cache.sawReconnect = false;
          refreshAvailability(sdk, cache);
        }
      },
    }),
  );
  subscribedCaches.add(cache);
}

/**
 * Unsubscribes every active Captain availability listener on bundle teardown or
 * plugin disable so reloads never stack duplicate listeners.
 */
export function disposeCaptainAvailability(): void {
  for (const cache of subscribedCaches) {
    for (const unsubscribe of cache.unsubscribes) unsubscribe();
    cache.unsubscribes.length = 0;
    cache.sawReconnect = false;
    cache.pending = null;
  }
  subscribedCaches.clear();
}

/**
 * Whether Captain is installed, enabled and serving, from one cached per-SDK
 * read of bb's plugin list raced against a timeout. Re-reads on `plugins-changed`
 * and on a real reconnect; a failed or timed-out read leaves it false until the
 * next event.
 */
export function useCaptainAvailability() {
  const sdk = useSdk();
  const cache = getAvailabilityCache(sdk);
  const subscribe = useCallback(
    (listener: () => void) => {
      cache.listeners.add(listener);
      ensureSubscribed(sdk, cache);
      if (cache.pending === null) refreshAvailability(sdk, cache);
      return () => {
        cache.listeners.delete(listener);
      };
    },
    [sdk, cache],
  );
  const getSnapshot = useCallback(() => cache.available, [cache]);
  const available = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return {
    available: available?.captain === true,
    reserveRow: available?.captain ?? cache.reserveRow,
    // The rail's first default destination can register well after the rail.
    // This only reserves geometry. Actual navigation still needs a live item.
    reserveSourceControl: available?.sourceControl ?? true,
  };
}

export interface CaptainRoster {
  /** Whether the Captain plugin is confirmed running and serving RPCs. */
  available: boolean;
  /** Captain thread ids: Captain-origin threads unioned with `captains` RPC ids. */
  captainIds: ReadonlySet<string>;
  /**
   * Captains the user hid: Captain's answer, or this browser's copy of the
   * last one until it lands.
   */
  hiddenIds: ReadonlySet<string>;
  /**
   * The hidden Captains the Shelved group holds: those whose last confirmed
   * Needs you count is 0 (see `shelvedCaptainIds`). Keeps its identity while
   * its members do.
   */
  shelvedIds: ReadonlySet<string>;
  /** Each listed Captain's Needs you count, by thread id; empty when unavailable. */
  needsYou: Readonly<Record<string, number>>;
  /** Forces a fresh Captain roster and Needs-you read when Captain is serving. */
  refetch(): Promise<void>;
}

/**
 * Captain shelf membership and Needs-you counts:
 * - Shelf membership is independent of plugin availability: Captain-origin
 *   threads always land on the Captains shelf from first paint, unioned with
 *   Captain's `captains` RPC ids when that answer exists (the RPC only adds).
 * - Needs-you counts batch-read only while Captain is confirmed serving.
 * - Hidden Captains come from Captain's `hiddenCaptains`, drawn from this
 *   browser's copy of the last answer until it lands. Only those with a
 *   confirmed Needs you count of 0 are shelved; the copy keeps those counts.
 */
export function useCaptainRoster(threads: readonly PluginSidebarThread[]): CaptainRoster {
  const { available } = useCaptainAvailability();
  const captains = useRpcQuery({
    contract: captainContract,
    pluginId: CAPTAIN_PLUGIN_ID,
    method: "captains",
    input: NO_INPUT,
    enabled: available,
  });
  const rpcIds = captains.data?.ids;
  const hidden = useRpcQuery({
    contract: captainContract,
    pluginId: CAPTAIN_PLUGIN_ID,
    method: "hiddenCaptains",
    input: NO_INPUT,
    enabled: available,
  });
  const [cached] = useState(readHiddenCache);
  // The last answer holds while Captain is away, such as during a reload.
  const answeredHidden = useRetained(hidden.data?.ids.join(","));
  const joinedHidden = answeredHidden ?? cached.ids;
  const hiddenIds = useMemo<ReadonlySet<string>>(
    () => (joinedHidden === "" ? NO_IDS : new Set(joinedHidden.split(","))),
    [joinedHidden],
  );

  // Joined, so an unchanged Captain roster keeps the same Set identity.
  const joinedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const thread of threads) {
      if (isLongLivedThread(thread)) ids.add(thread.id);
    }
    if (rpcIds !== undefined) {
      for (const id of rpcIds) ids.add(id);
    }
    return [...ids].join(",");
  }, [threads, rpcIds]);
  const captainIds = useMemo<ReadonlySet<string>>(
    () => (joinedIds === "" ? NO_IDS : new Set(joinedIds.split(","))),
    [joinedIds],
  );

  // Only ask `needsYou` for ids Captain's own `captains` RPC listed.
  const joinedNeedsYouKeys = useMemo(() => {
    if (!available || rpcIds === undefined || rpcIds.length === 0) return "";
    const listed = new Set(rpcIds);
    return threads
      .filter((thread) => listed.has(thread.id) && !thread.isArchived)
      .map((thread) => thread.id)
      .join(",");
  }, [available, rpcIds, threads]);
  const keys = useMemo(
    () => (joinedNeedsYouKeys === "" ? NO_KEYS : joinedNeedsYouKeys.split(",")),
    [joinedNeedsYouKeys],
  );
  const counts = useRpcKeyedQuery({
    contract: captainContract,
    pluginId: CAPTAIN_PLUGIN_ID,
    method: "needsYou",
    keys,
    enabled: available && keys.length > 0,
  });
  const needsYou = (available && counts.data) || NO_COUNTS;

  // Placement reads only confirmed counts: a count still loading, or Captain
  // away, keeps each hidden Captain where its last confirmed count put it.
  const [confirmed, setConfirmed] = useState(cached.counts);
  const nextConfirmed = confirmNeedsYou(confirmed, available ? counts.data : undefined, hiddenIds);
  if (nextConfirmed !== confirmed) setConfirmed(nextConfirmed);
  useEffect(() => {
    writeHiddenCache(joinedHidden, nextConfirmed);
  }, [joinedHidden, nextConfirmed]);
  const joinedShelved = [...shelvedCaptainIds(hiddenIds, nextConfirmed)].join(",");
  const shelvedIds = useMemo<ReadonlySet<string>>(
    () => (joinedShelved === "" ? NO_IDS : new Set(joinedShelved.split(","))),
    [joinedShelved],
  );

  const refetchCaptains = captains.refetch;
  const refetchHidden = hidden.refetch;
  const refetchCounts = counts.refetch;
  const hasNeedsYouKeys = keys.length > 0;
  const refetch = useCallback(async () => {
    if (!available) return;
    await Promise.allSettled([
      refetchCaptains(),
      refetchHidden(),
      hasNeedsYouKeys ? refetchCounts() : Promise.resolve(),
    ]);
  }, [available, hasNeedsYouKeys, refetchCaptains, refetchHidden, refetchCounts]);

  return useMemo(
    () => ({ available, captainIds, hiddenIds, shelvedIds, needsYou, refetch }),
    [available, captainIds, hiddenIds, shelvedIds, needsYou, refetch],
  );
}
