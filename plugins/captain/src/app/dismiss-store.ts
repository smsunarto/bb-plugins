/**
 * The banner's pending Dismisses, kept for the life of the running client so
 * they outlive the banner: moving to another thread or route mid-window
 * neither cancels a Dismiss nor sends it early. Each item waits out its own
 * `DISMISS_UNDO_MS`, then its Dismiss is sent once with the RPC call taken
 * at the press. Closing or reloading the app drops the windows still open:
 * nothing was dismissed, and the items show again.
 */
import { useSyncExternalStore } from "react";
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";

/** How long a refused Dismiss's reason stays under the banner. */
const DISMISS_FAILURE_MS = 10_000;

/** One refused Dismiss: the item's name and the server's reason. */
export type DismissRefusal = { label: string; reason: string };

/** One Captain's dismissals: in their Undo window, being sent, and refused. */
export type DismissState = {
  pending: readonly QueueItem[];
  sending: ReadonlySet<string>;
  refused: readonly DismissRefusal[];
};

/** How a pressed Dismiss is sent and reported, captured at the press. */
export type DismissSend = {
  /** Send this item's Dismiss; rejects with the server's refusal. */
  send: (item: QueueItem) => Promise<unknown>;
  /** The server refused it: read the item's read again. */
  refused: (item: QueueItem) => void;
  labelOf: (item: QueueItem) => string;
};

const EMPTY: DismissState = { pending: [], sending: new Set(), refused: [] };
const states = new Map<string, DismissState>();
const timers = new Map<string, number>();
const refusalTimers = new Map<string, number>();
const listeners = new Set<() => void>();

const timerKey = (captainId: string, key: string) => `${captainId}\u0000${key}`;

function update(captainId: string, change: (state: DismissState) => DismissState): void {
  states.set(captainId, change(states.get(captainId) ?? EMPTY));
  for (const listener of listeners) listener();
}

function setRefused(captainId: string, refused: readonly DismissRefusal[]): void {
  window.clearTimeout(refusalTimers.get(captainId));
  refusalTimers.delete(captainId);
  update(captainId, (state) => ({ ...state, refused }));
  if (refused.length === 0) return;
  refusalTimers.set(
    captainId,
    window.setTimeout(() => setRefused(captainId, []), DISMISS_FAILURE_MS),
  );
}

/** The window passed: send this item's Dismiss, once. */
function commit(captainId: string, item: QueueItem, how: DismissSend): void {
  timers.delete(timerKey(captainId, item.key));
  update(captainId, (state) => ({
    ...state,
    pending: state.pending.filter((each) => each.key !== item.key),
    sending: new Set([...state.sending, item.key]),
  }));
  how
    .send(item)
    .catch((error: unknown) => {
      const refusal = { label: how.labelOf(item), reason: (error as Error).message };
      setRefused(captainId, [...(states.get(captainId) ?? EMPTY).refused, refusal]);
      how.refused(item);
    })
    .finally(() =>
      update(captainId, (state) => {
        const sending = new Set(state.sending);
        sending.delete(item.key);
        return { ...state, sending };
      }),
    );
}

/** Hide `items` and start each one's Undo window; an item already dismissed is skipped. */
export function dismissItems(captainId: string, items: readonly QueueItem[], how: DismissSend) {
  const state = states.get(captainId) ?? EMPTY;
  const fresh = items.filter(
    (item) => !timers.has(timerKey(captainId, item.key)) && !state.sending.has(item.key),
  );
  if (fresh.length === 0) return;
  setRefused(captainId, []);
  for (const item of fresh) {
    timers.set(
      timerKey(captainId, item.key),
      window.setTimeout(() => commit(captainId, item, how), DISMISS_UNDO_MS),
    );
  }
  update(captainId, (current) => ({ ...current, pending: [...current.pending, ...fresh] }));
}

/** Cancel every open window of this Captain's; returns the items it brought back. */
export function undoDismissals(captainId: string): readonly QueueItem[] {
  const { pending } = states.get(captainId) ?? EMPTY;
  for (const item of pending) {
    window.clearTimeout(timers.get(timerKey(captainId, item.key)));
    timers.delete(timerKey(captainId, item.key));
  }
  update(captainId, (state) => ({ ...state, pending: [] }));
  return pending;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** This Captain's dismissals, kept current. */
export function useDismissState(captainId: string): DismissState {
  return useSyncExternalStore(
    subscribe,
    () => states.get(captainId) ?? EMPTY,
    () => EMPTY,
  );
}

/** Drop every window and refusal without sending; for tests, between cases. */
export function resetDismissals(): void {
  for (const timer of [...timers.values(), ...refusalTimers.values()]) window.clearTimeout(timer);
  timers.clear();
  refusalTimers.clear();
  states.clear();
  for (const listener of listeners) listener();
}
