/**
 * Cached per-Captain banner layout and reserved-height loading placeholder.
 *
 * Keeps the composer from jumping while `captains`, `asks`, and `crew` load:
 * - On return visits or reloads, renders the last settled height immediately
 *   (ask-card skeleton when asks were open, or `InProgressLoadingRow` when idle).
 * - On a first visit to a Captain thread, reserves at least the single-row
 *   loading bar while asks load instead of returning `null`.
 */
import { Icon } from "@bb-plugins/ui/icon";
import { surface } from "@bb-plugins/ui/surface";
import { cn } from "@bb-plugins/ui/utils";
import { experimental_usePluginId as usePluginId } from "@get-bb/plugin-sdk/app";
import { useCallback, useEffect, useState } from "react";
import { DEFAULT_ICON_GLYPH } from "../contract/icon.ts";
import { readStoredJson, removeStoredKey, writeStoredJson } from "./collapsed-storage.ts";
import { InProgressLoadingRow } from "./in-progress-tasks.tsx";

export type CachedBannerLayout = {
  /** Last settled waiting queue count (asks, crew items, and notes). */
  askCount: number;
  /** Last measured banner height in CSS pixels (0 when unmeasured, e.g. jsdom). */
  height: number;
  /** Whether the settled ask card showed a header strip above its body. */
  hasHeader: boolean;
};

const LAYOUT_SCOPE = "banner-layout";
const MIN_RESERVED_ASK_HEIGHT = 96;
const DEFAULT_HEADER_ASK_HEIGHT = 128;
const MAX_RESERVED_BANNER_HEIGHT = 360;

function parseBannerLayout(raw: unknown): CachedBannerLayout | null {
  if (raw === null || typeof raw !== "object") return null;
  const stored = raw as { askCount?: unknown; height?: unknown; hasHeader?: unknown };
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
  return { askCount, height, hasHeader };
}

function sameLayout(a: CachedBannerLayout | null, b: CachedBannerLayout | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.askCount === b.askCount && a.height === b.height && a.hasHeader === b.hasHeader;
}

/** Reserved CSS pixel height for a cached ask card, bounded to avoid locking oversized frames. */
export function reservedAskHeight(layout: CachedBannerLayout): number {
  const fallback = layout.hasHeader ? DEFAULT_HEADER_ASK_HEIGHT : MIN_RESERVED_ASK_HEIGHT;
  const target = layout.height > 0 ? layout.height : fallback;
  return Math.max(MIN_RESERVED_ASK_HEIGHT, Math.min(target, MAX_RESERVED_BANNER_HEIGHT));
}

/**
 * Single owner of per-Captain cached banner geometry in localStorage.
 * Re-reads synchronously on `threadId` change so switching threads never flashes stale geometry.
 */
export function useBannerLayoutCache(threadId: string): {
  layout: CachedBannerLayout | null;
  save: (next: CachedBannerLayout) => void;
  clear: () => void;
} {
  const pluginId = usePluginId();
  const key = `${pluginId}:${LAYOUT_SCOPE}:${threadId}`;
  const [state, setState] = useState<{ key: string; value: CachedBannerLayout | null }>(() => ({
    key,
    value: readStoredJson(key, parseBannerLayout, null),
  }));
  const layout = state.key === key ? state.value : readStoredJson(key, parseBannerLayout, null);

  const save = useCallback(
    (next: CachedBannerLayout) => {
      setState((previous) => {
        const current =
          previous.key === key ? previous.value : readStoredJson(key, parseBannerLayout, null);
        if (sameLayout(current, next) && previous.key === key) return previous;
        writeStoredJson(key, next);
        return { key, value: next };
      });
    },
    [key],
  );

  const clear = useCallback(() => {
    removeStoredKey(key);
    setState((previous) =>
      previous.key === key && previous.value === null ? previous : { key, value: null },
    );
  }, [key]);

  return { layout, save, clear };
}

/**
 * Persists the settled banner's item count and ResizeObserver-measured height
 * without synchronous geometry reads.
 */
export function useRecordBannerLayout({
  root,
  hasItem,
  waitingCount,
  showHeader,
  asksError,
  crewError,
  crewReady,
  tasksReady,
  layout,
  save,
}: {
  root: HTMLElement | null;
  hasItem: boolean;
  waitingCount: number;
  showHeader: boolean;
  asksError: string | undefined;
  crewError: string | undefined;
  crewReady: boolean;
  tasksReady: boolean;
  layout: CachedBannerLayout | null;
  save: (next: CachedBannerLayout) => void;
}): void {
  const settled =
    asksError === undefined && crewError === undefined && (hasItem || (crewReady && tasksReady));
  const askCount = hasItem ? waitingCount : 0;
  const hasHeader = hasItem ? showHeader : false;
  useEffect(() => {
    if (!settled) return;
    const keepHeight =
      layout !== null &&
      layout.height > 0 &&
      layout.askCount > 0 === askCount > 0 &&
      layout.hasHeader === hasHeader;
    save({ askCount, height: keepHeight ? layout.height : 0, hasHeader });
  }, [askCount, hasHeader, layout, save, settled]);

  useEffect(() => {
    if (!settled || root === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      const measured = Math.round(
        entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect?.height ?? 0,
      );
      if (measured > 0) save({ askCount, height: measured, hasHeader });
    });
    observer.observe(root);
    return () => observer.disconnect();
  }, [askCount, hasHeader, root, save, settled]);
}

/**
 * Reserved-height loading banner rendered while `asks` (or `captains` on a known
 * Captain thread) are still in flight. Matches either the cached ask card height
 * or the idle/in-progress row skeleton so the composer never shifts on load.
 */
export function BannerLoadingPlaceholder({
  id,
  layout,
  inProgress,
  className,
}: {
  id: string;
  layout: CachedBannerLayout | null;
  inProgress: { open: boolean; lastCount: number };
  className: string;
}) {
  if (layout !== null && layout.askCount > 0) {
    const height = reservedAskHeight(layout);
    return (
      <div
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
  return (
    <div
      data-bb-plugin="captain"
      data-bb-plugin-scope-captain=""
      data-testid="captain-banner-loading"
      data-reserved-asks="0"
      aria-busy="true"
      aria-describedby={id}
      className={className}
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
