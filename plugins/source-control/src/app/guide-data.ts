/**
 * One Change's guide and viewed marks, read through the keyed
 * `guideForChange` query every surface shares, and the writes that change
 * them. Reading never starts a guide run; only the review page's
 * `useOpenGuide` does, once per Change it opens.
 *
 * Viewed marks keep their own pending overlay, as the review's checks do
 * (see review-data.ts): bb's keyed prediction dropped an earlier accepted
 * write when a second was predicted on the same key, so a tick shows the
 * reader's choice from the click until a read agrees, the write fails, or a
 * few seconds pass.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import type { GuideView, Viewed } from "../core/guide.ts";
import type { ChangeKey } from "../core/ids.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { useKeyedFailure, useSettled } from "./page/hooks.ts";

const NO_KEYS: readonly string[] = [];
const PENDING_MS = 5_000;

const markKey = (path: string, blob: string) => `${path}\u0000${blob}`;

type PendingMark = Viewed & { viewed: boolean };
type PendingMarkEntry = {
  value: PendingMark;
  token: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** Marks the reader made that no read has shown back yet: by Change, then `path\0blob`. */
const pendingEntries = new Map<ChangeKey, Map<string, PendingMarkEntry>>();
const pendingSnapshots = new Map<ChangeKey, ReadonlyMap<string, PendingMark>>();
const listenersByKey = new Map<ChangeKey, Set<() => void>>();
let nextMarkToken = 0;

function notifyKey(key: ChangeKey): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function rebuildMarks(key: ChangeKey): void {
  const map = pendingEntries.get(key);
  if (!map || map.size === 0) {
    pendingEntries.delete(key);
    pendingSnapshots.delete(key);
    return;
  }
  const snapshot = new Map<string, PendingMark>();
  for (const [id, entry] of map) snapshot.set(id, entry.value);
  pendingSnapshots.set(key, snapshot);
}

function setPendingBatch(key: ChangeKey, marks: readonly Viewed[], viewed: boolean): number {
  let map = pendingEntries.get(key);
  if (!map) {
    map = new Map();
    pendingEntries.set(key, map);
  }
  const token = ++nextMarkToken;
  for (const mark of marks) {
    const id = markKey(mark.path, mark.blob);
    const prev = map.get(id);
    if (prev?.timer !== null && prev?.timer !== undefined) clearTimeout(prev.timer);
    map.set(id, { value: { ...mark, viewed }, token, timer: null });
  }
  rebuildMarks(key);
  notifyKey(key);
  return token;
}

/** Drops every pending mark still owned by `token`, cancelling any pending handover timer. */
function clearPendingBatch(key: ChangeKey, marks: readonly Viewed[], token: number): void {
  const map = pendingEntries.get(key);
  if (!map) return;
  let changed = false;
  for (const mark of marks) {
    const id = markKey(mark.path, mark.blob);
    const entry = map.get(id);
    if (!entry || entry.token !== token) continue;
    if (entry.timer !== null) clearTimeout(entry.timer);
    map.delete(id);
    changed = true;
  }
  if (!changed) return;
  rebuildMarks(key);
  notifyKey(key);
}

function scheduleClearPendingBatch(key: ChangeKey, marks: readonly Viewed[], token: number): void {
  const map = pendingEntries.get(key);
  if (!map) return;
  const timer = setTimeout(() => clearPendingBatch(key, marks, token), PENDING_MS);
  for (const mark of marks) {
    const entry = map.get(markKey(mark.path, mark.blob));
    if (!entry || entry.token !== token) continue;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = timer;
  }
}

function setPending(key: ChangeKey, mark: Viewed, viewed: boolean): number {
  return setPendingBatch(key, [mark], viewed);
}

/** Drops the pending mark while `token` still owns it, cancelling any pending handover timer. */
function clearPending(key: ChangeKey, mark: Viewed, token: number): void {
  clearPendingBatch(key, [mark], token);
}

function scheduleClearPending(key: ChangeKey, mark: Viewed, token: number): void {
  scheduleClearPendingBatch(key, [mark], token);
}

function confirmPending(key: ChangeKey, read: GuideView): void {
  const map = pendingEntries.get(key);
  if (!map) return;
  const shown = new Set(read.viewed.map((mark) => markKey(mark.path, mark.blob)));
  let changed = false;
  for (const [id, entry] of map) {
    if (shown.has(id) !== entry.value.viewed) continue;
    if (entry.timer !== null) clearTimeout(entry.timer);
    map.delete(id);
    changed = true;
  }
  if (!changed) return;
  rebuildMarks(key);
  notifyKey(key);
}

function subscribeKey(key: ChangeKey | null, listener: () => void): () => void {
  if (!key) return () => {};
  let set = listenersByKey.get(key);
  if (!set) {
    set = new Set();
    listenersByKey.set(key, set);
  }
  set.add(listener);
  return () => {
    const current = listenersByKey.get(key);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByKey.delete(key);
  };
}

/** For tests: forget every pending mark. */
export function resetPendingViewed(): void {
  for (const map of pendingEntries.values()) {
    for (const entry of map.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
  }
  pendingEntries.clear();
  pendingSnapshots.clear();
  for (const listeners of listenersByKey.values()) {
    for (const listener of listeners) listener();
  }
}

function withPending(
  view: GuideView | undefined,
  pending: ReadonlyMap<string, Viewed & { viewed: boolean }> | undefined,
): GuideView | undefined {
  if (!view || !pending) return view;
  const marks = new Map(view.viewed.map((mark) => [markKey(mark.path, mark.blob), mark]));
  let changed = false;
  for (const [id, mark] of pending) {
    if (mark.viewed === marks.has(id)) continue;
    changed = true;
    if (mark.viewed) marks.set(id, { path: mark.path, blob: mark.blob });
    else marks.delete(id);
  }
  return changed ? { ...view, viewed: [...marks.values()] } : view;
}

export type GuideRead = {
  /** Undefined until the first read answers. */
  view: GuideView | undefined;
  error: string | null;
  /** The first read answered or failed, and a Retry after that does not take back what was drawn. */
  settled: boolean;
  /** Reads the guide again; resolves once the read settles, failed or not. */
  refetch(): Promise<void>;
};

export type SharedGuide = { key: ChangeKey; read: GuideRead };

/** Provided once per open Change by Review so descendants share one guide query and pending-viewed overlay. */
export const ChangeGuideContext = createContext<SharedGuide | null>(null);

/** The Change's guide with the reader's unconfirmed viewed marks applied. Never starts a run. */
export function useGuide(key: ChangeKey | null, enabled = true): GuideRead {
  const shared = useContext(ChangeGuideContext);
  const fromContext = shared !== null && key !== null && shared.key === key;
  const ownKey = fromContext ? null : key;
  const keys = useMemo(() => (ownKey ? [ownKey] : NO_KEYS), [ownKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "guideForChange",
    keys,
    enabled: enabled && ownKey !== null,
  });
  const read = ownKey ? query.data?.[ownKey] : undefined;
  const subscribe = useCallback((listener: () => void) => subscribeKey(ownKey, listener), [ownKey]);
  const getSnapshot = useCallback(
    () => (ownKey ? pendingSnapshots.get(ownKey) : undefined),
    [ownKey],
  );
  const pending = useSyncExternalStore(subscribe, getSnapshot);
  // A read that shows a pending mark as the reader left it confirms it.
  useLayoutEffect(() => {
    if (!ownKey || !read || !pending) return;
    confirmPending(ownKey, read);
  }, [ownKey, read, pending]);
  const view = useMemo(
    () => (ownKey ? withPending(read, pending) : undefined),
    [ownKey, read, pending],
  );
  const { refetch } = query;
  const retry = useCallback(() => refetch(), [refetch]);
  const failure = useKeyedFailure(query, ownKey);
  const error = view === undefined ? failure : null;
  const settled = useSettled(ownKey, view !== undefined || error !== null);
  const own = useMemo(
    () => ({
      view,
      error,
      settled,
      refetch: retry,
    }),
    [view, error, settled, retry],
  );
  return fromContext ? shared.read : own;
}

export type ViewedActions = {
  /** Marks `path` viewed or not at `blob`, the file's `viewedBlob`. */
  setViewed(path: string, blob: string, viewed: boolean): void;
  /** Marks a group of files viewed or not in one transaction. */
  setViewedBatch(marks: readonly Viewed[], viewed: boolean): void;
};

/** The viewed writes for one Change, as one object that never changes. */
export function useViewedActions(key: ChangeKey): ViewedActions {
  // Predicted by the pending marks above, never by bb's keyed prediction.
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "setViewed" });
  const batchMutation = useRpcMutation({
    contract: sourceControlContract,
    method: "setViewedBatch",
  });
  const mutate = useRef(mutation.mutate);
  const mutateBatch = useRef(batchMutation.mutate);
  useLayoutEffect(() => {
    mutate.current = mutation.mutate;
    mutateBatch.current = batchMutation.mutate;
  });
  return useMemo<ViewedActions>(
    () => ({
      setViewed(path, blob, viewed) {
        const mark = { path, blob };
        const token = setPending(key, mark, viewed);
        // A failed write drops its prediction at once; the box shows what the server has.
        void mutate.current({ key, path, blob, viewed }).then(
          () => scheduleClearPending(key, mark, token),
          (error: unknown) => {
            clearPending(key, mark, token);
            toast.error("Couldn't update viewed status", {
              description:
                error instanceof Error && error.message ? error.message : "The request failed.",
            });
          },
        );
      },
      setViewedBatch(marks, viewed) {
        if (marks.length === 0) return;
        const list = [...marks];
        const token = setPendingBatch(key, list, viewed);
        void mutateBatch.current({ key, marks: list, viewed }).then(
          () => scheduleClearPendingBatch(key, list, token),
          (error: unknown) => {
            clearPendingBatch(key, list, token);
            toast.error("Couldn't update viewed status", {
              description:
                error instanceof Error && error.message ? error.message : "The request failed.",
            });
          },
        );
      },
    }),
    [key],
  );
}

/**
 * Starts the Change's guide run when it has none: the review page calls this
 * for the Change it opens, with its head once known. It asks once per mount,
 * and again only when the head moves on a Change the server left with no run,
 * as an empty Change that gets commits. A failed run waits for Try again or
 * the page's next mount; a written guide carries forward. An ask that never
 * reached the server is made again on the next head or guide read.
 */
export function useOpenGuide(key: ChangeKey, head: string | null): void {
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "openGuide" });
  const mutate = useRef(mutation.mutate);
  useLayoutEffect(() => {
    mutate.current = mutation.mutate;
  });
  const { view } = useGuide(key);
  const idle = view?.phase === "none";
  // The head the server last answered an ask for; whether one is on its way; and the
  // guide read an ask failed on, so the next read asks again.
  const asked = useRef<string | null>(null);
  const asking = useRef(false);
  const failedOn = useRef<{ view: GuideView | undefined } | null>(null);
  useEffect(() => {
    if (head === null || asking.current || asked.current === head) return;
    if (asked.current !== null && !idle) return;
    if (failedOn.current !== null && failedOn.current.view === view) return;
    asking.current = true;
    failedOn.current = null;
    const ask = async () => {
      try {
        // The server answers with the run's state and marks the guide's tag stale; reads refresh from that.
        await mutate.current({ key });
        asked.current = head;
      } catch {
        failedOn.current = { view };
      } finally {
        asking.current = false;
      }
    };
    void ask();
  }, [key, head, idle, view]);
}

export type Rewrite = {
  /** Resolves to whether the answer has a run going, or null when the call failed. */
  rewrite(): Promise<boolean | null>;
  pending: boolean;
  error: string | null;
};

/** "Regenerate guide" and "Try again": a new run for the Change's current head. */
export function useRewriteGuide(key: ChangeKey): Rewrite {
  const mutation = useRpcMutation({ contract: sourceControlContract, method: "rewriteGuide" });
  const mutate = useRef(mutation.mutate);
  useLayoutEffect(() => {
    mutate.current = mutation.mutate;
  });
  const rewrite = useMemo(
    () => () =>
      mutate.current({ key }).then(
        (view) => view.phase === "waiting" || view.phase === "writing",
        () => null,
      ),
    [key],
  );
  const error = mutation.error ? mutation.error.message : null;
  return useMemo(
    () => ({
      rewrite,
      pending: mutation.isPending,
      error,
    }),
    [rewrite, mutation.isPending, error],
  );
}
