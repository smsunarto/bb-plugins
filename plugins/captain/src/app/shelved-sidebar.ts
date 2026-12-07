import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";

/**
 * Whether the sidebar can draw the Shelved group, so Hide does something the
 * user can see. Only GTD Sidebar draws it, so Hide shows while GTD Sidebar is
 * installed and enabled, from bb's plugin list. bb resolves which thread list
 * draws in its own app, out of a plugin's reach; with GTD Sidebar enabled it
 * is the list unless the user picks another.
 *
 * A failed read is never kept: the next menu open, realtime reconnect or
 * plugin change reads again, so a transient failure recovers without a reload.
 */

export const GTD_SIDEBAR_PLUGIN_ID = "gtd-sidebar";
const READ_TIMEOUT_MS = 5_000;

/** True when bb lists GTD Sidebar as installed and enabled. */
export function gtdSidebarEnabled(plugins: readonly { id: string; enabled: boolean }[]): boolean {
  return plugins.some((plugin) => plugin.id === GTD_SIDEBAR_PLUGIN_ID && plugin.enabled);
}

type Sdk = ReturnType<typeof useSdk>;
interface Cache {
  /** The last successful answer; null before one lands. */
  enabled: boolean | null;
  /** The read in flight, if any. */
  request: Promise<void> | null;
  /** The last read failed, so the next trigger reads again. */
  failed: boolean;
  /** The menu key whose open last retried a failed read. */
  retriedFor: string | null;
  /** A realtime disconnect was seen since the last connect. */
  sawDisconnect: boolean;
  listeners: Set<() => void>;
  unsubscribes: (() => void)[];
}
const caches = new WeakMap<object, Cache>();

function cacheFor(sdk: Sdk): Cache {
  let cache = caches.get(sdk);
  if (cache === undefined) {
    cache = {
      enabled: null,
      request: null,
      failed: false,
      retriedFor: null,
      sawDisconnect: false,
      listeners: new Set(),
      unsubscribes: [],
    };
    caches.set(sdk, cache);
  }
  return cache;
}

async function listPlugins(sdk: Sdk): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("plugin list timed out")), READ_TIMEOUT_MS);
  });
  try {
    const { plugins } = await Promise.race([sdk.plugins.list(), timeout]);
    return gtdSidebarEnabled(plugins);
  } finally {
    clearTimeout(timer);
  }
}

async function readOnce(sdk: Sdk, cache: Cache): Promise<void> {
  try {
    const enabled = await listPlugins(sdk);
    cache.failed = false;
    if (enabled === cache.enabled) return;
    cache.enabled = enabled;
    for (const listener of cache.listeners) listener();
  } catch {
    // Not kept: the last answer stays, and the next trigger reads again.
    cache.failed = true;
  } finally {
    cache.request = null;
  }
}

function read(sdk: Sdk, cache: Cache): void {
  if (cache.request === null) cache.request = readOnce(sdk, cache);
}

/** After a failed read, one more read per menu opening on new threads. */
function retryForMenu(sdk: Sdk, cache: Cache, menuKey: string): void {
  if (!cache.failed || cache.retriedFor === menuKey) return;
  cache.retriedFor = menuKey;
  read(sdk, cache);
}

function subscribeChanges(sdk: Sdk, cache: Cache): void {
  if (cache.unsubscribes.length > 0 || typeof sdk.subscribe !== "function") return;
  cache.unsubscribes.push(
    sdk.subscribe({
      event: "system:changed",
      callback: (event) => {
        if (event.changes.includes("plugins-changed")) read(sdk, cache);
      },
    }),
    sdk.subscribe({
      event: "realtime:connection",
      callback: (event) => {
        if (event.state === "disconnected" || (event.state === "connecting" && event.reconnected)) {
          cache.sawDisconnect = true;
          return;
        }
        if (event.state === "connected" && (event.reconnected || cache.sawDisconnect)) {
          cache.sawDisconnect = false;
          read(sdk, cache);
        }
      },
    }),
  );
}

/**
 * Whether Hide can show: one shared read per SDK of bb's plugin list, read
 * again on plugin changes and realtime reconnects. `menuKey` changes whenever
 * a menu opens on another set of threads; after a failed read, that reads
 * again. False until the first read lands.
 */
export function useShelvedSidebar(menuKey: string): boolean {
  const sdk = useSdk();
  const cache = cacheFor(sdk);
  const subscribe = useCallback(
    (listener: () => void) => {
      cache.listeners.add(listener);
      subscribeChanges(sdk, cache);
      if (cache.enabled === null || cache.failed) read(sdk, cache);
      return () => {
        cache.listeners.delete(listener);
        if (cache.listeners.size > 0) return;
        for (const unsubscribe of cache.unsubscribes) unsubscribe();
        cache.unsubscribes.length = 0;
      };
    },
    [sdk, cache],
  );
  const enabled = useSyncExternalStore(
    subscribe,
    () => cache.enabled,
    () => cache.enabled,
  );
  // A menu opening on new threads retries a read that failed.
  useEffect(() => retryForMenu(sdk, cache, menuKey), [menuKey, sdk, cache]);
  return enabled === true;
}
