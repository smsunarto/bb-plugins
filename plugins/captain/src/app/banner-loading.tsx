/**
 * Cached per-Captain banner layout, reserved-height loading placeholder, and
 * one-shot cold-visit height reveal animation.
 *
 * Keeps the composer from jumping while `captains`, `asks`, `crew`, `notes`,
 * and `activeTasks` load:
 * - On return visits or reloads, renders the last settled height verbatim
 *   (ask-card skeleton when items were open, or the idle/in-progress skeleton
 *   with its saved measured height when empty).
 * - On a first-ever cold visit (no saved layout), reserves the single-row
 *   loading bar (32px desktop / 44px touch) and smoothly transitions height
 *   (180ms ease-out, skipped under `prefers-reduced-motion: reduce`) once data
 *   arrives if the settled height differs.
 */
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { useCallback, useRef, useEffect, useLayoutEffect, useState, type RefObject } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import { readStoredJson, removeStoredKey, writeStoredJson } from "./collapsed-storage.ts";
import { InProgressLoadingRow, useInProgressStoredSnapshot } from "./in-progress-tasks.tsx";

export type CachedBannerLayout = {
  /** Last settled waiting queue count (asks, crew items, and notes). */
  askCount: number;
  /** Last measured banner height in CSS pixels (0 when unmeasured, e.g. jsdom). */
  height: number;
  /** Whether the settled ask card showed a header strip above its body. */
  hasHeader: boolean;
  /** Whether the idle in-progress task list was expanded when measured. */
  inProgressOpen?: boolean;
};

/** Placeholder height tagged with the thread it belonged to so thread switches never reuse stale values. */
export type PlaceholderHeightRecord = { threadId: string; height: number } | null;

const LAYOUT_SCOPE = "banner-layout";
const MIN_RESERVED_ASK_HEIGHT = 96;
const DEFAULT_HEADER_ASK_HEIGHT = 128;
const DEFAULT_DESKTOP_IDLE_HEIGHT = 32;
const DEFAULT_TOUCH_IDLE_HEIGHT = 44;
export const BANNER_REVEAL_DURATION_MS = 180;
export const BANNER_REVEAL_EASING = "cubic-bezier(0.22, 1, 0.36, 1)";

function parseBannerLayout(raw: unknown): CachedBannerLayout | null {
  if (raw === null || typeof raw !== "object") return null;
  const s = raw as Record<string, unknown>;
  if (typeof s.askCount !== "number" || !Number.isInteger(s.askCount) || s.askCount < 0)
    return null;
  return {
    askCount: s.askCount,
    height:
      typeof s.height === "number" && Number.isFinite(s.height) && s.height >= 0
        ? Math.round(s.height)
        : 0,
    hasHeader: typeof s.hasHeader === "boolean" ? s.hasHeader : true,
    ...(typeof s.inProgressOpen === "boolean" ? { inProgressOpen: s.inProgressOpen } : {}),
  };
}

const sameLayout = (a: CachedBannerLayout | null, b: CachedBannerLayout | null): boolean =>
  a === b ||
  (a !== null &&
    b !== null &&
    a.askCount === b.askCount &&
    a.height === b.height &&
    a.hasHeader === b.hasHeader &&
    a.inProgressOpen === b.inProgressOpen);

/**
 * Checks whether this exact thread has a saved layout entry in localStorage
 * without calling `Storage.prototype.getItem`, so non-Captain threads never
 * trigger storage reads even when other keys exist in localStorage.
 */
function readLayoutIfPresent(key: string, enabled: boolean): CachedBannerLayout | null {
  if (!enabled) return null;
  try {
    if (!Object.prototype.hasOwnProperty.call(window.localStorage, key)) return null;
  } catch {
    return null;
  }
  return readStoredJson(key, parseBannerLayout, null);
}

/** Reserved CSS pixel height for a cached ask card; restores valid measured heights verbatim. */
export const reservedAskHeight = (layout: CachedBannerLayout): number =>
  layout.height > 0
    ? Math.max(MIN_RESERVED_ASK_HEIGHT, layout.height)
    : layout.hasHeader
      ? DEFAULT_HEADER_ASK_HEIGHT
      : MIN_RESERVED_ASK_HEIGHT;

/** Reserved CSS pixel height for a cached idle/in-progress card, matching its measured height. */
export function reservedIdleHeight(
  layout: CachedBannerLayout | null,
  inProgressOpen: boolean,
): number | null {
  if (layout === null || layout.askCount !== 0 || layout.height <= 0) return null;
  if (layout.inProgressOpen !== undefined && layout.inProgressOpen !== inProgressOpen) return null;
  return layout.height;
}

const matchesMedia = (query: string): boolean =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia(query).matches;

function observeBlockHeight(node: HTMLElement, onHeight: (height: number) => void): () => void {
  const observer = new ResizeObserver((entries) => {
    const entry = entries.at(-1);
    const measured = Math.round(
      entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect?.height ?? 0,
    );
    if (measured > 0) onHeight(measured);
  });
  observer.observe(node);
  return () => observer.disconnect();
}

/**
 * Single owner of per-Captain cached banner geometry in localStorage.
 * Only reads localStorage when `enabled` is true and an entry exists for this
 * exact thread id, so ordinary non-Captain threads trigger zero `getItem` reads.
 */
export function useBannerLayoutCache(threadId: string, enabled: boolean) {
  const key = `${usePluginId()}:${LAYOUT_SCOPE}:${threadId}`;
  const [state, setState] = useState(() => ({
    key,
    enabled,
    value: readLayoutIfPresent(key, enabled),
  }));
  const layout =
    state.key === key && (state.enabled || !enabled)
      ? state.value
      : readLayoutIfPresent(key, enabled);
  const save = useCallback(
    (next: CachedBannerLayout) => {
      setState((prev) => {
        const current = prev.key === key ? prev.value : readLayoutIfPresent(key, true);
        if (sameLayout(current, next) && prev.key === key) return prev;
        writeStoredJson(key, next);
        return { key, enabled: true, value: next };
      });
    },
    [key],
  );
  const clear = useCallback(() => {
    removeStoredKey(key);
    setState((prev) =>
      prev.key === key && prev.value === null ? prev : { key, enabled: false, value: null },
    );
  }, [key]);
  return { layout, save, clear };
}

/**
 * Persists the settled banner's item count and ResizeObserver-measured height
 * without synchronous geometry reads. Waits for asks, crew, notes, and tasks
 * before treating an empty queue as settled.
 */
export function useRecordBannerLayout(p: {
  root: HTMLElement | null;
  hasItem: boolean;
  waitingCount: number;
  showHeader: boolean;
  inProgressOpen: boolean;
  asksError: string | undefined;
  crewError: string | undefined;
  notesError: string | undefined;
  crewReady: boolean;
  notesReady: boolean;
  tasksReady: boolean;
  layout: CachedBannerLayout | null;
  save: (next: CachedBannerLayout) => void;
  /** A passing row shows, such as Undo after a Dismiss: keep the layout recorded before it. */
  paused?: boolean;
}): void {
  const { root, hasItem, inProgressOpen, layout, save } = p;
  const settled =
    !p.paused &&
    p.asksError === undefined &&
    p.crewError === undefined &&
    p.notesError === undefined &&
    (hasItem || (p.crewReady && p.notesReady && p.tasksReady));
  const askCount = hasItem ? p.waitingCount : 0;
  const hasHeader = hasItem && p.showHeader;
  const build = useCallback(
    (height: number): CachedBannerLayout => ({
      askCount,
      height,
      hasHeader,
      ...(askCount === 0 ? { inProgressOpen } : {}),
    }),
    [askCount, hasHeader, inProgressOpen],
  );
  useEffect(() => {
    if (!settled) return;
    const sameMode =
      layout !== null &&
      layout.height > 0 &&
      layout.askCount > 0 === askCount > 0 &&
      layout.hasHeader === hasHeader &&
      (askCount > 0 ||
        layout.inProgressOpen === undefined ||
        layout.inProgressOpen === inProgressOpen);
    save(build(sameMode ? layout.height : 0));
  }, [askCount, build, hasHeader, inProgressOpen, layout, save, settled]);
  useEffect(() => {
    if (!settled || root === null || typeof ResizeObserver === "undefined") return;
    return observeBlockHeight(root, (height) => save(build(height)));
  }, [build, root, save, settled]);
}

/**
 * Smoothly reveals a cold-visit height change once when transitioning from a
 * loading placeholder to the settled banner for the same thread. Runs a single
 * 180ms ease-out height animation via WAAPI when the height changed by more than
 * 1px, and skips under `prefers-reduced-motion: reduce`, on warm visits where
 * heights match, or when the stored height belongs to a different thread.
 */
export function useBannerRevealAnimation(
  root: HTMLElement | null,
  threadId: string,
  ready: boolean,
  fromHeightRef: RefObject<PlaceholderHeightRecord>,
): void {
  useLayoutEffect(() => {
    const record = ready && root ? fromHeightRef.current : null;
    if (!record || !root) return;
    fromHeightRef.current = null;
    const from = record.height;
    if (
      record.threadId !== threadId ||
      from <= 0 ||
      matchesMedia("(prefers-reduced-motion: reduce)") ||
      typeof root.animate !== "function"
    ) {
      return;
    }
    const to = Math.round(root.getBoundingClientRect().height);
    if (to <= 0 || Math.abs(to - from) <= 1) return;
    const animation = root.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: BANNER_REVEAL_DURATION_MS,
      easing: BANNER_REVEAL_EASING,
    });
    return () => animation.cancel();
  }, [fromHeightRef, ready, root, threadId]);
}

type PreConfirmationProps = {
  threadId: string;
  id: string;
  layout: CachedBannerLayout;
  className: string;
  heightRef: RefObject<PlaceholderHeightRecord>;
};

/**
 * Pre-confirmation placeholder rendered in `CaptainGate` while `captains` is in
 * flight for a thread with a cached layout. Only reads `banner-in-progress`
 * storage when the cached layout is idle (`askCount === 0`), so non-Captain
 * threads and cached ask cards never touch `banner-in-progress` localStorage.
 */
export const PreConfirmationPlaceholder = (props: PreConfirmationProps) =>
  props.layout.askCount > 0 ? (
    <BannerLoadingPlaceholder {...props} inProgress={{ open: false, lastCount: 0 }} />
  ) : (
    <PreConfirmationIdlePlaceholder {...props} />
  );

const PreConfirmationIdlePlaceholder = (props: PreConfirmationProps) => (
  <BannerLoadingPlaceholder {...props} inProgress={useInProgressStoredSnapshot(props.threadId)} />
);

const PulseBar = ({ className, ariaHidden }: { className: string; ariaHidden?: boolean }) => (
  <span
    aria-hidden={ariaHidden}
    className={cn("animate-pulse bg-muted motion-reduce:animate-none", className)}
  />
);

/**
 * Reserved-height loading banner rendered while `asks`, `crew`, `notes`, or
 * `activeTasks` (or `captains` on a known Captain thread) are still in flight.
 * Always sets a non-zero inline `minHeight` matching either the cached ask card
 * height, the saved idle height, or the single-row idle bar (32px desktop / 44px touch).
 */
export function BannerLoadingPlaceholder(props: {
  id: string;
  threadId: string;
  layout: CachedBannerLayout | null;
  inProgress: { open: boolean; lastCount: number };
  className: string;
  heightRef?: RefObject<PlaceholderHeightRecord>;
}) {
  const { id, threadId, layout, inProgress, className, heightRef } = props;
  const [node, setNode] = useState<HTMLElement | null>(null);
  // Tracks the loading placeholder's rendered height for the owning thread.
  useEffect(() => {
    if (node === null || heightRef === undefined || typeof ResizeObserver === "undefined") return;
    return observeBlockHeight(node, (height) => {
      heightRef.current = { threadId, height };
    });
  }, [heightRef, node, threadId]);
  useLayoutEffect(() => {
    if (node === null || heightRef === undefined) return;
    return () => {
      const current = heightRef.current;
      if (current === null || current.threadId !== threadId || current.height <= 0) {
        const measured = Math.round(node.getBoundingClientRect().height);
        if (measured > 0) heightRef.current = { threadId, height: measured };
      }
    };
  }, [heightRef, node, threadId]);

  const isAsk = layout !== null && layout.askCount > 0;
  const height = isAsk
    ? reservedAskHeight(layout)
    : (reservedIdleHeight(layout, inProgress.open) ??
      (matchesMedia("(pointer: coarse)")
        ? DEFAULT_TOUCH_IDLE_HEIGHT
        : DEFAULT_DESKTOP_IDLE_HEIGHT));
  return (
    <div
      ref={setNode}
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-banner-loading"
      data-reserved-asks={String(isAsk ? layout.askCount : 0)}
      aria-busy="true"
      aria-describedby={id}
      className={isAsk ? className : cn(className, "min-h-8 pointer-coarse:min-h-11")}
      style={{ minHeight: `${height}px` }}
    >
      {isAsk ? (
        <>
          <span id={id} className="sr-only">
            Loading asks
          </span>
          {layout.hasHeader ? (
            <div className="flex min-h-8 w-full min-w-0 items-center gap-1.5 px-3 py-1.5 text-xs max-sm:px-2.5">
              <Icon
                name={DEFAULT_ICON_GLYPH}
                aria-hidden
                className="size-3.5 shrink-0 text-foreground"
              />
              <PulseBar ariaHidden className="h-3 w-20 rounded" />
            </div>
          ) : null}
          <div
            aria-hidden
            className={cn(
              layout.hasHeader && surface.divider,
              "flex min-w-0 flex-1 flex-col justify-between gap-2 bg-popover px-3 py-2.5 max-sm:gap-1 max-sm:px-2.5 max-sm:py-1.5",
            )}
          >
            <div className="grid min-w-0 grid-cols-[14px_minmax(0,1fr)] items-center gap-x-1.5 gap-y-2 max-sm:gap-y-1">
              <PulseBar className="size-3.5 shrink-0 rounded-full" />
              <PulseBar className="h-3.5 w-2/5 rounded" />
              {height >= 110 ? (
                <PulseBar className="col-start-2 h-3 w-3/5 rounded max-sm:col-span-2 max-sm:col-start-1" />
              ) : null}
            </div>
            <div className="flex items-center gap-1.5 pl-5 max-sm:pl-0">
              <PulseBar className="h-7 w-16 rounded-md" />
              <PulseBar className="h-7 w-20 rounded-md" />
            </div>
          </div>
        </>
      ) : (
        <InProgressLoadingRow
          id={id}
          open={inProgress.open}
          lastCount={inProgress.lastCount}
          showOverview={false}
        />
      )}
    </div>
  );
}

/** Animate only between cards. WAAPI has no fill, so the frame stays intrinsic
 * after completion, cancellation, or a subsequent disclosure resize. */
export function useTriageFrame(root: HTMLElement | null, key: string | undefined) {
  const height = useRef(0);
  const previous = useRef(key);
  useLayoutEffect(() => {
    if (!root || typeof ResizeObserver === "undefined") return;
    return observeBlockHeight(root, (h) => {
      height.current = h;
    });
  }, [root]);
  useLayoutEffect(() => {
    const changed = previous.current && key && previous.current !== key;
    previous.current = key;
    const from = height.current;
    if (
      !changed ||
      !root ||
      !from ||
      !root.animate ||
      matchesMedia("(prefers-reduced-motion: reduce)")
    )
      return;
    const to = root.getBoundingClientRect().height;
    if (!to || Math.abs(to - from) <= 1) return;
    const animation = root.animate([{ height: from + "px" }, { height: to + "px" }], {
      duration: BANNER_REVEAL_DURATION_MS,
      easing: BANNER_REVEAL_EASING,
    });
    return () => animation.cancel();
  }, [root, key]);
}
