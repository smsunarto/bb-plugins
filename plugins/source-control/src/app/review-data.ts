/**
 * One Change's review, read through the keyed `reviewForChange` query that
 * the rail, the diff's annotations and the thread tab's card all share, and
 * the writes that change it. Writes show at once, so a checkbox ticked
 * anywhere is ticked everywhere; the server's next read is the truth and
 * replaces the prediction.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcMutation as useRpcMutation,
} from "@get-bb/plugin-sdk/app";
import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { toast } from "sonner";
import type { ChangeKey } from "../core/ids.ts";
import type {
  BatchInput,
  BatchView,
  ChangeReview,
  Draft,
  DraftInput,
  Tray,
} from "../core/items.ts";
import { sourceControlContract } from "../contract/rpc.ts";
import { useShownFailure } from "./page/hooks.ts";
import { EMPTY_STABLE, ReviewInterner, type StableReview } from "./review-model.ts";

const NO_KEYS: readonly string[] = [];

// ── Pending writes ─────────────────────────────────────────────────────

/**
 * Writes the reader made that the server has not shown back yet. bb's keyed
 * prediction loses an earlier accepted write when a later one is predicted on
 * the same Change, so a second check unticked the first and a second comment
 * replaced the first until a reload. The review keeps its own predictions
 * instead: each shows from the click until a read agrees, the write fails, or
 * a few seconds after it succeeds, when the server's read is the truth.
 * workaround:source-control/keyed-prediction-drop
 */
const PENDING_MS = 5_000;
const listenersByKey = new Map<ChangeKey, Set<() => void>>();

function subscribePending(key: ChangeKey | null, listener: () => void): () => void {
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

function notifyPending(key: ChangeKey): void {
  const listeners = listenersByKey.get(key);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

function notifyAllPending(): void {
  for (const listeners of listenersByKey.values()) {
    for (const listener of listeners) listener();
  }
}

function errorDetail(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** One kind of write: how it shows on a read, and when a read shows it done. */
type PendingKind<V> = {
  apply(review: ChangeReview, pending: ReadonlyMap<string, V>): ChangeReview;
  agrees(read: ChangeReview, id: string, value: V): boolean;
};

type PendingEntry<V> = {
  value: V;
  token: number;
  timer: ReturnType<typeof setTimeout> | null;
};

/** A kind's pending writes, by Change and id, owned by monotonic write tokens. */
class PendingWrites<V> {
  private entries = new Map<ChangeKey, Map<string, PendingEntry<V>>>();
  private snapshots = new Map<ChangeKey, ReadonlyMap<string, V>>();
  private nextToken = 0;
  readonly kind: PendingKind<V>;
  constructor(kind: PendingKind<V>) {
    this.kind = kind;
  }

  get(key: ChangeKey): ReadonlyMap<string, V> | undefined {
    return this.snapshots.get(key);
  }

  private rebuild(key: ChangeKey): void {
    const map = this.entries.get(key);
    if (!map || map.size === 0) {
      this.entries.delete(key);
      this.snapshots.delete(key);
      return;
    }
    const snapshot = new Map<string, V>();
    for (const [id, entry] of map) snapshot.set(id, entry.value);
    this.snapshots.set(key, snapshot);
  }

  /** Shows `value` for `id`, superseding any earlier entry and cancelling its timer. */
  set(key: ChangeKey, id: string, value: V): number {
    let map = this.entries.get(key);
    if (!map) {
      map = new Map();
      this.entries.set(key, map);
    }
    const prev = map.get(id);
    if (prev?.timer !== null && prev?.timer !== undefined) clearTimeout(prev.timer);
    const token = ++this.nextToken;
    map.set(id, { value, token, timer: null });
    this.rebuild(key);
    notifyPending(key);
    return token;
  }

  /** Drops `id` while `token` still owns the entry, cancelling any pending handover timer. */
  clear(key: ChangeKey, id: string, token: number): void {
    const map = this.entries.get(key);
    const entry = map?.get(id);
    if (!entry || entry.token !== token) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    map!.delete(id);
    this.rebuild(key);
    notifyPending(key);
  }

  /** Schedules handover cleanup once the server write succeeds, while `token` still owns it. */
  scheduleClear(key: ChangeKey, id: string, token: number, delayMs = PENDING_MS): void {
    const entry = this.entries.get(key)?.get(id);
    if (!entry || entry.token !== token) return;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => this.clear(key, id, token), delayMs);
  }

  /** Shows a write at once; a failed one drops it, a done one hands over to the reads. */
  async write(key: ChangeKey, id: string, value: V, send: () => Promise<unknown>): Promise<void> {
    const token = this.set(key, id, value);
    try {
      await send();
    } catch (error) {
      this.clear(key, id, token);
      throw error;
    }
    this.scheduleClear(key, id, token);
  }

  /** Drops what `read` already shows, cancelling handover timers for confirmed entries. */
  confirm(key: ChangeKey, read: ChangeReview): void {
    const map = this.entries.get(key);
    if (!map) return;
    let changed = false;
    for (const [id, entry] of map) {
      if (!this.kind.agrees(read, id, entry.value)) continue;
      if (entry.timer !== null) clearTimeout(entry.timer);
      map.delete(id);
      changed = true;
    }
    if (!changed) return;
    this.rebuild(key);
    notifyPending(key);
  }

  reset(): void {
    for (const map of this.entries.values()) {
      for (const entry of map.values()) {
        if (entry.timer !== null) clearTimeout(entry.timer);
      }
    }
    this.entries.clear();
    this.snapshots.clear();
  }
}

/** A box the reader checked (true) or unchecked (false). */
const checks = new PendingWrites<boolean>({
  apply(review, pending) {
    const selected = new Set(review.selected);
    for (const [id, checked] of pending) {
      if (checked) selected.add(id);
      else selected.delete(id);
    }
    return selected.size === review.selected.length &&
      review.selected.every((id) => selected.has(id))
      ? review
      : { ...review, selected: [...selected] };
  },
  agrees: (read, id, checked) => read.selected.includes(id) === checked,
});

/** A draft the reader saved (its input) or deleted (null). */
const drafts = new PendingWrites<DraftInput | null>({
  apply(review, pending) {
    const next: Draft[] = [];
    for (const draft of review.drafts) {
      if (!pending.has(draft.id)) next.push(draft);
      else {
        const input = pending.get(draft.id);
        // Times are the server's; an edit keeps them.
        if (input) next.push({ ...draft, ...input, state: "pending" });
      }
    }
    for (const [id, input] of pending)
      if (input && !review.drafts.some((draft) => draft.id === id))
        next.push({ ...input, state: "pending", createdAt: 0, updatedAt: 0 });
    return { ...review, drafts: next };
  },
  agrees(read, id, value) {
    const shown = read.drafts.find((draft) => draft.id === id);
    if (value === null) return shown === undefined;
    return shown !== undefined && shown.body === value.body && shown.replyTo === value.replyTo;
  },
});

/** An item the reader dismissed: gone from the items and the selection. */
const dismissals = new PendingWrites<true>({
  apply: (review, pending) => ({
    ...review,
    items: review.items.filter((item) => !pending.has(item.id)),
    selected: review.selected.filter((id) => !pending.has(id)),
  }),
  agrees: (read, id) => !read.items.some((item) => item.id === id),
});

/** For tests: forget every pending write. */
export function resetPendingWrites(): void {
  checks.reset();
  drafts.reset();
  dismissals.reset();
  notifyAllPending();
}

/** The server's review with one kind's pending writes applied. */
function withPending<V>(
  review: ChangeReview | undefined,
  writes: PendingWrites<V>,
  pending: ReadonlyMap<string, V> | undefined,
): ChangeReview | undefined {
  return review && pending ? writes.kind.apply(review, pending) : review;
}

export type ReviewRead = {
  /** Undefined until the first read answers. */
  review: ChangeReview | undefined;
  stable: StableReview;
  error: string | null;
  /** Reads the review again; resolves once the read settles, failed or not. */
  refetch(): Promise<void>;
};

export type SharedReview = { key: ChangeKey; read: ReviewRead };

/** Provided once per open Change by Review so descendants share one query, pending overlay, and ReviewInterner. */
export const ChangeReviewContext = createContext<SharedReview | null>(null);

/** The Change's review; `enabled: false` reads only what is already cached. */
export function useChangeReview(key: ChangeKey | null, enabled = true): ReviewRead {
  const shared = useContext(ChangeReviewContext);
  const fromContext = shared !== null && key !== null && shared.key === key;
  const ownKey = fromContext ? null : key;
  const keys = useMemo(() => (ownKey ? [ownKey] : NO_KEYS), [ownKey]);
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "reviewForChange",
    keys,
    enabled: enabled && ownKey !== null,
  });
  const read = ownKey ? query.data?.[ownKey] : undefined;
  const subscribe = useCallback(
    (listener: () => void) => subscribePending(ownKey, listener),
    [ownKey],
  );
  const getChecked = useCallback(() => (ownKey ? checks.get(ownKey) : undefined), [ownKey]);
  const getSaved = useCallback(() => (ownKey ? drafts.get(ownKey) : undefined), [ownKey]);
  const getDismissed = useCallback(() => (ownKey ? dismissals.get(ownKey) : undefined), [ownKey]);
  const checked = useSyncExternalStore(subscribe, getChecked);
  const saved = useSyncExternalStore(subscribe, getSaved);
  const dismissed = useSyncExternalStore(subscribe, getDismissed);
  // A read that shows a pending write as the reader left it confirms it.
  useLayoutEffect(() => {
    if (!ownKey || !read || !(checked || saved || dismissed)) return;
    checks.confirm(ownKey, read);
    drafts.confirm(ownKey, read);
    dismissals.confirm(ownKey, read);
  }, [ownKey, read, checked, saved, dismissed]);
  const review = useMemo(
    () =>
      ownKey
        ? withPending(
            withPending(withPending(read, checks, checked), drafts, saved),
            dismissals,
            dismissed,
          )
        : undefined,
    [ownKey, read, checked, saved, dismissed],
  );
  const interner = useMemo(() => (ownKey ? new ReviewInterner() : null), [ownKey]);
  const stable = useMemo(
    () => (interner ? interner.stable(review) : EMPTY_STABLE),
    [interner, review],
  );
  const { refetch } = query;
  const failure = useShownFailure(query, ownKey, enabled);
  const error = review === undefined ? failure : null;
  const own = useMemo(
    () => ({
      review,
      stable,
      error,
      refetch,
    }),
    [review, stable, error, refetch],
  );
  return fromContext ? shared.read : own;
}

export type ReviewActions = {
  setSelected(ids: readonly string[], selected: boolean): void;
  /** Removes a finding or a sent comment from the items, their counts and the selection at once. */
  dismissItem(id: string): Promise<void>;
  setTray(tray: Tray): void;
  /** Resolves once the server has the draft; rejects with what went wrong. */
  saveDraft(draft: DraftInput): Promise<void>;
  deleteDraft(id: string): Promise<void>;
};

/** The review's writes for one Change, as one object that never changes. */
export function useReviewActions(key: ChangeKey): ReviewActions {
  // Checks, drafts and dismissals are predicted by the pending writes above, not by bb's.
  const select = useRpcMutation({ contract: sourceControlContract, method: "setSelected" });
  const save = useRpcMutation({ contract: sourceControlContract, method: "saveDraft" });
  const remove = useRpcMutation({ contract: sourceControlContract, method: "deleteDraft" });
  const dismiss = useRpcMutation({ contract: sourceControlContract, method: "dismissItem" });
  // One value, so the last prediction is the right one.
  const tray = useRpcMutation({
    contract: sourceControlContract,
    method: "setTray",
    optimistic: (input, cache) =>
      cache.updateKey("reviewForChange", input.key, (current) =>
        current ? { ...current, tray: input.tray } : current,
      ),
  });
  const mutations = {
    select: select.mutate,
    save: save.mutate,
    remove: remove.mutate,
    dismiss: dismiss.mutate,
    tray: tray.mutate,
  };
  const latest = useRef(mutations);
  useLayoutEffect(() => {
    latest.current = mutations;
  });
  return useMemo<ReviewActions>(
    () => ({
      setSelected(ids, selected) {
        const list = [...ids];
        if (list.length === 0) return;
        const tokens = list.map((id) => ({ id, token: checks.set(key, id, selected) }));
        // A failed write drops its prediction at once; the box shows what the server has.
        void latest.current.select({ key, ids: list, selected }).then(
          () => {
            for (const { id, token } of tokens) checks.scheduleClear(key, id, token);
            return undefined;
          },
          (error: unknown) => {
            for (const { id, token } of tokens) checks.clear(key, id, token);
            toast.error("Couldn't update selection", {
              description: errorDetail(error, "The request failed."),
            });
            return undefined;
          },
        );
      },
      saveDraft: (draft) =>
        drafts.write(key, draft.id, draft, () => latest.current.save({ key, draft })),
      deleteDraft: (id) => drafts.write(key, id, null, () => latest.current.remove({ key, id })),
      dismissItem: (id) =>
        dismissals.write(key, id, true, () => latest.current.dismiss({ key, id })),
      setTray(next) {
        void latest.current.tray({ key, tray: next }).catch((error: unknown) => {
          toast.error("Couldn't update send target", {
            description: errorDetail(error, "The request failed."),
          });
        });
      },
    }),
    [key],
  );
}

// ── Sending ────────────────────────────────────────────────────────────

/** What a send asks for; the id is minted by `useSend`. */
export type SendRequest = Omit<BatchInput, "id">;

export type SendActions = {
  /**
   * Sends under a new batch id, or under the last id when the same request
   * failed to reach the server, so a repeated click can never send twice.
   */
  send(request: SendRequest): Promise<BatchView>;
  /** Sends a queued or failed batch again under its own id. */
  retry(batch: BatchView): Promise<BatchView>;
  stop(batchId: string): Promise<{ ok: true } | { ok: false; message: string }>;
};

/** The batch as the input that sent it, for Retry. */
export function batchInput(batch: BatchView): BatchInput {
  const { id, head, itemIds, draftIds, destination, target } = batch;
  return { id, head, itemIds, draftIds, destination, target };
}

function predicted(input: BatchInput, old: BatchView | undefined): BatchView {
  return {
    ...input,
    state: "sending",
    phase: "sending",
    problem: null,
    createdAt: old?.createdAt ?? 0,
    sentAt: null,
    threadId: old?.threadId ?? (input.target.kind === "thread" ? input.target.threadId : null),
    url: null,
    agent: null,
  };
}

/** A new batch id. */
export function newBatchId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `b-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/** Sending, retrying and stopping for one Change, as one object that never changes. */
export function useSend(key: ChangeKey): SendActions & { pending: boolean } {
  const mutation = useRpcMutation({
    contract: sourceControlContract,
    method: "sendBatch",
    optimistic: (input, cache) =>
      cache.updateKey("reviewForChange", input.key, (current) => {
        if (!current) return current;
        const old = current.batches.find((batch) => batch.id === input.batch.id);
        const next = predicted(input.batch, old);
        return {
          ...current,
          batches: [next, ...current.batches.filter((batch) => batch.id !== input.batch.id)],
        };
      }),
  });
  const stop = useRpcMutation({ contract: sourceControlContract, method: "stopAgent" });
  const latest = useRef({ send: mutation.mutate, stop: stop.mutate });
  useLayoutEffect(() => {
    latest.current = { send: mutation.mutate, stop: stop.mutate };
  });
  // The last request the server may not have seen, under the id it was sent with.
  const unconfirmed = useRef<{ id: string; json: string } | null>(null);
  const actions = useMemo<SendActions>(
    () => ({
      async send(request) {
        const json = JSON.stringify(request);
        const id = unconfirmed.current?.json === json ? unconfirmed.current.id : newBatchId();
        unconfirmed.current = { id, json };
        const batch = await latest.current.send({ key, batch: { ...request, id } });
        unconfirmed.current = null;
        return batch;
      },
      retry(batch) {
        return latest.current.send({ key, batch: batchInput(batch) });
      },
      stop(batchId) {
        return latest.current.stop({ key, batchId });
      },
    }),
    [key],
  );
  return useMemo(
    () => ({ ...actions, pending: mutation.isPending }),
    [actions, mutation.isPending],
  );
}

/** A new draft's id: minted once, so saving it again edits the same draft. */
export function newDraftId(): string {
  return (
    globalThis.crypto?.randomUUID?.() ?? `d-${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}
