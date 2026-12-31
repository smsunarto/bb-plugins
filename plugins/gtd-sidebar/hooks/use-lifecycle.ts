import { useEffect, useMemo, useRef, useState } from "react";
import {
  experimental_useRpcMutation as useRpcMutation,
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
  type ThreadShelf,
} from "../lib/lifecycle";
import { gtdSidebarRpcContract } from "../lib/rpc-contract";
import { SNOOZE_TOAST_MS, SnoozeUndos } from "../lib/snooze-undos";
import { focusRowWhenBack } from "../lib/row-focus";
import { threadCount } from "../lib/selection-actions";
import { rosterFamilies, rosterFamilyIds } from "../lib/thread-family";
import { useCommittedEvent } from "./use-committed-event";
import { useOrderedWrites } from "./use-ordered-writes";
import { useListRead, type ListRead } from "./use-list-gate";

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
  /** The snooze read; without its answer every thread reads as awake. */
  read: ListRead;
  canPark(thread: PluginSidebarThread): boolean;
  wakeAtFor(thread: PluginSidebarThread): number | null;
  /** When the current snooze began; null while the thread is not snoozed. */
  snoozedAtFor(thread: PluginSidebarThread): number | null;
  /** Parks the family on the click; a failed write puts it back. */
  snooze(threadId: string, snoozedUntil: number): void;
  /**
   * Snoozes several families under one toast and one Undo. Says nothing of
   * those it could not park: it answers with them and the first reason, save
   * for a thread snoozed again in the meantime.
   */
  snoozeSeveral(
    threadIds: readonly string[],
    snoozedUntil: number,
  ): Promise<{ failed: readonly string[]; error?: unknown }>;
  /** Wakes the family on the click; a failed write parks it again. */
  unsnooze(threadId: string): void;
  /** `unsnooze` without its message: rejects when the write fails or is refused. */
  tryUnsnooze(threadId: string): Promise<void>;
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
  const { data, live, read } = useListRead("listLifecycle", "snoozes");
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
  useEffect(() => () => undos.dispose(), [undos]);
  const base = live?.rows ?? writes.answer?.rows ?? data?.rows;
  // bb keeps an unchanged read's rows, so a refresh that changes nothing
  // leaves the map, and the sidebar's partition, alone.
  const drawn = useMemo(() => {
    const rows = new Map((base ?? []).map((row) => [row.threadId, row]));
    for (const { action, prediction } of writes.unsettled) {
      if (action.kind === "undo") continue;
      // One map for them all: several hundred snoozes can wait their turn.
      for (const threadId of prediction.threadIds) {
        if (prediction.snooze === null) rows.delete(threadId);
        else rows.set(threadId, { threadId, ...prediction.snooze });
      }
    }
    return rows;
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

  const write = useCommittedEvent(
    (threadIds: readonly string[], threadId: string, action: LifecycleAction) => {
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
    },
  );

  const tryWake = useCommittedEvent(
    (threadId: string, action: Exclude<LifecycleAction, { kind: "snooze" }>) =>
      write(rosterFamilyIds(threads, threadId), threadId, action),
  );
  const wake = useCommittedEvent((...[threadId, action]: Parameters<typeof tryWake>) => {
    tryWake(threadId, action).catch((error: unknown) => {
      toast.error(error instanceof Error ? error.message : "Couldn’t wake the thread.");
    });
  });

  /** Parks one thread's `family` under the toast `toastId`, which offers its Undo. */
  const park = (
    threadId: string,
    family: readonly string[],
    snoozedUntil: number,
    toastId: string,
  ) => {
    // Why the write parked nothing, or null once it parked the family.
    const failure = write(family, threadId, { kind: "snooze", snoozedUntil }).then(
      (answer) => (answer?.ok ? null : (answer?.reason ?? "Couldn’t snooze the thread.")),
      (error: unknown) => (error instanceof Error ? error.message : "Couldn’t snooze the thread."),
    );
    const undo = undos.add(
      threadId,
      family,
      failure.then((reason) => reason === null),
      () => toast.dismiss(toastId),
    );
    /** Takes the Undo; false when it is no longer on offer. */
    const takeBack = () => {
      const canWake = undo.undo();
      if (canWake !== null) wake(threadId, { kind: "undo", canWake });
      return canWake !== null;
    };
    return { failure, undo, takeBack };
  };

  // A snooze fires on pointerdown and folds the row into a closed shelf, so
  // the toast is what tells the user where it went. One id per thread: a
  // second snooze replaces the toast instead of stacking another, and a
  // failed write replaces it with the error.
  const snooze = useCommittedEvent((threadId: string, snoozedUntil: number) => {
    const toastId = `snooze-${threadId}`;
    const { failure, undo, takeBack } = park(
      threadId,
      rosterFamilyIds(threads, threadId),
      snoozedUntil,
      toastId,
    );
    // A refusal (a thread that stays open) writes nothing: the refreshed read
    // drops the prediction, and the reason takes the place of "Snoozed
    // until", unless a newer snooze of the thread has taken the toast over.
    // Sonner merges an update into the toast it replaces, so the Undo is
    // cleared explicitly.
    void (async () => {
      const reason = await failure;
      if (reason === null) return;
      const isNewest = undo.fail();
      if (isNewest) toast.error(reason, { id: toastId, action: undefined });
    })();
    toast(`Snoozed until ${formatWakeTime(snoozedUntil, new Date())}`, {
      id: toastId,
      duration: SNOOZE_TOAST_MS,
      action: {
        label: "Undo",
        onClick: () => {
          // Sonner drops the toast that held focus; land on the row instead.
          if (takeBack()) focusRowWhenBack(document, threadId);
        },
      },
    });
  });

  const snoozeSeveral = useCommittedEvent(
    async (threadIds: readonly string[], snoozedUntil: number) => {
      const toastId = `snooze-${threadIds.join("-")}`;
      const familyOf = rosterFamilies(threads);
      const parked = threadIds.map((threadId) =>
        park(threadId, familyOf(threadId), snoozedUntil, toastId),
      );
      let undone = false;
      const show = (count: number) =>
        toast(`Snoozed ${threadCount(count)}`, {
          id: toastId,
          // A second line: with the count, one line would cut the time off.
          description: `Until ${formatWakeTime(snoozedUntil, new Date())}`,
          duration: SNOOZE_TOAST_MS,
          action: {
            label: "Undo",
            onClick: () => {
              undone = true;
              // Each thread's own Undo decides, so one snoozed again since stays parked.
              const back = threadIds.filter((_, index) => parked[index]!.takeBack());
              if (back.length > 0) focusRowWhenBack(document, back[0]!);
            },
          },
        });
      show(threadIds.length);
      const reasons = await Promise.all(parked.map(({ failure }) => failure));
      const failures = threadIds.filter((_, index) => reasons[index] !== null);
      // A thread snoozed again since then answers for itself, and the toast may be its now.
      const failed = threadIds.filter(
        (_, index) => reasons[index] !== null && parked[index]!.undo.fail(),
      );
      if (failed.length === 0) return { failed };
      if (failures.length === threadIds.length) toast.dismiss(toastId);
      else if (!undone) show(threadIds.length - failures.length);
      return { failed, error: new Error(reasons[threadIds.indexOf(failed[0]!)]!) };
    },
  );

  return useMemo<LifecycleApi>(
    () => ({
      shelfFor: (thread) => resolveShelf(drawn.get(thread.id), signalsFor(thread), now),
      read,
      canPark: (thread) => canPark(signalsFor(thread)),
      wakeAtFor: (thread) => drawn.get(thread.id)?.snoozedUntil ?? null,
      snoozedAtFor: (thread) => drawn.get(thread.id)?.snoozedAt ?? null,
      unsnooze: (threadId) => wake(threadId, { kind: "wake" }),
      tryUnsnooze: async (threadId) => {
        const answer = await tryWake(threadId, { kind: "wake" });
        if (answer?.ok === false) throw new Error(answer.reason ?? "Couldn’t wake the thread.");
      },
      snooze,
      snoozeSeveral,
    }),
    [drawn, now, read, snooze, snoozeSeveral, tryWake, wake],
  );
}
