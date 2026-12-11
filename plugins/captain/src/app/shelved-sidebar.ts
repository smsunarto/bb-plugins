import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";

export const GTD_SIDEBAR_PLUGIN_ID = "gtd-sidebar";
const READ_TIMEOUT_MS = 5_000;

/** True when bb lists GTD Sidebar as installed and enabled. */
export function gtdSidebarEnabled(plugins: readonly { id: string; enabled: boolean }[]): boolean {
  return plugins.some((plugin) => plugin.id === GTD_SIDEBAR_PLUGIN_ID && plugin.enabled);
}

type Sdk = ReturnType<typeof useSdk>;
interface Cache {
  enabled: boolean | null;
  request: Promise<void> | null;
  failed: boolean;
  retriedFor: string | null;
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

function read(sdk: Sdk, cache: Cache): void {
  if (cache.request !== null) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("plugin list timed out")), READ_TIMEOUT_MS);
  });
  cache.request = Promise.race([sdk.plugins.list(), timeout])
    .then(({ plugins }) => {
      cache.failed = false;
      const enabled = gtdSidebarEnabled(plugins);
      if (enabled === cache.enabled) return;
      cache.enabled = enabled;
      for (const listener of cache.listeners) listener();
      return undefined;
    })
    .catch(() => {
      cache.failed = true;
    })
    .finally(() => {
      clearTimeout(timer);
      cache.request = null;
    });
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
        } else if (event.state === "connected" && (event.reconnected || cache.sawDisconnect)) {
          cache.sawDisconnect = false;
          read(sdk, cache);
        }
      },
    }),
  );
}

function retryForMenu(sdk: Sdk, cache: Cache, menuKey: string): void {
  if (!cache.failed || cache.retriedFor === menuKey) return;
  cache.retriedFor = menuKey;
  read(sdk, cache);
}

/**
 * Whether Hide can show: one shared read per SDK of bb's plugin list, read
 * again on plugin changes and realtime reconnects. `menuKey` changes whenever
 * a menu opens on another set of threads; after a failed read, that reads again.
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
  useEffect(() => retryForMenu(sdk, cache, menuKey), [menuKey, sdk, cache]);
  return enabled === true;
}
