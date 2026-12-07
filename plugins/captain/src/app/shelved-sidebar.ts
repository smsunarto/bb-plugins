import { useCallback, useSyncExternalStore } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";

/**
 * Whether the sidebar on screen draws the Shelved group, so Hide does
 * something the user can see. Only GTD Sidebar's thread list draws it.
 *
 * bb resolves `sidebar.threadListProvider` in its own app: a pick of
 * `<plugin>/<slot>` wins while that plugin registers the slot, and
 * `__automatic__` (or a pick nothing registers) goes to the first non-bb
 * plugin's thread list. Plugins cannot read that resolution, so this mirrors
 * it from what they can read: bb's plugin list and the preference. GTD
 * Sidebar draws the list when it is enabled and serving, and the pick is its
 * slot, automatic, or a slot of a plugin that is not running. A third-party
 * thread list that bb ranks above it under automatic is not seen here.
 */

export const GTD_SIDEBAR_PLUGIN_ID = "gtd-sidebar";
const GTD_THREAD_LIST = `${GTD_SIDEBAR_PLUGIN_ID}/inbox`;
const THREAD_LIST_PREFERENCE = "sidebar.threadListProvider";
/** Statuses in which a plugin's frontend runs. */
const SERVING = new Set(["running", "degraded"]);
const READ_TIMEOUT_MS = 5_000;

type PluginRow = { id: string; enabled: boolean; status: string };

/**
 * True when GTD Sidebar's thread list draws the sidebar, given bb's plugin
 * list and the `sidebar.threadListProvider` pick.
 */
export function gtdSidebarDrawsList(plugins: readonly PluginRow[], pick: unknown): boolean {
  const serving = new Set(
    plugins.filter((plugin) => plugin.enabled && SERVING.has(plugin.status)).map((p) => p.id),
  );
  if (!serving.has(GTD_SIDEBAR_PLUGIN_ID)) return false;
  if (typeof pick !== "string" || pick === GTD_THREAD_LIST) return true;
  const slash = pick.indexOf("/");
  // A pin to another running plugin's list wins; anything else resolves to automatic.
  return slash <= 0 || !serving.has(pick.slice(0, slash));
}

type Sdk = ReturnType<typeof useSdk>;
interface Cache {
  /** null until the first read lands. */
  draws: boolean | null;
  request: Promise<void> | null;
  listeners: Set<() => void>;
  unsubscribes: (() => void)[];
}
const caches = new WeakMap<object, Cache>();

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error("timed out")), READ_TIMEOUT_MS);
    }),
  ]);
}

function refresh(sdk: Sdk, cache: Cache): void {
  const request = Promise.all([
    withTimeout(sdk.plugins.list()),
    withTimeout(sdk.system.uiPreferences.list()),
  ])
    .then(
      ([{ plugins }, { preferences }]) =>
        gtdSidebarDrawsList(
          plugins,
          (preferences as Record<string, { value?: unknown } | undefined>)[THREAD_LIST_PREFERENCE]
            ?.value,
        ),
      // A failed read keeps the last answer; before any, Hide stays off.
      () => cache.draws,
    )
    .then((draws) => {
      if (cache.request !== request || draws === cache.draws) return undefined;
      cache.draws = draws;
      for (const listener of cache.listeners) listener();
      return undefined;
    });
  cache.request = request;
}

function cacheFor(sdk: Sdk): Cache {
  let cache = caches.get(sdk);
  if (cache === undefined) {
    cache = { draws: null, request: null, listeners: new Set(), unsubscribes: [] };
    caches.set(sdk, cache);
  }
  return cache;
}

function subscribeChanges(sdk: Sdk, cache: Cache): void {
  if (cache.unsubscribes.length > 0 || typeof sdk.subscribe !== "function") return;
  cache.unsubscribes.push(
    sdk.subscribe({
      event: "system:changed",
      callback: (event) => {
        if (
          event.changes.includes("plugins-changed") ||
          event.changes.includes("ui-preferences-changed")
        ) {
          refresh(sdk, cache);
        }
      },
    }),
  );
}

/**
 * Whether the sidebar draws the Shelved group: one cached read per SDK of
 * bb's plugin list and thread-list pick, read again when either changes.
 * False until the first read lands.
 */
export function useShelvedSidebar(): boolean {
  const sdk = useSdk();
  const cache = cacheFor(sdk);
  const subscribe = useCallback(
    (listener: () => void) => {
      cache.listeners.add(listener);
      subscribeChanges(sdk, cache);
      if (cache.request === null) refresh(sdk, cache);
      return () => {
        cache.listeners.delete(listener);
        if (cache.listeners.size > 0) return;
        for (const unsubscribe of cache.unsubscribes) unsubscribe();
        cache.unsubscribes.length = 0;
        cache.request = null;
      };
    },
    [sdk, cache],
  );
  const draws = useSyncExternalStore(
    subscribe,
    () => cache.draws,
    () => cache.draws,
  );
  return draws === true;
}
