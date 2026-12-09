/**
 * Small hooks the review page shares: where it is (from the panel's
 * subPath), how to move, how wide its container is, and the current time.
 */
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import type { ChangeKey } from "../../core/ids.ts";
import { reviewPath, type ReviewLocation } from "../../core/review.ts";

export const PANEL_PATH = "source-control";

export type Go = (
  location: Partial<ReviewLocation> & { key: ChangeKey },
  options?: { replace?: boolean },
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

/** Wide enough for the right rail beside the diffs. */
export const WIDE = 1024;
/** Wide enough for both the left tree/outline and the right rail beside a readable diff column. */
export const THREE_PANE = 1280;
/** Narrower than this, diff lines wrap so long lines stay readable without horizontal scrolling. */
export const DIFF_WRAP = 560;
/** Narrower than this, the page is the phone list. */
export const PHONE = 640;

/** The current time, ticking so ages stay true. Pauses while `active` is false and catches up on resume. */
export function useNow(every = 60_000, active = true): number {
  const [now, setNow] = useState(() => Date.now());
  const mounting = useRef(true);
  useEffect(() => {
    const fresh = mounting.current;
    mounting.current = false;
    if (!active) return undefined;
    const tick = () => setNow(Date.now());
    const resume = fresh ? undefined : setTimeout(tick, 0);
    const timer = setInterval(tick, every);
    return () => {
      clearTimeout(resume);
      clearInterval(timer);
    };
  }, [every, active]);
  return now;
}
