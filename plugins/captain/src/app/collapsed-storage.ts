import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { useCallback, useState } from "react";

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
