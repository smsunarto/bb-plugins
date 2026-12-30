// Captain integration for the sidebar.
//
// Shelf membership does not depend on Captain plugin availability: root
// Captain-origin threads (`isLongLivedThread`) always land on the Captains shelf
// from first paint, unioned with Captain's `captains` RPC ids when that answer
// exists (the RPC only adds, never removes). Availability gates only the New
// Captain navigation row and Captain RPCs, via one per-SDK cached read raced
// against a timeout and refreshed on `plugins-changed` and real realtime
// reconnects.
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcQuery as useRpcQuery,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import * as z from "zod";
import { CAPTAIN_PLUGIN_ID, captainContract, threadId } from "../lib/captain-contract";
import { untilDeadline } from "../lib/read-until-answered";
import { savedAnswer, saveAnswer, useSavedAnswer } from "../lib/saved-answer";
import { confirmNeedsYou, shelvedCaptainIds } from "../lib/project-groups";
import { readState, useTimedRead, type ListRead } from "./use-list-gate";
import { useRetained } from "./use-retained";
import { isLongLivedThread } from "../lib/long-lived";

const NO_INPUT = {};
const NO_KEYS: string[] = [];
const NO_IDS: ReadonlySet<string> = new Set();
const NO_COUNTS: Readonly<Record<string, number>> = {};
/** Statuses in which Captain's server answers its RPCs. */
const SERVING = new Set(["running", "degraded"]);
/** Failed tries at bb's plugin list before the sidebar stops showing it as loading. */
const AVAILABILITY_TRIES = 4;
/** The same for a plugin bb keeps calling "starting": about a minute and a half. */
const STARTING_TRIES = 8;
/**
 * The last `hiddenCaptains` answer and each hidden Captain's last confirmed
 * Needs you count, kept in this browser. Hidden Captains draw in the Shelved
 * group at first paint rather than flashing in the main list until Captain
 * answers, and a count still loading keeps the last confirmed placement.
 */
const HIDDEN = "hidden-captains";
const hiddenCopy = z.object({
  /** Hidden Captain ids. */
  ids: z.array(threadId),
  /** Each hidden Captain's last confirmed Needs you count. */
  counts: z.record(threadId, z.number().int().nonnegative()),
});

/**
 * 1 when bb last had Captain, 0 when it did not. Geometry only: never use a
 * previous session to enable actions or RPCs.
 */
const CAPTAIN_ROW = "captain-row";
const rowCopy = z.number();

/** Whether each plugin serves; undefined until bb has said so. */
interface SidebarPlugins {
  captain?: boolean;
  sourceControl?: boolean;
  /** The tries above ran out without an answer. */
  failed: boolean;
}

interface CaptainAvailabilityCache {
  available: SidebarPlugins;
  tries: number;
  retry?: ReturnType<typeof setTimeout>;
  /** Keep New Captain's place, unless this browser last saw bb without Captain. */
  reserveRow: boolean;
  pending: Promise<void> | null;
  /** Ends the pending read. */
  stop: AbortController;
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
      available: { failed: false },
      tries: 0,
      reserveRow: savedAnswer(CAPTAIN_ROW, rowCopy) !== 0,
      pending: null,
      stop: new AbortController(),
      unsubscribes: [],
      sawReconnect: false,
      listeners: new Set(),
    };
    availabilityCaches.set(sdk, cache);
  }
  return cache;
}

function setAvailable(cache: CaptainAvailabilityCache, available: SidebarPlugins): void {
  if (JSON.stringify(available) === JSON.stringify(cache.available)) return;
  cache.available = available;
  for (const listener of cache.listeners) listener();
}

/**
 * Reads bb's plugin list. A failed read, or one that finds a plugin still
 * starting, says nothing about it: the last answer stands and another try
 * follows, waiting longer each time, until the tries above run out. A newer
 * read replaces this one, and this one's promise then ends with it.
 */
function refreshAvailability(
  sdk: ReturnType<typeof useSdk>,
  cache: CaptainAvailabilityCache,
): Promise<void> {
  clearTimeout(cache.retry);
  cache.stop.abort();
  const request: Promise<void> = untilDeadline(
    sdk.plugins.list(),
    (cache.stop = new AbortController()),
  )
    .then(
      ({ plugins }) => {
        const serving = (id: string) => {
          const plugin = plugins.find((entry) => entry.id === id);
          if (!plugin?.enabled) return false;
          return plugin.status === "starting" ? undefined : SERVING.has(plugin.status);
        };
        return { captain: serving(CAPTAIN_PLUGIN_ID), sourceControl: serving("source-control") };
      },
      () => undefined,
    )
    .then((next): Promise<void> | undefined => {
      if (cache.pending !== request) return cache.pending ?? undefined;
      const unknown = next?.captain === undefined || next.sourceControl === undefined;
      cache.tries = unknown ? cache.tries + 1 : 0;
      const failed = cache.tries >= (next ? STARTING_TRIES : AVAILABILITY_TRIES);
      if (unknown && !failed) {
        cache.retry = setTimeout(
          () => {
            // While bb is away its reconnect reads the list again.
            if (!cache.sawReconnect) refreshAvailability(sdk, cache);
          },
          Math.min(500 * 2 ** cache.tries, 30_000),
        );
      }
      if (next?.captain !== undefined) saveAnswer(CAPTAIN_ROW, next.captain ? 1 : 0);
      setAvailable(cache, {
        captain: next?.captain ?? cache.available.captain,
        sourceControl: next?.sourceControl ?? cache.available.sourceControl,
        failed,
      });
      return undefined;
    });
  cache.pending = request;
  return request;
}

/** Reads the list with all its tries ahead again: Retry, a plugin change, a reconnect. */
function restartAvailability(
  sdk: ReturnType<typeof useSdk>,
  cache: CaptainAvailabilityCache,
): Promise<void> {
  cache.tries = 0;
  setAvailable(cache, { ...cache.available, failed: false });
  return refreshAvailability(sdk, cache);
}

function ensureSubscribed(sdk: ReturnType<typeof useSdk>, cache: CaptainAvailabilityCache): void {
  if (cache.unsubscribes.length > 0 || typeof sdk.subscribe !== "function") return;
  cache.unsubscribes.push(
    sdk.subscribe({
      event: "system:changed",
      callback: (event) => {
        if (event.changes.includes("plugins-changed")) void restartAvailability(sdk, cache);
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
          void restartAvailability(sdk, cache);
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
    cache.stop.abort();
    clearTimeout(cache.retry);
  }
  subscribedCaches.clear();
}

/**
 * Whether Captain is installed, enabled and serving, from one cached per-SDK
 * read of bb's plugin list raced against a timeout. Re-reads on `plugins-changed`
 * and on a real reconnect, and tries again after a failed or timed-out read.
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
  const { captain, sourceControl, failed } = available;
  const state: ListRead["state"] = captain !== undefined ? "ready" : failed ? "failed" : "loading";
  return {
    available: captain === true,
    state,
    reserveRow: captain ?? cache.reserveRow,
    // The rail's first default destination can register well after the rail.
    // This only reserves geometry. Actual navigation still needs a live item.
    reserveSourceControl: sourceControl ?? !failed,
    retry: () => restartAvailability(sdk, cache),
  };
}

export interface CaptainRoster {
  /** Whether the Captain plugin is confirmed running and serving RPCs. */
  available: boolean;
  /** Whether bb runs Captain, or did when this browser last knew. Geometry only. */
  expected: boolean;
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
  /** Captains whose count is still being read. */
  uncounted: ReadonlySet<string>;
  /**
   * Whether it is known which Captains are hidden: from this browser's copy,
   * from Captain's answers, or because those can't be had.
   */
  placed: boolean;
  /** Everything above that Captain answers. */
  read: ListRead;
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
  const {
    available,
    state: availability,
    reserveRow: expected,
    retry: retryAvailability,
  } = useCaptainAvailability();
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
  const cached = useSavedAnswer(HIDDEN, hiddenCopy);
  // The last answer holds while Captain is away, such as during a reload.
  const answeredHidden = useRetained(hidden.data?.ids.join(","));
  const joinedHidden = answeredHidden ?? cached?.ids.join(",") ?? "";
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
  const [confirmed, setConfirmed] = useState<Readonly<Record<string, number>>>(
    cached?.counts ?? NO_COUNTS,
  );
  const nextConfirmed = confirmNeedsYou(confirmed, available ? counts.data : undefined, hiddenIds);
  if (nextConfirmed !== confirmed) setConfirmed(nextConfirmed);
  const hasHidden = answeredHidden !== undefined || cached !== undefined;
  useEffect(() => {
    if (!hasHidden) return;
    saveAnswer(HIDDEN, {
      ids: joinedHidden === "" ? [] : joinedHidden.split(","),
      counts: nextConfirmed,
    });
  }, [hasHidden, joinedHidden, nextConfirmed]);
  const joinedShelved = [...shelvedCaptainIds(hiddenIds, nextConfirmed)].join(",");
  const shelvedIds = useMemo<ReadonlySet<string>>(
    () => (joinedShelved === "" ? NO_IDS : new Set(joinedShelved.split(","))),
    [joinedShelved],
  );

  // A Captain Captain does not list has no count to wait for, and without the
  // list no count is asked for.
  const listing = available ? readState(rpcIds, captains.error) : availability;
  const joinedUncounted =
    listing === "loading"
      ? joinedIds
      : keys.filter((id) => counts.data?.[id] === undefined).join(",");
  const states = available
    ? [
        listing,
        readState(answeredHidden, hidden.error),
        readState(joinedUncounted === "" ? true : undefined, counts.error),
      ]
    : [availability];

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
  // One failed read and one still out is still loading.
  const read = useTimedRead({
    name: "Captains",
    decorates: true,
    // bb's plugin list runs out of tries by itself.
    untimed: availability === "loading",
    retry: () => (available ? refetch() : retryAvailability()),
    state: states.includes("loading") ? "loading" : states.includes("failed") ? "failed" : "ready",
  });
  const { state } = read;
  const uncounted = useMemo<ReadonlySet<string>>(
    () =>
      state !== "loading" || joinedUncounted === "" ? NO_IDS : new Set(joinedUncounted.split(",")),
    [state, joinedUncounted],
  );
  const [placed, setPlaced] = useState(cached !== undefined);
  // With none hidden, a count places nothing.
  if (!placed && (state !== "loading" || answeredHidden === "")) setPlaced(true);

  return useMemo(
    () => ({
      available,
      expected,
      captainIds,
      hiddenIds,
      shelvedIds,
      needsYou,
      uncounted,
      placed,
      read,
      refetch,
    }),
    [
      available,
      expected,
      captainIds,
      hiddenIds,
      shelvedIds,
      needsYou,
      uncounted,
      placed,
      read,
      refetch,
    ],
  );
}
