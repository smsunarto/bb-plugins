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
import { useCallback, useEffect, useLayoutEffect, useState, type RefObject } from "react";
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
  const stored = raw as {
    askCount?: unknown;
    height?: unknown;
    hasHeader?: unknown;
    inProgressOpen?: unknown;
  };
  const askCount =
    typeof stored.askCount === "number" && Number.isInteger(stored.askCount) && stored.askCount >= 0
      ? stored.askCount
      : null;
  if (askCount === null) return null;
  const height =
    typeof stored.height === "number" && Number.isFinite(stored.height) && stored.height >= 0
      ? Math.round(stored.height)
      : 0;
  const hasHeader = typeof stored.hasHeader === "boolean" ? stored.hasHeader : true;
  const inProgressOpen =
    typeof stored.inProgressOpen === "boolean" ? stored.inProgressOpen : undefined;
  return inProgressOpen === undefined
    ? { askCount, height, hasHeader }
    : { askCount, height, hasHeader, inProgressOpen };
}

function sameLayout(a: CachedBannerLayout | null, b: CachedBannerLayout | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return (
    a.askCount === b.askCount &&
    a.height === b.height &&
    a.hasHeader === b.hasHeader &&
    a.inProgressOpen === b.inProgressOpen
  );
}

/**
 * Checks whether this exact thread has a saved layout entry in localStorage
 * without calling `Storage.prototype.getItem`, so non-Captain threads never
 * trigger storage reads even when other keys exist in localStorage.
 */
function hasStoredKey(key: string): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(window.localStorage, key);
  } catch {
    return false;
  }
}

function readLayoutIfPresent(key: string, enabled: boolean): CachedBannerLayout | null {
  if (!enabled || !hasStoredKey(key)) return null;
  return readStoredJson(key, parseBannerLayout, null);
}

/** Reserved CSS pixel height for a cached ask card; restores valid measured heights verbatim. */
export function reservedAskHeight(layout: CachedBannerLayout): number {
  const fallback = layout.hasHeader ? DEFAULT_HEADER_ASK_HEIGHT : MIN_RESERVED_ASK_HEIGHT;
  return layout.height > 0 ? Math.max(MIN_RESERVED_ASK_HEIGHT, layout.height) : fallback;
}

/** Reserved CSS pixel height for a cached idle/in-progress card, matching its measured height. */
export function reservedIdleHeight(
  layout: CachedBannerLayout | null,
  inProgressOpen: boolean,
): number | null {
  if (layout === null || layout.askCount !== 0 || layout.height <= 0) return null;
  if (layout.inProgressOpen !== undefined && layout.inProgressOpen !== inProgressOpen) return null;
  return layout.height;
}

function defaultIdleHeight(): number {
  const coarse =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  return coarse ? DEFAULT_TOUCH_IDLE_HEIGHT : DEFAULT_DESKTOP_IDLE_HEIGHT;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Single owner of per-Captain cached banner geometry in localStorage.
 * Only reads localStorage when `enabled` is true and an entry exists for this
 * exact thread id, so ordinary non-Captain threads trigger zero `getItem` reads.
 */
export function useBannerLayoutCache(
  threadId: string,
  enabled: boolean,
): {
  layout: CachedBannerLayout | null;
  save: (next: CachedBannerLayout) => void;
  clear: () => void;
} {
  const pluginId = usePluginId();
  const key = `${pluginId}:${LAYOUT_SCOPE}:${threadId}`;
  const [state, setState] = useState<{
    key: string;
    enabled: boolean;
    value: CachedBannerLayout | null;
  }>(() => ({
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
      setState((previous) => {
        const current = previous.key === key ? previous.value : readLayoutIfPresent(key, true);
        if (sameLayout(current, next) && previous.key === key) return previous;
        writeStoredJson(key, next);
        return { key, enabled: true, value: next };
      });
    },
    [key],
  );

  const clear = useCallback(() => {
    removeStoredKey(key);
    setState((previous) =>
      previous.key === key && previous.value === null
        ? previous
        : { key, enabled: false, value: null },
    );
  }, [key]);

  return { layout, save, clear };
}

/**
 * Persists the settled banner's item count and ResizeObserver-measured height
 * without synchronous geometry reads. Waits for asks, crew, notes, and tasks
 * before treating an empty queue as settled.
 */
export function useRecordBannerLayout({
  root,
  hasItem,
  waitingCount,
  showHeader,
  inProgressOpen,
  asksError,
  crewError,
  notesError,
  crewReady,
  notesReady,
  tasksReady,
  layout,
  save,
  paused = false,
}: {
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
  const noErrors = asksError === undefined && crewError === undefined && notesError === undefined;
  const settled = !paused && noErrors && (hasItem || (crewReady && notesReady && tasksReady));
  const askCount = hasItem ? waitingCount : 0;
  const hasHeader = hasItem ? showHeader : false;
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
    save({
      askCount,
      height: sameMode ? layout.height : 0,
      hasHeader,
      ...(askCount === 0 ? { inProgressOpen } : {}),
    });
  }, [askCount, hasHeader, inProgressOpen, layout, save, settled]);

  useEffect(() => {
    if (!settled || root === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const measured = Math.round(
        entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height ?? 0,
      );
      if (measured > 0) {
        save({
          askCount,
          height: measured,
          hasHeader,
          ...(askCount === 0 ? { inProgressOpen } : {}),
        });
      }
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [askCount, hasHeader, inProgressOpen, root, save, settled]);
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
    if (!ready || root === null) return;
    const record = fromHeightRef.current;
    if (record === null) return;
    fromHeightRef.current = null;
    if (record.threadId !== threadId) return;
    const from = record.height;
    if (from <= 0 || prefersReducedMotion() || typeof root.animate !== "function") return;
    const to = Math.round(root.getBoundingClientRect().height);
    if (to <= 0 || Math.abs(to - from) <= 1) return;
    const animation = root.animate([{ height: `${from}px` }, { height: `${to}px` }], {
      duration: BANNER_REVEAL_DURATION_MS,
      easing: BANNER_REVEAL_EASING,
    });
    return () => animation.cancel();
  }, [fromHeightRef, ready, root, threadId]);
}

/** Tracks the loading placeholder's rendered height for the owning thread. */
function useTrackPlaceholderHeight(
  node: HTMLElement | null,
  threadId: string,
  heightRef?: RefObject<PlaceholderHeightRecord>,
): void {
  useEffect(() => {
    if (node === null || heightRef === undefined || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const measured = Math.round(
        entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height ?? 0,
      );
      if (measured > 0) heightRef.current = { threadId, height: measured };
    });
    observer.observe(node);
    return () => observer.disconnect();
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
}

/**
 * Pre-confirmation placeholder rendered in `CaptainGate` while `captains` is in
 * flight for a thread with a cached layout. Only reads `banner-in-progress`
 * storage when the cached layout is idle (`askCount === 0`), so non-Captain
 * threads and cached ask cards never touch `banner-in-progress` localStorage.
 */
export function PreConfirmationPlaceholder({
  threadId,
  id,
  layout,
  className,
  heightRef,
}: {
  threadId: string;
  id: string;
  layout: CachedBannerLayout;
  className: string;
  heightRef: RefObject<PlaceholderHeightRecord>;
}) {
  if (layout.askCount > 0) {
    return (
      <BannerLoadingPlaceholder
        id={id}
        threadId={threadId}
        layout={layout}
        inProgress={{ open: false, lastCount: 0 }}
        className={className}
        heightRef={heightRef}
      />
    );
  }
  return (
    <PreConfirmationIdlePlaceholder
      threadId={threadId}
      id={id}
      layout={layout}
      className={className}
      heightRef={heightRef}
    />
  );
}

function PreConfirmationIdlePlaceholder({
  threadId,
  id,
  layout,
  className,
  heightRef,
}: {
  threadId: string;
  id: string;
  layout: CachedBannerLayout;
  className: string;
  heightRef: RefObject<PlaceholderHeightRecord>;
}) {
  const inProgress = useInProgressStoredSnapshot(threadId);
  return (
    <BannerLoadingPlaceholder
      id={id}
      threadId={threadId}
      layout={layout}
      inProgress={inProgress}
      className={className}
      heightRef={heightRef}
    />
  );
}

/**
 * Reserved-height loading banner rendered while `asks`, `crew`, `notes`, or
 * `activeTasks` (or `captains` on a known Captain thread) are still in flight.
 * Always sets a non-zero inline `minHeight` matching either the cached ask card
 * height, the saved idle height, or the single-row idle bar (32px desktop / 44px touch).
 */
export function BannerLoadingPlaceholder({
  id,
  threadId,
  layout,
  inProgress,
  className,
  heightRef,
}: {
  id: string;
  threadId: string;
  layout: CachedBannerLayout | null;
  inProgress: { open: boolean; lastCount: number };
  className: string;
  heightRef?: RefObject<PlaceholderHeightRecord>;
}) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  useTrackPlaceholderHeight(node, threadId, heightRef);

  if (layout !== null && layout.askCount > 0) {
    const height = reservedAskHeight(layout);
    return (
      <div
        ref={setNode}
        data-bb-plugin="captain"
        data-bb-plugin-scope-captain=""
        data-testid="captain-banner-loading"
        data-reserved-asks={String(layout.askCount)}
        aria-busy="true"
        aria-describedby={id}
        className={className}
        style={{ minHeight: `${height}px` }}
      >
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
            <span
              aria-hidden
              className="h-3 w-20 animate-pulse rounded bg-muted motion-reduce:animate-none"
            />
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
            <span className="size-3.5 shrink-0 animate-pulse rounded-full bg-muted motion-reduce:animate-none" />
            <span className="h-3.5 w-2/5 animate-pulse rounded bg-muted motion-reduce:animate-none" />
            {height >= 110 ? (
              <span className="col-start-2 h-3 w-3/5 animate-pulse rounded bg-muted motion-reduce:animate-none max-sm:col-span-2 max-sm:col-start-1" />
            ) : null}
          </div>
          <div className="flex items-center gap-1.5 pl-5 max-sm:pl-0">
            <span className="h-7 w-16 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
            <span className="h-7 w-20 animate-pulse rounded-md bg-muted motion-reduce:animate-none" />
          </div>
        </div>
      </div>
    );
  }
  const idleHeight = reservedIdleHeight(layout, inProgress.open) ?? defaultIdleHeight();
  return (
    <div
      ref={setNode}
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-banner-loading"
      data-reserved-asks="0"
      aria-busy="true"
      aria-describedby={id}
      className={cn(className, "min-h-8 pointer-coarse:min-h-11")}
      style={{ minHeight: `${idleHeight}px` }}
    >
      <InProgressLoadingRow
        id={id}
        open={inProgress.open}
        lastCount={inProgress.lastCount}
        showOverview={false}
      />
    </div>
  );
}
