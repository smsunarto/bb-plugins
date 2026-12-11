import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { useCallback, useState, useSyncExternalStore } from "react";

/** Shared stable empty input object for parameterless RPC queries. */
export const NO_INPUT = {} as const;

/** A minimal external store holding one value, readable through `useSyncExternalStore`. */
export function createValueStore<V>(initial: V) {
  let value = initial;
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  return {
    get: () => value,
    set(next: V): void {
      if (Object.is(value, next)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    use: () =>
      useSyncExternalStore(
        subscribe,
        () => value,
        () => initial,
      ),
  };
}

/** A minimal keyed external store (`Map<string, V>`) with `use(key)` and `update(key, fn)`. */
export function createKeyedStore<V>(fallback: V) {
  const map = new Map<string, V>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const get = (key: string): V => map.get(key) ?? fallback;
  return {
    get,
    set(key: string, next: V): void {
      if (Object.is(get(key), next)) return;
      if (Object.is(next, fallback)) map.delete(key);
      else map.set(key, next);
      notify();
    },
    update(key: string, change: (current: V) => V): void {
      const next = change(get(key));
      if (Object.is(next, fallback)) map.delete(key);
      else map.set(key, next);
      notify();
    },
    clear(): void {
      map.clear();
      notify();
    },
    use: (key: string) =>
      useSyncExternalStore(
        subscribe,
        () => get(key),
        () => fallback,
      ),
    useSelect: <T>(select: (getValue: (key: string) => V) => T, server?: () => T) =>
      useSyncExternalStore(subscribe, () => select(get), server ?? (() => select(() => fallback))),
  };
}

/** Read JSON from localStorage, falling back when absent, malformed, or refused. */
export function readStoredJson<T>(key: string, parse: (raw: unknown) => T, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    return parse(JSON.parse(raw));
  } catch {
    return fallback;
  }
}

/** Write JSON to localStorage; ignores storage refusals so in-session state still holds. */
export function writeStoredJson(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage refused: the state still holds for this session.
  }
}

/** Remove a localStorage key; ignores storage refusals. */
export function removeStoredKey(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // Storage refused: ignore.
  }
}

/**
 * Per-thread persisted browser UI state keyed under `${pluginId}:${scope}:${threadId}`.
 * Re-reads synchronously when `threadId` changes so switching threads never flashes stale state.
 */
export function useStoredThreadState<T>(
  scope: string,
  threadId: string,
  parse: (raw: unknown) => T,
  fallback: T,
): [T, (next: T | ((current: T) => T)) => void] {
  const pluginId = usePluginId();
  const key = `${pluginId}:${scope}:${threadId}`;
  const [state, setState] = useState<{ key: string; value: T }>(() => ({
    key,
    value: readStoredJson(key, parse, fallback),
  }));
  const value = state.key === key ? state.value : readStoredJson(key, parse, fallback);
  const update = useCallback(
    (next: T | ((current: T) => T)) => {
      setState((previous) => {
        const current =
          previous.key === key ? previous.value : readStoredJson(key, parse, fallback);
        const resolved = typeof next === "function" ? (next as (c: T) => T)(current) : next;
        if (resolved === current && previous.key === key) return previous;
        writeStoredJson(key, resolved);
        return { key, value: resolved };
      });
    },
    [fallback, key, parse],
  );
  return [value, update];
}
