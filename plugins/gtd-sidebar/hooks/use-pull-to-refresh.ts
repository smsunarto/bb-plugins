import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { haptic } from "@bb-plugins/ui/lib/native-shell";
import {
  beginPull,
  endPull,
  movePull,
  PULL_REFRESHING_OFFSET_PX,
  PULL_TRIGGER_PX,
  type PullGestureState,
} from "../lib/pull-to-refresh";

/** Minimum time the spinner dwells so a fast local refetch doesn't flash. */
const MIN_REFRESH_DWELL_MS = 280;
/** Matches `.gtd-pull-content` settle transition plus margin. */
const SETTLE_TRANSITION_MS = 240;

export interface PullToRefreshPhase {
  phase: "idle" | "pulling" | "refreshing";
  armed: boolean;
  /** True while smoothly snapping back to rest or to the refreshing shelf. */
  animating: boolean;
}

const IDLE_PHASE: PullToRefreshPhase = {
  phase: "idle",
  armed: false,
  animating: false,
};

/**
 * Touch-only rubber-band pull-to-refresh attached to the sidebar scroll
 * container. Never triggers when `scrollTop > 0` or from fine-pointer input.
 *
 * Writes per-frame offsets through `onOffsetChange` (DOM refs) and updates
 * React state only on phase/armed/animating transitions, so dragging never
 * re-renders the thread list.
 */
export function usePullToRefresh({
  scrollRef,
  enabled,
  onRefresh,
  onPullStart,
  onOffsetChange,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onRefresh: () => Promise<void>;
  /** Called when a pull engages so an open swipe row can snap closed. */
  onPullStart?: () => void;
  /** Called synchronously whenever the visual pull offset changes (including settle to 0). */
  onOffsetChange?: (offset: number, progress: number) => void;
}): PullToRefreshPhase {
  const [view, setView] = useState<PullToRefreshPhase>(IDLE_PHASE);
  const gestureRef = useRef<PullGestureState>({ kind: "idle" });
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef({ onRefresh, onPullStart, onOffsetChange });
  useLayoutEffect(() => {
    latestRef.current = { onRefresh, onPullStart, onOffsetChange };
  });

  useEffect(() => {
    const clearSettle = () => {
      if (settleTimerRef.current !== null) {
        clearTimeout(settleTimerRef.current);
        settleTimerRef.current = null;
      }
    };

    const el = scrollRef.current;
    if (!enabled || el === null) {
      gestureRef.current = { kind: "idle" };
      clearSettle();
      latestRef.current.onOffsetChange?.(0, 0);
      setView(IDLE_PHASE);
      return;
    }

    let disposed = false;

    const scheduleSettleEnd = () => {
      clearSettle();
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        if (!disposed) {
          setView((current) => (current.animating ? { ...current, animating: false } : current));
        }
      }, SETTLE_TRANSITION_MS);
    };

    /** Settles an active pull back to 0 so the list can never stick pulled down. */
    const abortActivePull = () => {
      gestureRef.current = { kind: "idle" };
      latestRef.current.onOffsetChange?.(0, 0);
      setView({ phase: "idle", armed: false, animating: true });
      scheduleSettleEnd();
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        if (gestureRef.current.kind === "pulling") {
          abortActivePull();
        } else if (gestureRef.current.kind !== "refreshing") {
          gestureRef.current = { kind: "rejected" };
        }
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest("[data-sidebar-rename-editor]") !== null) {
        if (gestureRef.current.kind === "pulling") {
          abortActivePull();
        } else if (gestureRef.current.kind !== "refreshing") {
          gestureRef.current = { kind: "rejected" };
        }
        return;
      }
      const touch = event.touches[0]!;
      gestureRef.current = beginPull(
        gestureRef.current,
        touch.clientX,
        touch.clientY,
        el.scrollTop,
      );
    };

    const onTouchMove = (event: TouchEvent) => {
      const currentKind = gestureRef.current.kind;
      // Short-circuit before reading `el.scrollTop` so idle, rejected, and
      // refreshing moves never trigger layout reads.
      if (currentKind === "idle" || currentKind === "rejected" || currentKind === "refreshing") {
        return;
      }
      if (event.touches.length !== 1) {
        if (currentKind === "pulling") abortActivePull();
        else gestureRef.current = { kind: "rejected" };
        return;
      }

      const touch = event.touches[0]!;
      // Only read `scrollTop` while pending (before locking) or if the browser
      // made the move non-cancelable (native scroll already started). While
      // pulling with cancelable moves, preventDefault() keeps scrollTop at 0.
      const scrollTop = currentKind === "pending" || !event.cancelable ? el.scrollTop : 0;
      const result = movePull(gestureRef.current, touch.clientX, touch.clientY, scrollTop);
      gestureRef.current = result.state;
      if (result.aborted) {
        abortActivePull();
        return;
      }
      if (result.state.kind !== "pulling") return;

      if (currentKind !== "pulling") {
        clearSettle();
        latestRef.current.onPullStart?.();
      }
      if (event.cancelable) event.preventDefault();
      if (result.crossedTrigger) haptic("selection");

      const progress = Math.min(1, result.state.offset / PULL_TRIGGER_PX);
      latestRef.current.onOffsetChange?.(result.state.offset, progress);

      const armed = result.state.armed;
      setView((current) =>
        current.phase === "pulling" && current.armed === armed && !current.animating
          ? current
          : { phase: "pulling", armed, animating: false },
      );
    };

    const finish = (cancelled: boolean) => {
      const outcome = endPull(gestureRef.current, cancelled);
      gestureRef.current = outcome.state;
      if (outcome.kind === "none") return;

      if (outcome.kind === "reset") {
        latestRef.current.onOffsetChange?.(0, 0);
        setView({ phase: "idle", armed: false, animating: true });
        scheduleSettleEnd();
        return;
      }

      // Refreshing: hold the spinner open until refetch settles (with minimum dwell).
      const startedAt = performance.now();
      const refreshingOffset =
        outcome.state.kind === "refreshing" ? outcome.state.offset : PULL_REFRESHING_OFFSET_PX;
      latestRef.current.onOffsetChange?.(refreshingOffset, 1);
      setView({ phase: "refreshing", armed: true, animating: true });
      scheduleSettleEnd();

      let refreshPromise: Promise<void>;
      try {
        refreshPromise = Promise.resolve(latestRef.current.onRefresh());
      } catch {
        refreshPromise = Promise.resolve();
      }
      void refreshPromise
        .catch(() => undefined)
        .finally(() => {
          const remaining = Math.max(0, MIN_REFRESH_DWELL_MS - (performance.now() - startedAt));
          const complete = () => {
            if (disposed) return;
            gestureRef.current = { kind: "idle" };
            latestRef.current.onOffsetChange?.(0, 0);
            setView({ phase: "idle", armed: false, animating: true });
            scheduleSettleEnd();
          };
          if (remaining > 0) {
            clearSettle();
            settleTimerRef.current = setTimeout(complete, remaining);
          } else {
            complete();
          }
        });
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });

    return () => {
      disposed = true;
      clearSettle();
      gestureRef.current = { kind: "idle" };
      latestRef.current.onOffsetChange?.(0, 0);
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [scrollRef, enabled]);

  return view;
}
