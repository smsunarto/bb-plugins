import { useCallback, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";
import { Spinner } from "@bb-plugins/ui/spinner";
import { cn } from "@bb-plugins/ui/utils";
import { PULL_REFRESHING_OFFSET_PX } from "../../lib/pull-to-refresh";
import { usePullToRefresh } from "../../hooks/use-pull-to-refresh";

/**
 * Self-contained pull-to-refresh surface wrapping the thread list. Owns the
 * pull hook, indicator, and transform wrapper so pulling never re-renders the
 * parent `InboxList`, its shelves, or its project groups.
 */
export function PullToRefreshSurface({
  scrollRef,
  enabled,
  onRefresh,
  onPullStart,
  children,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onRefresh: () => Promise<void>;
  onPullStart?: () => void;
  children?: ReactNode;
}) {
  const contentRef = useRef<HTMLDivElement>(null);
  const indicatorRef = useRef<HTMLDivElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const latestMetricsRef = useRef({ offset: 0, progress: 0 });

  const applyMetrics = useCallback((offset: number, progress: number, refreshing: boolean) => {
    latestMetricsRef.current = { offset, progress };
    if (contentRef.current !== null) {
      contentRef.current.style.transform = offset > 0 ? `translate3d(0, ${offset}px, 0)` : "";
    }
    if (indicatorRef.current !== null) {
      const indicatorY = Math.max(0, (offset - PULL_REFRESHING_OFFSET_PX) / 2);
      indicatorRef.current.style.transform = `translate3d(0, ${indicatorY}px, 0)`;
      indicatorRef.current.style.opacity = String(refreshing ? 1 : progress);
    }
    if (badgeRef.current !== null) {
      const scale = refreshing ? 1 : 0.85 + progress * 0.15;
      const rotate = refreshing ? 0 : Math.round(progress * 270);
      badgeRef.current.style.transform = refreshing
        ? "scale(1)"
        : `scale(${scale}) rotate(${rotate}deg)`;
    }
  }, []);

  const refreshingRef = useRef(false);
  const onOffsetChange = useCallback(
    (offset: number, progress: number) => {
      applyMetrics(offset, progress, refreshingRef.current);
    },
    [applyMetrics],
  );

  const pull = usePullToRefresh({
    scrollRef,
    enabled,
    onRefresh,
    onPullStart,
    onOffsetChange,
  });

  const refreshing = pull.phase === "refreshing";
  const showIndicator = enabled && (pull.phase !== "idle" || pull.animating);

  // Sync newly mounted indicator refs and phase state attributes without
  // re-rendering the list children.
  useLayoutEffect(() => {
    refreshingRef.current = refreshing;
    const { offset, progress } = latestMetricsRef.current;
    applyMetrics(offset, progress, refreshing);
    const scrollEl = scrollRef.current;
    if (scrollEl === null) return;
    if (!enabled) {
      scrollEl.removeAttribute("data-gtd-pull-state");
      scrollEl.removeAttribute("data-gtd-pull-armed");
      return;
    }
    scrollEl.setAttribute("data-gtd-pull-state", pull.phase);
    if (pull.armed) scrollEl.setAttribute("data-gtd-pull-armed", "true");
    else scrollEl.removeAttribute("data-gtd-pull-armed");
  }, [applyMetrics, enabled, pull.armed, pull.phase, refreshing, scrollRef]);

  return (
    <>
      {showIndicator ? (
        <div
          ref={indicatorRef}
          data-gtd-pull-indicator=""
          data-gtd-pull-refreshing={refreshing ? "true" : undefined}
          // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- polite live region announcing pull refresh
          role={refreshing ? "status" : undefined}
          aria-label={refreshing ? "Refreshing threads" : undefined}
          aria-hidden={!refreshing || undefined}
          className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-center"
          style={{ height: `${PULL_REFRESHING_OFFSET_PX}px` }}
        >
          <span
            ref={badgeRef}
            className={cn(
              "flex size-7 items-center justify-center rounded-full bg-sidebar-accent",
              refreshing || pull.armed ? "text-foreground" : "text-muted-foreground",
            )}
          >
            <Spinner className={cn("size-4", !refreshing && "animate-none")} />
          </span>
        </div>
      ) : null}
      <div
        ref={contentRef}
        data-gtd-pull-content=""
        data-gtd-pull-animating={pull.animating ? "true" : undefined}
        className="gtd-pull-content"
      >
        {children}
      </div>
    </>
  );
}
