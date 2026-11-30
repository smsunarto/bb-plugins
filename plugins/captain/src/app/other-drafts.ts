/**
 * Other… drafts: an answer being typed, per Captain and queue item, kept in
 * this browser's localStorage. The banner and the Overview read the same
 * draft, so one updates the other as the user types, and a draft survives a
 * tab switch, a panel remount and a reload. Only the text is kept; whether an
 * editor is open stays with each surface. An empty draft is no draft.
 */
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { useCallback, useSyncExternalStore } from "react";
import { readStoredJson, writeStoredJson } from "./collapsed-storage.ts";

const listeners = new Set<() => void>();
/** Drafts as last read or written, so a render reads storage once per key. */
const cache = new Map<string, string | null>();

function storageKey(pluginId: string, captainId: string, itemKey: string): string {
  return `${pluginId}:other-draft:${captainId}:${itemKey}`;
}

const parseDraft = (raw: unknown): string | null =>
  typeof raw === "string" && raw !== "" ? raw : null;

function read(key: string): string | null {
  if (!cache.has(key)) cache.set(key, readStoredJson(key, parseDraft, null));
  return cache.get(key) ?? null;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Another window of this browser typed or sent a draft.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || !event.key.includes(":other-draft:")) return;
    cache.delete(event.key);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function write(key: string, value: string | null): void {
  const next = value === "" ? null : value;
  if (read(key) === next) return;
  cache.set(key, next);
  if (next === null) {
    try {
      window.localStorage.removeItem(key);
    } catch {
      // Storage refused: the draft still clears for this session.
    }
  } else {
    writeStoredJson(key, next);
  }
  notify();
}

/**
 * The Other… draft for one queue item, and its setter: a string keeps it, an
 * empty string or null drops it. Drop it once the server took the answer.
 */
export function useOtherDraft(
  captainId: string,
  itemKey: string | null,
): [string | null, (value: string | null) => void] {
  const pluginId = usePluginId();
  const key = itemKey === null ? null : storageKey(pluginId, captainId, itemKey);
  const draft = useSyncExternalStore(subscribe, () => (key === null ? null : read(key)));
  const set = useCallback(
    (value: string | null) => {
      if (key !== null) write(key, value);
    },
    [key],
  );
  return [draft, set];
}

/** An option prefilled into Other…, so the user can add a caveat before sending. */
export function prefillText(option: string): string {
  return `${option} `;
}

/** Tests only: forget the cached drafts, as a reload would. */
export function resetDraftCache(): void {
  cache.clear();
}
