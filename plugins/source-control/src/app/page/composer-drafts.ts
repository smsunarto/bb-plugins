/**
 * Per-Change unsaved composer store: holds open composer state, stable draft
 * ids, and typed text outside FileCard and TabBody lifecycles so scrolling,
 * tab switches, background head updates, and accidental Escape presses never
 * lose unsaved comments, replies, or edits.
 *
 * Subscriptions are granular: typing updates the stored buffer in place without
 * notifying file-level or open-state listeners, so a keystroke redraws only its
 * own Composer.
 */
import { useCallback, useSyncExternalStore } from "react";
import type { ChangeKey } from "../../core/ids.ts";
import { newDraftId } from "../review-data.ts";

export type DiffLineSide = "additions" | "deletions";

export type OpenNewComposer = {
  readonly key: string;
  readonly path: string;
  readonly side: DiffLineSide;
  readonly line: number;
  readonly draftId: string;
};

type ComposerEntry =
  | {
      kind: "new";
      key: string;
      path: string;
      side: DiffLineSide;
      line: number;
      open: boolean;
      text: string;
      draftId: string;
    }
  | {
      kind: "reply";
      key: string;
      path: string;
      itemId: string;
      open: boolean;
      text: string;
      draftId: string;
    }
  | {
      kind: "edit";
      key: string;
      path: string;
      targetDraftId: string;
      open: boolean;
      text: string;
      draftId: string;
    };

export function newComposerKey(path: string, side: DiffLineSide, line: number): string {
  return `new:${path}:${side}:${line}`;
}

export function replyComposerKey(itemId: string): string {
  return `reply:${itemId}`;
}

export function editComposerKey(draftId: string): string {
  return `edit:${draftId}`;
}

const NO_NEW_COMPOSERS: readonly OpenNewComposer[] = Object.freeze([]);

function scopeKey(changeKey: ChangeKey, path: string): string {
  return `${changeKey}\u0000${path}`;
}

function entryScopeKey(changeKey: ChangeKey, composerKey: string): string {
  return `${changeKey}\u0000${composerKey}`;
}

/** Stored entries per ChangeKey, keyed by composerKey. */
const byChange = new Map<ChangeKey, Map<string, ComposerEntry>>();
/** Cached open new-composer arrays per (changeKey, path) so snapshots stay referentially stable. */
const openNewCache = new Map<string, readonly OpenNewComposer[]>();
/** Listeners notified only when a (changeKey, path)'s open composer set changes. */
const pathListeners = new Map<string, Set<() => void>>();
/** Listeners notified only when a specific (changeKey, composerKey)'s open state changes. */
const openListeners = new Map<string, Set<() => void>>();

function changeMap(changeKey: ChangeKey): Map<string, ComposerEntry> {
  let map = byChange.get(changeKey);
  if (!map) {
    map = new Map();
    byChange.set(changeKey, map);
  }
  return map;
}

function notifyPath(changeKey: ChangeKey, path: string): void {
  const key = scopeKey(changeKey, path);
  openNewCache.delete(key);
  for (const listener of pathListeners.get(key) ?? []) listener();
}

function notifyOpen(changeKey: ChangeKey, composerKey: string): void {
  const key = entryScopeKey(changeKey, composerKey);
  for (const listener of openListeners.get(key) ?? []) listener();
}

function subscribeTo(map: Map<string, Set<() => void>>, key: string, listener: () => void) {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0) map.delete(key);
  };
}

/** Current entry for `(changeKey, composerKey)`, whether open or closed-with-buffered-draft. */
export function getComposerDraft(
  changeKey: ChangeKey | null | undefined,
  composerKey: string,
): { readonly open: boolean; readonly text: string; readonly draftId: string } | null {
  if (!changeKey) return null;
  return byChange.get(changeKey)?.get(composerKey) ?? null;
}

/** Opens (or reopens with its buffered text) a new line composer without closing sibling composers. */
export function openNewComposer(
  changeKey: ChangeKey,
  path: string,
  side: DiffLineSide,
  line: number,
): OpenNewComposer {
  const key = newComposerKey(path, side, line);
  const map = changeMap(changeKey);
  const existing = map.get(key);
  if (existing && existing.kind === "new") {
    if (!existing.open) {
      existing.open = true;
      notifyPath(changeKey, path);
      notifyOpen(changeKey, key);
    }
    return { key, path, side, line, draftId: existing.draftId };
  }
  const created: ComposerEntry = {
    kind: "new",
    key,
    path,
    side,
    line,
    open: true,
    text: "",
    draftId: newDraftId(),
  };
  map.set(key, created);
  notifyPath(changeKey, path);
  notifyOpen(changeKey, key);
  return { key, path, side, line, draftId: created.draftId };
}

/** Opens (or reopens with its buffered text) a reply composer for an item. */
export function openReplyComposer(changeKey: ChangeKey, itemId: string, path: string): string {
  const key = replyComposerKey(itemId);
  const map = changeMap(changeKey);
  const existing = map.get(key);
  if (existing && existing.kind === "reply") {
    if (!existing.open) {
      existing.open = true;
      notifyPath(changeKey, path);
      notifyOpen(changeKey, key);
    }
    return existing.draftId;
  }
  const created: ComposerEntry = {
    kind: "reply",
    key,
    path,
    itemId,
    open: true,
    text: "",
    draftId: newDraftId(),
  };
  map.set(key, created);
  notifyPath(changeKey, path);
  notifyOpen(changeKey, key);
  return created.draftId;
}

/** Opens (or reopens with its buffered text) an edit composer for a pending draft. */
export function openEditComposer(
  changeKey: ChangeKey,
  draftId: string,
  path: string,
  initial: string,
): void {
  const key = editComposerKey(draftId);
  const map = changeMap(changeKey);
  const existing = map.get(key);
  if (existing && existing.kind === "edit") {
    if (!existing.open) {
      existing.open = true;
      notifyPath(changeKey, path);
      notifyOpen(changeKey, key);
    }
    return;
  }
  map.set(key, {
    kind: "edit",
    key,
    path,
    targetDraftId: draftId,
    open: true,
    text: initial,
    draftId,
  });
  notifyPath(changeKey, path);
  notifyOpen(changeKey, key);
}

/** Updates the typed text buffer in place without re-rendering file-level subscribers. */
export function setComposerText(
  changeKey: ChangeKey | null | undefined,
  composerKey: string,
  text: string,
): void {
  if (!changeKey) return;
  const entry = byChange.get(changeKey)?.get(composerKey);
  if (entry) entry.text = text;
}

/**
 * Closes a composer. With `keepDraft: true` (e.g. Escape on dirty text), the
 * typed buffer stays stored so reopening the same target restores it; with
 * `keepDraft: false` (Cancel or Save), the entry is removed.
 */
export function closeComposer(
  changeKey: ChangeKey | null | undefined,
  composerKey: string,
  { keepDraft = false }: { keepDraft?: boolean } = {},
): void {
  if (!changeKey) return;
  const map = byChange.get(changeKey);
  const entry = map?.get(composerKey);
  if (!entry) return;
  const wasOpen = entry.open;
  if (keepDraft) {
    entry.open = false;
  } else {
    map!.delete(composerKey);
    if (map!.size === 0) byChange.delete(changeKey);
  }
  if (wasOpen) {
    notifyPath(changeKey, entry.path);
    notifyOpen(changeKey, composerKey);
  }
}

/** Whether `(changeKey, path)` currently has any open composer (new, reply, or edit). */
export function hasOpenComposer(changeKey: ChangeKey | null | undefined, path: string): boolean {
  if (!changeKey) return false;
  const map = byChange.get(changeKey);
  if (!map) return false;
  for (const entry of map.values()) {
    if (entry.open && entry.path === path) return true;
  }
  return false;
}

function getOpenNewComposers(
  changeKey: ChangeKey | null | undefined,
  path: string,
): readonly OpenNewComposer[] {
  if (!changeKey) return NO_NEW_COMPOSERS;
  const key = scopeKey(changeKey, path);
  const cached = openNewCache.get(key);
  if (cached) return cached;
  const map = byChange.get(changeKey);
  if (!map) return NO_NEW_COMPOSERS;
  const open: OpenNewComposer[] = [];
  for (const entry of map.values()) {
    if (entry.kind === "new" && entry.open && entry.path === path) {
      open.push({
        key: entry.key,
        path: entry.path,
        side: entry.side,
        line: entry.line,
        draftId: entry.draftId,
      });
    }
  }
  const result = open.length === 0 ? NO_NEW_COMPOSERS : Object.freeze(open);
  openNewCache.set(key, result);
  return result;
}

/** Subscribes to all open new-line composers on `(changeKey, path)`. */
export function useOpenNewComposers(
  changeKey: ChangeKey | null | undefined,
  path: string,
): readonly OpenNewComposer[] {
  const subscribe = useCallback(
    (listener: () => void) =>
      changeKey ? subscribeTo(pathListeners, scopeKey(changeKey, path), listener) : () => {},
    [changeKey, path],
  );
  const get = useCallback(() => getOpenNewComposers(changeKey, path), [changeKey, path]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Subscribes to whether `(changeKey, path)` has any open composer (new, reply, or edit). */
export function useHasOpenComposer(changeKey: ChangeKey | null | undefined, path: string): boolean {
  const subscribe = useCallback(
    (listener: () => void) =>
      changeKey ? subscribeTo(pathListeners, scopeKey(changeKey, path), listener) : () => {},
    [changeKey, path],
  );
  const get = useCallback(() => hasOpenComposer(changeKey, path), [changeKey, path]);
  return useSyncExternalStore(subscribe, get, get);
}

/** Subscribes to whether one specific `(changeKey, composerKey)` is currently open. */
export function useIsComposerOpen(
  changeKey: ChangeKey | null | undefined,
  composerKey: string,
): boolean {
  const subscribe = useCallback(
    (listener: () => void) =>
      changeKey
        ? subscribeTo(openListeners, entryScopeKey(changeKey, composerKey), listener)
        : () => {},
    [changeKey, composerKey],
  );
  const get = useCallback(
    () => (changeKey ? (byChange.get(changeKey)?.get(composerKey)?.open ?? false) : false),
    [changeKey, composerKey],
  );
  return useSyncExternalStore(subscribe, get, get);
}

/** Test-only: clears every stored composer draft and notifies subscribers. */
export function resetComposerDrafts(): void {
  byChange.clear();
  openNewCache.clear();
  for (const set of pathListeners.values()) for (const listener of set) listener();
  for (const set of openListeners.values()) for (const listener of set) listener();
}
