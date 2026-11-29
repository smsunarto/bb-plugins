import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { haptic } from "../lib/native-shell";
import {
  beginPull,
  endPull,
  movePull,
  PULL_TRIGGER_PX,
  type PullGestureState,
} from "../lib/pull-to-refresh";

/** Minimum time the spinner dwells so a fast local refetch doesn't flash. */
const MIN_REFRESH_DWELL_MS = 280;
/** Matches `.gtd-pull-content` settle transition plus margin. */
const SETTLE_TRANSITION_MS = 240;

export interface PullToRefreshState {
  phase: "idle" | "pulling" | "refreshing";
  offset: number;
  armed: boolean;
  /** 0..1 progress toward the trigger point while pulling; 1 while refreshing. */
  progress: number;
  /** True while smoothly snapping back to rest or to the refreshing shelf. */
  animating: boolean;
}

const IDLE_STATE: PullToRefreshState = {
  phase: "idle",
  offset: 0,
  armed: false,
  progress: 0,
  animating: false,
};

/**
 * Touch-only rubber-band pull-to-refresh attached to the sidebar scroll
 * container. Never triggers when `scrollTop > 0` or from fine-pointer input.
 */
export function usePullToRefresh({
  scrollRef,
  enabled,
  onRefresh,
  onPullStart,
}: {
  scrollRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onRefresh: () => Promise<void>;
  /** Called when a pull engages so an open swipe row can snap closed. */
  onPullStart?: () => void;
}): PullToRefreshState {
  const [view, setView] = useState<PullToRefreshState>(IDLE_STATE);
  const gestureRef = useRef<PullGestureState>({ kind: "idle" });
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestRef = useRef({ onRefresh, onPullStart });
  useLayoutEffect(() => {
    latestRef.current = { onRefresh, onPullStart };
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
      setView(IDLE_STATE);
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

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        if (gestureRef.current.kind !== "refreshing") {
          gestureRef.current = { kind: "rejected" };
        }
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest("[data-sidebar-rename-editor]") !== null) {
        if (gestureRef.current.kind !== "refreshing") {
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
      if (event.touches.length !== 1) {
        if (gestureRef.current.kind === "pulling") {
          gestureRef.current = { kind: "idle" };
          setView({ ...IDLE_STATE, animating: true });
          scheduleSettleEnd();
        }
        return;
      }
      const previousKind = gestureRef.current.kind;
      const touch = event.touches[0]!;
      const result = movePull(gestureRef.current, touch.clientX, touch.clientY, el.scrollTop);
      gestureRef.current = result.state;
      if (result.state.kind !== "pulling") return;

      if (previousKind !== "pulling") {
        clearSettle();
        latestRef.current.onPullStart?.();
      }
      if (event.cancelable) event.preventDefault();
      if (result.crossedTrigger) haptic("selection");

      setView({
        phase: "pulling",
        offset: result.state.offset,
        armed: result.state.armed,
        progress: Math.min(1, result.state.offset / PULL_TRIGGER_PX),
        animating: false,
      });
    };

    const finish = (cancelled: boolean) => {
      const outcome = endPull(gestureRef.current, cancelled);
      gestureRef.current = outcome.state;
      if (outcome.kind === "none") return;

      if (outcome.kind === "reset") {
        setView({ ...IDLE_STATE, animating: true });
        scheduleSettleEnd();
        return;
      }

      // Refreshing: hold the spinner open until refetch settles (with minimum dwell).
      const startedAt = performance.now();
      const refreshingOffset = outcome.state.kind === "refreshing" ? outcome.state.offset : 0;
      setView({
        phase: "refreshing",
        offset: refreshingOffset,
        armed: true,
        progress: 1,
        animating: true,
      });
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
            setView({ ...IDLE_STATE, animating: true });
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
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [scrollRef, enabled]);

  return view;
}
