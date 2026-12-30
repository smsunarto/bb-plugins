import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useRealtimeConnectionState,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import * as z from "zod";
import { READ_DEADLINE_MS } from "../lib/read-until-answered";
import { holdThread } from "../lib/inbox";
import { isThreadWorking } from "../lib/lifecycle";
import { saveAnswer, useSavedAnswer } from "../lib/saved-answer";
import {
  CLAIM_MS,
  createTurnMemory,
  readWork,
  waitingWork,
  type WaitingWork,
} from "../lib/waiting-work";
import { useTimedRead, type ListRead } from "./use-list-gate";

const SAVED = "workers";
const savedWork = z.array(
  z.tuple([z.string(), z.object({ workers: z.number(), held: z.string().optional() })]),
);
const WORK_CHANGES = new Set([
  "thread-created",
  "parent-changed",
  "status-changed",
  "archived-changed",
  "thread-deleted",
  "queue-changed",
]);

/** How long a burst of changes waits for quiet before one lookup. */
const BURST_DEBOUNCE_MS = 250;
/** The longest a steady stream of changes holds its lookup back. */
const BURST_MAX_WAIT_MS = 1000;

export interface HiddenWorkerActivityState {
  threads: readonly PluginSidebarThread[];
  /** The lookup; until its first answer a thread that waits for a worker or a slot reads as idle. */
  read: ListRead;
  /** Triggers an immediate refresh without re-rendering the list. */
  refresh: () => unknown;
}

/**
 * Adds what bb's roster leaves out of a thread's own state: its hidden Review,
 * Arena and Advisor workers, and a turn bb's concurrency limit holds, its own
 * or a worker's. One lookup reads both, so advice that passes from a worker to
 * a held message is never seen half way.
 */
export function useHiddenWorkerActivity(
  threads: readonly PluginSidebarThread[],
): HiddenWorkerActivityState {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const refreshNowRef = useRef<(() => unknown) | null>(null);
  const startedRef = useRef<((threadIds: readonly string[]) => void) | null>(null);
  const atWork = useRef<ReadonlySet<string>>(new Set());
  const previousConnection = useRef(connection);
  const saved = useSavedAnswer(SAVED, savedWork);
  const [work, setWork] = useState<ReadonlyMap<string, WaitingWork>>(() => new Map(saved));
  const [state, setState] = useState<ListRead["state"]>("loading");

  // oxlint-disable-next-line react-doctor/effect-needs-cleanup -- Cleanup aborts the lookup, clears the nested retry timer, and unsubscribes; covered by the unmount test.
  useEffect(() => {
    // One lookup at a time. A change during it marks the lookup dirty, and a
    // follow-up starts when it lands, so every finished lookup is the newest
    // and always applies.
    let lookup: { startedAt: number; done: Promise<void> } | undefined;
    let stop = new AbortController();
    let dirty = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // When the current burst of changes began; a steady stream still reads
    // within `BURST_MAX_WAIT_MS` of its first change.
    let burstStartedAt: number | undefined;
    let retryDelay = 1000;
    const memory = createTurnMemory();
    const read = async (signal: AbortSignal) => {
      try {
        const found = await readWork(sdk, signal);
        if (signal.aborted) return;
        const { turns, unsure } = memory.read(found, Date.now());
        const next = waitingWork(found.workers, turns);
        retryDelay = 1000;
        setState("ready");
        saveAnswer(SAVED, [...next]);
        setWork((current) =>
          JSON.stringify([...current]) === JSON.stringify([...next]) ? current : next,
        );
        if (unsure) timer = setTimeout(refresh, CLAIM_MS);
      } catch {
        // Preserve known work through a failed read; a retry or reconnect reconciles it.
        setState((current) => (current === "ready" ? current : "failed"));
        if (dirty) return;
        timer = setTimeout(refresh, retryDelay);
        retryDelay = Math.min(retryDelay * 2, 30000);
      } finally {
        if (!signal.aborted) {
          lookup = undefined;
          if (dirty) schedule();
        }
      }
    };
    const refresh = () => {
      clearTimeout(timer);
      burstStartedAt = undefined;
      dirty = false;
      stop.abort();
      stop = new AbortController();
      lookup = { startedAt: Date.now(), done: read(stop.signal) };
      return lookup.done;
    };
    const schedule = () => {
      if (lookup) {
        dirty = true;
        return;
      }
      const now = Date.now();
      burstStartedAt ??= now;
      clearTimeout(timer);
      timer = setTimeout(
        refresh,
        Math.max(0, Math.min(BURST_DEBOUNCE_MS, burstStartedAt + BURST_MAX_WAIT_MS - now)),
      );
    };
    const refreshNow = () => {
      // One out past the deadline may never answer.
      if (!lookup || Date.now() - lookup.startedAt >= READ_DEADLINE_MS) return refresh();
      dirty = true;
      return lookup.done;
    };
    refreshNowRef.current = refreshNow;
    startedRef.current = (threadIds) => {
      const begun = threadIds.filter((threadId) => memory.started(threadId));
      if (begun.length === 0) return;
      // What was held is on its way. A turn that breaks off right away must not
      // read as held again, so an answer from before it doesn't count either.
      setWork((current) => {
        const next = new Map(current);
        for (const threadId of begun) {
          const { workers = 0 } = next.get(threadId) ?? {};
          if (workers > 0) next.set(threadId, { workers });
          else next.delete(threadId);
        }
        return next;
      });
      void refresh();
    };
    const unsubscribe = sdk.subscribe({
      event: "thread:changed",
      callback: (event) => {
        if (event.changes.some((change) => WORK_CHANGES.has(change))) schedule();
      },
    });
    void refresh();
    return () => {
      stop.abort();
      clearTimeout(timer);
      unsubscribe();
      refreshNowRef.current = null;
      startedRef.current = null;
    };
  }, [sdk]);

  useEffect(() => {
    const before = atWork.current;
    atWork.current = new Set(threads.filter(isThreadWorking).map(({ id }) => id));
    startedRef.current?.([...atWork.current].filter((id) => !before.has(id)));
  }, [threads]);

  useEffect(() => {
    const previous = previousConnection.current;
    previousConnection.current = connection;
    if (previous !== "connected" && connection === "connected") refreshNowRef.current?.();
  }, [connection]);

  const refresh = useCallback(() => refreshNowRef.current?.(), []);
  const read = useTimedRead({
    name: "waiting threads",
    state,
    saved: saved !== undefined,
    retry: refresh,
  });

  const enrichedThreads = useMemo(() => {
    if (work.size === 0) return threads;
    return threads.map((thread) => {
      const its = work.get(thread.id);
      if (its === undefined) return thread;
      const { activity } = thread;
      const busy =
        its.workers === 0
          ? thread
          : {
              ...thread,
              activity: { ...activity, backgroundAgents: activity.backgroundAgents + its.workers },
            };
      return its.held === undefined ? busy : holdThread(busy, its.held);
    });
  }, [threads, work]);

  return useMemo(
    () => ({ threads: enrichedThreads, read, refresh }),
    [enrichedThreads, read, refresh],
  );
}
