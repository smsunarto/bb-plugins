import { useEffect } from "react";
import { createKeyedStore } from "./collapsed-storage.ts";
import { DISMISS_UNDO_MS, type QueueItem } from "../contract/queue.ts";

type Receipt = { key: string; id: string; task: string | null; label: string };
export type Hold = Receipt & { started: number; timer: number; send: () => void };

/** A narrow receipt may show only its first few characters. */
export function receiptLabel(entry: Hold, holds: readonly Hold[]) {
  const { task, id, label } = entry;
  const shared = !task || holds.some((other) => other.key !== entry.key && other.task === task);
  return [shared && `#${id}`, task, label].filter(Boolean).join(" · ");
}

export type AnswerFailure = { undelivered: boolean; reason: string; dismissed?: boolean };
type State = { holds: Hold[]; failures: Map<string, AnswerFailure> };
const empty: State = { holds: [], failures: new Map() };
const store = createKeyedStore(empty);
const pending = new Set<Hold>();
function flush() {
  for (const entry of pending) entry.send();
}

export function resetAnswerHolds() {
  for (const entry of pending) window.clearTimeout(entry.timer);
  pending.clear();
  if (typeof window !== "undefined") window.removeEventListener("pagehide", flush);
  store.clear();
}

function update(captainId: string, change: (state: State) => void) {
  store.update(captainId, (current) => {
    const next = { holds: [...current.holds], failures: new Map(current.failures) };
    change(next);
    return next.holds.length || next.failures.size ? next : empty;
  });
}

export function clearAnswerFailure(captainId: string, key: string) {
  if (store.get(captainId).failures.has(key)) update(captainId, (s) => s.failures.delete(key));
}

/** A pane can disappear during navigation. Only pagehide ends the undo window early. */
export function useAnswerHolds(
  captainId: string,
  items: readonly QueueItem[] | undefined,
  lastDismissal = 0,
) {
  const { holds, failures } = store.use(captainId);
  useEffect(() => {
    if (!items) return;
    for (const key of failures.keys()) {
      if (!items.some((item) => item.key === key)) clearAnswerFailure(captainId, key);
    }
  }, [captainId, items, failures]);
  function remove(key: string) {
    const entry = store.get(captainId).holds.find((h) => h.key === key);
    if (!entry || !pending.delete(entry)) return false;
    if (!pending.size) window.removeEventListener("pagehide", flush);
    window.clearTimeout(entry.timer);
    update(captainId, (s) => {
      s.holds = s.holds.filter((h) => h !== entry);
    });
    return true;
  }
  function hold(
    receipt: Receipt,
    commit: () => Promise<{ state: "answered" | "undelivered"; warnings: readonly string[] }>,
  ) {
    const { key } = receipt;
    if (store.get(captainId).holds.some((h) => h.key === key)) return;
    const send = async () => {
      if (!remove(key)) return;
      try {
        const result = await commit();
        if (result.state === "undelivered") {
          const reason = result.warnings.join("; ") || "Delivery failed";
          update(captainId, (s) => s.failures.set(key, { undelivered: true, reason }));
        } else clearAnswerFailure(captainId, key);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        update(captainId, (s) => s.failures.set(key, { undelivered: false, reason }));
      }
    };
    const entry = {
      ...receipt,
      started: performance.now(),
      send,
      timer: window.setTimeout(send, DISMISS_UNDO_MS),
    };
    if (!pending.size) window.addEventListener("pagehide", flush);
    pending.add(entry);
    update(captainId, (s) => {
      s.failures.delete(key);
      s.holds.push(entry);
    });
  }
  const latest = holds.at(-1);
  return {
    failures,
    dismissFailure(key: string) {
      const failure = store.get(captainId).failures.get(key);
      if (!failure?.undelivered) return clearAnswerFailure(captainId, key);
      update(captainId, (s) => s.failures.set(key, { ...failure, dismissed: true }));
    },
    hold,
    holds,
    latest: latest && latest.started >= lastDismissal ? latest : undefined,
    cancel: remove,
  };
}
