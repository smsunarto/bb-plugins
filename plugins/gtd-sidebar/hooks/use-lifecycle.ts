import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
  experimental_useRpcQuery as useRpcQuery,
  type ExperimentalRpcOptimisticCache,
} from "@get-bb/plugin-sdk/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { toast } from "sonner";
import {
  canPark,
  formatWakeTime,
  isThreadWorking,
  nextWakeDelayMs,
  predictLifecycleRows,
  resolveShelf,
  type LifecyclePrediction,
  type ThreadActivitySignals,
  type ThreadLifecycleRow,
  type ThreadShelf,
} from "../lib/lifecycle";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { SnoozeUndos } from "../lib/snooze-undos";
import { rosterFamilyIds } from "../lib/thread-family";
import { useCommittedEvent } from "./use-committed-event";
import { useOrderedWrites } from "./use-ordered-writes";
import { usePaintGate } from "./use-paint-gate";

const LIFECYCLE_READ = {};

type LifecycleAction =
  | { kind: "snooze"; snoozedUntil: number }
  | { kind: "wake" }
  | { kind: "undo"; canWake: () => Promise<boolean> };

interface LifecycleWrite {
  threadId: string;
  action: LifecycleAction;
  prediction: LifecyclePrediction;
}

function signalsFor(thread: PluginSidebarThread): ThreadActivitySignals {
  return {
    hasPendingInteraction: thread.hasPendingInteraction,
    isWorking: isThreadWorking(thread),
    latestAttentionAt: thread.latestAttentionAt,
  };
}

export interface LifecycleApi {
  shelfFor(thread: PluginSidebarThread): ThreadShelf;
  /**
   * Whether the shelves are worth painting yet: true once the first read
   * resolves or rejects. It does not mean the rows came from the server, and
   * nothing may be written on the strength of it.
   */
  shelvesReady: boolean;
  canPark(thread: PluginSidebarThread): boolean;
  wakeAtFor(thread: PluginSidebarThread): number | null;
  /** When the current snooze began; null while the thread is not snoozed. */
  snoozedAtFor(thread: PluginSidebarThread): number | null;
  /** Parks the family on the click; a failed write puts it back. */
  snooze(threadId: string, snoozedUntil: number): void;
  /** Wakes the family on the click; a failed write parks it again. */
  unsnooze(threadId: string): void;
}

/**
 * Reads the plugin's own lifecycle store and classifies threads onto shelves.
 *
 * The rows are bb's cached `listLifecycle` read, so a remounted sidebar draws
 * the last shelves at once and every window refreshes when the backend
 * invalidates the read. A refresh that fails keeps the rows on screen.
 *
 * `now` is state, not a render-time clock read: a snooze that elapses must
 * move its row without waiting for an unrelated re-render, and re-reading the
 * clock during render would make the classification unstable.
 *
 * Snooze and explicit wake draw on the click using the sidebar's roster.
 * Writes go out one at a time in click order. A toast Undo waits in that
 * queue and only predicts a wake when BB sends it; `SnoozeUndos` decides
 * then whether it still applies. BB's prediction holds
 * the write until a read taken after it lands. A failed write drops it.
 * Before the first read lands, writes draw over the
 * rows the newest write answered with. The backend's database stays the
 * record.
 */
export function useLifecycle(threads: readonly PluginSidebarThread[]): LifecycleApi {
  const { data, isLoading } = useRpcQuery({
    contract: gtdSidebarRpcContract,
    method: "listLifecycle",
    input: LIFECYCLE_READ,
  });
  const shelvesReady = usePaintGate(isLoading);
  const [now, setNow] = useState(() => Date.now());

  // bb asks for a write's prediction once, while `mutate` runs. The family and
  // its timestamp are fixed before then, so replaying the update is pure.
  const nextPrediction = useRef<LifecyclePrediction | null>(null);
  const optimistic = (
    _input: unknown,
    cache: ExperimentalRpcOptimisticCache<typeof gtdSidebarRpcContract>,
  ) => {
    const prediction = nextPrediction.current;
    if (prediction === null) return;
    cache.update("listLifecycle", LIFECYCLE_READ, (current) => ({
      rows: predictLifecycleRows(current.rows, prediction),
    }));
  };
  const snoozeWrite = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "snooze",
    optimistic,
  });
  const wakeWrite = useRpcMutation({
    contract: gtdSidebarRpcContract,
    method: "unsnooze",
    optimistic,
  });

  const writes = useOrderedWrites(async ({ threadId, action, prediction }: LifecycleWrite) => {
    if (action.kind === "undo" && !(await action.canWake())) return;
    nextPrediction.current = prediction;
    try {
      return action.kind === "snooze"
        ? snoozeWrite.mutate({ threadId, snoozedUntil: action.snoozedUntil })
        : wakeWrite.mutate({ threadId });
    } finally {
      nextPrediction.current = null;
    }
  });
  const [undos] = useState(() => new SnoozeUndos());
  const base = data?.rows ?? writes.answer?.rows;
  // bb keeps an unchanged read's rows, so a refresh that changes nothing
  // leaves the map, and the sidebar's partition, alone.
  const drawn = useMemo(() => {
    const rows = writes.unsettled.reduce<readonly ThreadLifecycleRow[]>(
      (current, { action, prediction }) =>
        action.kind === "undo" ? current : predictLifecycleRows(current, prediction),
      base ?? [],
    );
    return new Map(rows.map((row) => [row.threadId, row]));
  }, [base, writes.unsettled]);

  // Arm one timer for the soonest wake instead of polling: the shelf empties
  // the moment a snooze expires, and nothing ticks while nothing is snoozed.
  useEffect(() => {
    // Read a fresh clock here rather than trusting `now`: `now` is only
    // updated when a timer fires, so arming from it after a long idle period
    // would schedule a new snooze far too late.
    const armedAt = Date.now();
    const snoozedUntilValues = [...drawn.values()].map((row) => row.snoozedUntil);
    // A wake that is past on the wall clock but still ahead of the rendered
    // clock arms nothing — `nextWakeDelayMs` drops it — and leaves the row
    // parked for good. Catch the rendered clock up and let the next pass arm
    // whatever wakes remain.
    if (snoozedUntilValues.some((value) => value > now && value <= armedAt)) {
      // oxlint-disable-next-line react/set-state-in-effect -- catches the rendered clock up to a wake the timer already passed
      setNow(armedAt);
      return;
    }
    const delay = nextWakeDelayMs(snoozedUntilValues, armedAt);
    if (delay === null) return;
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [now, drawn]);

  const familyOf = useCommittedEvent((threadId: string) => rosterFamilyIds(threads, threadId));
  const write = useCommittedEvent((threadId: string, action: LifecycleAction) => {
    const threadIds = familyOf(threadId);
    const family = new Set(threadIds);
    const prediction: LifecyclePrediction = {
      threadIds,
      // Never earlier than the family's latest attention: bb stamps that on
      // its own clock, and a snooze that predates it wakes at once.
      snooze:
        action.kind === "snooze"
          ? {
              snoozedUntil: action.snoozedUntil,
              snoozedAt: Math.max(
                Date.now(),
                ...threads
                  .filter((thread) => family.has(thread.id))
                  .map((thread) => thread.latestAttentionAt),
              ),
            }
          : null,
    };
    return writes.write({ threadId, action, prediction });
  });

  return useMemo<LifecycleApi>(() => {
    const wake = (threadId: string, action: Exclude<LifecycleAction, { kind: "snooze" }>) => {
      write(threadId, action).catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : "Couldn’t wake the thread.");
      });
    };
    return {
      shelfFor: (thread) => resolveShelf(drawn.get(thread.id), signalsFor(thread), now),
      shelvesReady,
      canPark: (thread) => canPark(signalsFor(thread)),
      wakeAtFor: (thread) => drawn.get(thread.id)?.snoozedUntil ?? null,
      snoozedAtFor: (thread) => drawn.get(thread.id)?.snoozedAt ?? null,
      unsnooze: (threadId) => wake(threadId, { kind: "wake" }),
      // A snooze fires on pointerdown and folds the row into a closed shelf,
      // so the toast is what tells the user where it went. One id per thread:
      // a second snooze replaces the toast instead of stacking another, and a
      // failed write replaces it with the error.
      snooze: (threadId, snoozedUntil) => {
        const toastId = `snooze-${threadId}`;
        // Why the write parked nothing, or null once it parked the family.
        const failure = write(threadId, { kind: "snooze", snoozedUntil }).then(
          (answer) => (answer?.ok ? null : (answer?.reason ?? "Couldn’t snooze the thread.")),
          (error: unknown) =>
            error instanceof Error ? error.message : "Couldn’t snooze the thread.",
        );
        const undo = undos.add(
          threadId,
          familyOf(threadId),
          failure.then((reason) => reason === null),
        );
        // A refusal (a thread that stays open) writes nothing: the refreshed
        // read drops the prediction, and the reason takes the place of
        // "Snoozed until". Sonner merges an update into the toast it
        // replaces, so the Undo is cleared explicitly.
        const fail = (message: string) => {
          undo.close();
          toast.error(message, { id: toastId, action: undefined });
        };
        void failure.then((reason) => reason !== null && fail(reason));
        // Sonner calls neither close callback when the action is taken.
        toast(`Snoozed until ${formatWakeTime(snoozedUntil, new Date())}`, {
          id: toastId,
          onAutoClose: undo.close,
          onDismiss: undo.close,
          action: {
            label: "Undo",
            onClick: () => {
              const canWake = undo.undo();
              if (canWake) wake(threadId, { kind: "undo", canWake });
            },
          },
        });
      },
    };
  }, [drawn, familyOf, now, shelvesReady, undos, write]);
}
