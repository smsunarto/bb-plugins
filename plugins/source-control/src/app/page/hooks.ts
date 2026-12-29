/**
 * Small hooks the review page shares: where it is (from the panel's
 * subPath), how to move, how wide its container is, and the current time.
 */
import {
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { describeProblem, type Problem } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import { reviewPath, type ReviewLocation } from "../../core/review.ts";
import { sourceControlContract } from "../../contract/rpc.ts";
import { runEach } from "../bulk.ts";

export const PANEL_PATH = "source-control";

export type Go = (
  location: Partial<ReviewLocation> & { key: ChangeKey },
  options?: { replace?: boolean; inPlace?: boolean },
) => void;

/**
 * How the review moves when it is not the page: the side panel's Review tab
 * keeps its place itself, and has no Changes list to go back to.
 */
export type ReviewHost = {
  go: Go;
  /** The thread whose side panel shows the review; none on the review page. */
  threadId?: string;
};
export const ReviewHostContext = createContext<ReviewHost | null>(null);

/**
 * Bumped by each request to show a place, so the views reveal it again even
 * when it has not changed. The page's route has no such requests: 0.
 */
export const RevealRequestContext = createContext(0);

/** Whether the review is the page, with its route and Changes list. */
export function useIsPage(): boolean {
  return useContext(ReviewHostContext) === null;
}

/** Moves within the review; one stable function for every row and tab. */
export function useGo(): Go {
  const host = useContext(ReviewHostContext);
  const page = usePageGo();
  return host?.go ?? page;
}

function usePageGo(): Go {
  const navigate = useBbNavigate();
  const latest = useRef(navigate);
  useLayoutEffect(() => {
    latest.current = navigate;
  });
  return useMemo<Go>(
    () => (location, options) =>
      latest.current.toPluginPanel(PANEL_PATH, {
        subPath: reviewPath(location),
        replace: options?.replace,
      }),
    [],
  );
}

/**
 * Whether `done` has been true since `key` became the key: a read that failed once has settled, and
 * its Retry keeps it so. With no key there is nothing to wait for.
 */
export function useSettled(key: string | null, done: boolean): boolean {
  const known = done || key === null;
  const [last, setLast] = useState({ key, done: known });
  const settled = known || (last.key === key && last.done);
  if (last.key !== key || last.done !== settled) setLast({ key, done: settled });
  return settled;
}

/**
 * A person's Retry of `keys`: the checkout and pull request of each that `failed` are read now, then
 * `read`, which brings what shows them. It is retrying until that has answered, for the Changes it
 * was started for: another selection's Retry, running or ended, says nothing about these.
 */
export function useReadAgain(
  keys: readonly ChangeKey[],
  read: () => Promise<unknown>,
  failed = keys,
) {
  const { mutate } = useRpcMutation({ contract: sourceControlContract, method: "refreshChange" });
  const [runs, setRuns] = useState<readonly (readonly ChangeKey[])[]>([]);
  const retry = useCallback(() => {
    const run = [...keys];
    setRuns((now) => [...now, run]);
    void runEach(
      failed.map((key) => ({ key })),
      (target) => mutate(target).then(() => null),
    )
      .then(read)
      .finally(() => setRuns((now) => now.filter((each) => each !== run)));
  }, [keys, failed, mutate, read]);
  return { retry, retrying: runs.some((run) => run.some((key) => keys.includes(key))) };
}

// workaround:source-control/keyed-query-error begin
type KeyedRead = { error: { message: string } | null; isFetching: boolean };

/**
 * Why the first read of `key` failed. bb keeps one error for all of a keyed method's keys, also
 * while it reads again, so it is this key's only once its own read, which starts as it mounts, has ended.
 * Its callers read it as the key's own error (workaround:source-control/keyed-query-error).
 */
export function useKeyedFailure(query: KeyedRead, key: string | null): string | null {
  const [asked, setAsked] = useState<string | null>(null);
  // After the query's own effect, which starts the read.
  useEffect(() => {
    let live = true;
    queueMicrotask(() => live && setAsked(key));
    return () => {
      live = false;
    };
  }, [key]);
  return key !== null && asked === key && !query.isFetching ? (query.error?.message ?? null) : null;
}

/** `useKeyedFailure` while `listening`; while not, no new failure, and still the one `key` last had. */
export function useShownFailure(
  query: KeyedRead,
  key: string | null,
  listening: boolean,
): string | null {
  const now = useKeyedFailure(query, listening ? key : null);
  const [last, setLast] = useState({ key, failure: now });
  const kept = last.key === key && (!listening || (query.error && !query.isFetching));
  const failure = now ?? (kept ? last.failure : null);
  if (last.key !== key || last.failure !== failure) setLast({ key, failure });
  return failure;
}

/** Why the last refresh of `key`, which has an answer, failed: only one that ran since `key` was shown. Kept while it runs again. */
export function useRefreshFailure(query: KeyedRead, key: string): string | null {
  const ran = useSettled(key, query.isFetching);
  return useShownFailure(query, ran ? key : null, !query.isFetching);
}
// workaround:source-control/keyed-query-error end

/** A read the server can refuse: its answer, or why there is none. Neither while it is read, a Retry included. */
export function answerOf<Answer extends { ok: true }>(query: {
  data: Answer | { ok: false; problem: Problem } | undefined;
  error: { message: string } | null;
  isFetching: boolean;
  refetch: () => Promise<void>;
}) {
  const { data, error, isFetching, refetch } = query;
  const failure = data && !data.ok ? describeProblem(data.problem) : (error?.message ?? null);
  return {
    answer: data?.ok ? data : null,
    failure: isFetching || data?.ok ? null : failure,
    retry: () => void refetch(),
  };
}

const windowWidth = () => (typeof window === "undefined" ? 1280 : window.innerWidth);

/**
 * The element's width from ResizeObserver entries only, so mounting never
 * forces layout. Until the first entry it guesses the window's width; with
 * `measured`, it is null until then, for a container the window says nothing
 * about, such as a side panel tab.
 */
export function useWidth(ref: RefObject<HTMLElement | null>): number;
export function useWidth(ref: RefObject<HTMLElement | null>, measured: true): number | null;
export function useWidth(ref: RefObject<HTMLElement | null>, measured = false): number | null {
  // Without ResizeObserver there is no measure to wait for: take the window's width.
  const [width, setWidth] = useState<number | null>(() =>
    measured && typeof ResizeObserver !== "undefined" ? null : windowWidth(),
  );
  const watch = useRef<((element: HTMLElement | null) => void) | null>(null);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    let watched: HTMLElement | null = null;
    const resize = new ResizeObserver((entries) => {
      const entry = entries.at(-1);
      if (!entry || entry.target !== watched) return;
      const next = Math.round(entry.contentRect.width);
      // Ignore hidden (`display: none`) 0px entries so tab switches never thrash Desktop ↔ Phone layout.
      if (next > 0) setWidth(next);
    });
    watch.current = (element) => {
      if (watched === element) return;
      if (watched) resize.unobserve(watched);
      watched = element;
      if (element) resize.observe(element);
    };
    return () => {
      watched = null;
      watch.current = null;
      resize.disconnect();
    };
  }, []);
  // The element may be replaced while the hook's component stays: check after every render.
  useEffect(() => {
    watch.current?.(ref.current);
  });
  return width;
}

/** Wide enough for the send controls and the progress beside the tabs in full. */
export const WIDE = 1024;
/** Wide enough for the file tree or commit list beside a readable diff column. */
export const TWO_PANE = 976;
/** Narrower than this, diff lines wrap so long lines stay readable without horizontal scrolling. */
export const DIFF_WRAP = 560;
/** Narrower than this, the page takes its phone layout. */
export const PHONE = 640;

type TickerBucket = {
  now: number;
  listeners: Set<() => void>;
  timer: ReturnType<typeof setInterval> | null;
};

const tickers = new Map<number, TickerBucket>();
let visibilityWired = false;

function isPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function startBucketTimer(every: number, bucket: TickerBucket): void {
  if (bucket.timer !== null || isPageHidden() || bucket.listeners.size === 0) return;
  bucket.timer = setInterval(() => {
    bucket.now = Date.now();
    for (const listener of bucket.listeners) listener();
  }, every);
}

function stopBucketTimer(bucket: TickerBucket): void {
  if (bucket.timer === null) return;
  clearInterval(bucket.timer);
  bucket.timer = null;
}

function onVisibilityChange(): void {
  if (isPageHidden()) {
    for (const bucket of tickers.values()) stopBucketTimer(bucket);
    return;
  }
  const current = Date.now();
  for (const [every, bucket] of tickers) {
    bucket.now = current;
    for (const listener of bucket.listeners) listener();
    startBucketTimer(every, bucket);
  }
}

function syncVisibilityListener(): void {
  if (typeof document === "undefined") return;
  const needed = tickers.size > 0;
  if (needed && !visibilityWired) {
    document.addEventListener("visibilitychange", onVisibilityChange);
    visibilityWired = true;
  } else if (!needed && visibilityWired) {
    document.removeEventListener("visibilitychange", onVisibilityChange);
    visibilityWired = false;
  }
}

function subscribeTicker(every: number, listener: () => void): () => void {
  let bucket = tickers.get(every);
  if (!bucket) {
    bucket = { now: Date.now(), listeners: new Set(), timer: null };
    tickers.set(every, bucket);
  } else if (!isPageHidden()) {
    bucket.now = Date.now();
  }
  bucket.listeners.add(listener);
  startBucketTimer(every, bucket);
  syncVisibilityListener();
  return () => {
    const current = tickers.get(every);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      stopBucketTimer(current);
      tickers.delete(every);
      syncVisibilityListener();
    }
  };
}

const noopSubscribe = () => () => {};

/**
 * The current time, ticking via one shared interval per cadence bucket so
 * ages stay true without multiplying timers. Pauses while `active` is false
 * or the document is hidden, and catches up immediately on resume.
 */
export function useNow(every = 60_000, active = true): number {
  const [initialNow] = useState(() => Date.now());
  const lastRef = useRef(initialNow);
  const subscribe = useCallback(
    (listener: () => void) => (active ? subscribeTicker(every, listener) : noopSubscribe()),
    [every, active],
  );
  const getSnapshot = useCallback(() => {
    if (!active) return lastRef.current;
    const bucket = tickers.get(every);
    if (!bucket) return lastRef.current;
    lastRef.current = bucket.now;
    return bucket.now;
  }, [every, active]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
