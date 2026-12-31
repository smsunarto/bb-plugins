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
  readWorkers,
  waitingWork,
  type WaitingWork,
} from "../lib/waiting-work";
import { useTimedRead, type ListRead } from "./use-list-gate";

const SAVED = "workers";
const savedWork = z.array(
  z.tuple([z.string(), z.object({ workers: z.number(), held: z.string().optional() })]),
);
const WORKER_CHANGES = new Set([
  "thread-created",
  "parent-changed",
  "status-changed",
  "archived-changed",
  "thread-deleted",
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
 * or a worker's. One lookup reads both, the workers first: bb ends a worker's
 * turn before it queues the news. While the limit is full bb's queue changes
 * each time a thread stops, so the workers are read only when one of them may
 * have changed.
 */
export function useHiddenWorkerActivity(
  threads: readonly PluginSidebarThread[],
): HiddenWorkerActivityState {
  const sdk = useSdk();
  const connection = useRealtimeConnectionState();
  const refreshNowRef = useRef<(() => unknown) | null>(null);
  const startedRef = useRef<((threads: readonly PluginSidebarThread[]) => void) | null>(null);
  /** The threads bb lists, and whether each is at work. */
  const roster = useRef<ReadonlyMap<string, boolean>>(new Map());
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
    // How often the workers may have changed, and the count the last answer was good for.
    let workerChanges = 1;
    let workersReadAt = 0;
    // The threads whose queue changed since the last answer.
    const queueChanges = new Set<string>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // When the current burst of changes began; a steady stream still reads
    // within `BURST_MAX_WAIT_MS` of its first change.
    let burstStartedAt: number | undefined;
    let retryDelay = 1000;
    const memory = createTurnMemory();
    let workers: Awaited<ReturnType<typeof readWorkers>> = [];
    let shown = saved && JSON.stringify(saved);
    const show = () => {
      const next = waitingWork(workers, memory.turns());
      const text = JSON.stringify([...next]);
      if (text === shown) return;
      shown = text;
      saveAnswer(SAVED, [...next]);
      setWork(next);
    };
    const read = async (signal: AbortSignal) => {
      const changes = workerChanges;
      try {
        const found = changes === workersReadAt ? undefined : await readWorkers(sdk, signal);
        const queue = await sdk.threads.queue.list({ signal });
        signal.throwIfAborted();
        if (found) {
          workers = found;
          workersReadAt = changes;
          memory.sawWorkers(found, Date.now());
        }
        const isUnsure = memory.sawQueue(queue, Date.now());
        if (!dirty) queueChanges.clear();
        retryDelay = 1000;
        setState("ready");
        show();
        if (isUnsure) timer = setTimeout(refresh, CLAIM_MS);
      } catch {
        if (signal.aborted) return;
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
    const workersChanged = () => {
      workerChanges += 1;
      schedule();
    };
    const refreshNow = () => {
      workerChanges += 1;
      // One out past the deadline may never answer.
      if (!lookup || Date.now() - lookup.startedAt >= READ_DEADLINE_MS) return refresh();
      dirty = true;
      return lookup.done;
    };
    refreshNowRef.current = refreshNow;
    startedRef.current = (threads) => {
      // bb's row says when another message still waits behind the turn, though not when news does.
      const begun = threads.filter(({ id, queuedWork }) =>
        memory.started(id, queueChanges.has(id) && queuedWork !== "waiting"),
      );
      if (begun.length === 0) return;
      // A turn that breaks off right away must not read as waiting for the message
      // it took, so an answer from before the turn doesn't count either.
      show();
      stop.abort();
      lookup = undefined;
      schedule();
    };
    const unsubscribes = [
      sdk.subscribe({
        event: "thread:changed",
        callback: ({ id, changes }) => {
          // A thread the roster lists is no hidden worker.
          const hasQueueChanged = changes.includes("queue-changed");
          if (id !== undefined && hasQueueChanged) queueChanges.add(id);
          const isWorker = id === undefined || !roster.current.has(id);
          if (isWorker && changes.some((change) => WORKER_CHANGES.has(change))) workersChanged();
          else if (hasQueueChanged) schedule();
        },
      }),
      sdk.subscribe({
        event: "system:changed",
        // The limit and the plugins that start workers are plugins themselves.
        callback: ({ changes }) => {
          if (changes.includes("plugins-changed")) workersChanged();
        },
      }),
    ];
    void refresh();
    return () => {
      stop.abort();
      clearTimeout(timer);
      for (const unsubscribe of unsubscribes) unsubscribe();
      refreshNowRef.current = null;
      startedRef.current = null;
    };
  }, [sdk, saved]);

  useEffect(() => {
    const before = roster.current;
    const now = new Map(threads.map((thread) => [thread.id, isThreadWorking(thread)]));
    roster.current = now;
    startedRef.current?.(threads.filter(({ id }) => now.get(id) && !before.get(id)));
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
