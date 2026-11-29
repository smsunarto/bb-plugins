import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useStore } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";
import { Icon, type IconName } from "../hugeicon";
import { cn } from "../../lib/utils";
import { haptic } from "../../lib/native-shell";
import {
  beginSwipeDrag,
  computeSwipeBounds,
  endSwipeDrag,
  moveSwipeDrag,
  type SwipeDragState,
  type SwipeSide,
} from "../../lib/swipe-gesture";

export type SwipeActionTone = "primary" | "accent" | "destructive";

export interface SwipeAction {
  id: string;
  /** Short visible label inside the revealed tile. */
  label: string;
  /** Accessible name for the action button. */
  ariaLabel: string;
  icon: IconName;
  tone: SwipeActionTone;
  onAction: () => void;
}

const TONE_CLASS: Readonly<Record<SwipeActionTone, string>> = {
  primary: "bg-primary text-primary-foreground",
  accent: "bg-accent text-accent-foreground",
  destructive: "bg-destructive text-destructive-foreground",
};

interface SwipeRowStore {
  /** At most one row in the list stays snapped open at a time. */
  openRowId: string | null;
}

const SwipeRowContext = createContext<StoreApi<SwipeRowStore> | null>(null);

/**
 * Coordinates open swipe rows across the inbox so opening a second row (or
 * tapping/scrolling elsewhere in the list) snaps the first closed.
 */
export function SwipeRowArea({ children }: { children: ReactNode }) {
  const [store] = useState(() => createStore<SwipeRowStore>(() => ({ openRowId: null })));
  return <SwipeRowContext.Provider value={store}>{children}</SwipeRowContext.Provider>;
}

/** Closes whichever row in the list is currently swiped open, if any. */
export function useCloseOpenSwipeRow(): () => void {
  const store = useContext(SwipeRowContext);
  return useCallback(() => {
    if (store !== null && store.getState().openRowId !== null) {
      store.setState({ openRowId: null });
    }
  }, [store]);
}

function useSwipeRowStore(): StoreApi<SwipeRowStore> | null {
  return useContext(SwipeRowContext);
}

/** How long a trailing synthetic click is swallowed after a horizontal swipe. */
const SWIPE_CLICK_SUPPRESS_MS = 320;
/** Matches `.gtd-swipe-content` settle duration plus a small margin. */
const SWIPE_SETTLE_MS = 250;

interface SwipePresentation {
  offset: number;
  dragging: boolean;
  animating: boolean;
  armedSide: SwipeSide | null;
}

const RESTING_SWIPE: SwipePresentation = {
  offset: 0,
  dragging: false,
  animating: false,
  armedSide: null,
};

/**
 * Wraps a compact-viewport thread row with iOS-Mail-style touch swipe actions:
 * - Touch only (`TouchEvent`s); fine pointers never trigger it and pay no cost.
 * - Marks itself `data-no-sidebar-swipe` while enabled so bb's sidebar-drawer
 *   swipe ignores horizontal row swipes while continuing to work on headers,
 *   navigation rows, and empty list space.
 * - Mounts the action trays only while revealed, so resting rows add no buttons
 *   or compositor layers.
 */
export function SwipeableThreadRow({
  threadId,
  enabled,
  leadingAction,
  trailingActions,
  children,
}: {
  threadId: string;
  enabled: boolean;
  leadingAction: SwipeAction | null;
  /** Ordered inner → outer; the last entry is the full-swipe primary action. */
  trailingActions: readonly SwipeAction[];
  children?: ReactNode;
}) {
  const store = useSwipeRowStore();
  const isStoreOpen = useStore(
    store ?? fallbackSwipeStore,
    (state) => store !== null && state.openRowId === threadId,
  );
  const [presentation, setPresentation] = useState<SwipePresentation>(RESTING_SWIPE);
  const rootRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SwipeDragState | null>(null);
  const offsetRef = useRef(0);
  const suppressClickUntilRef = useRef(0);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const latestRef = useRef({ leadingAction, trailingActions, store, threadId });
  useLayoutEffect(() => {
    latestRef.current = { leadingAction, trailingActions, store, threadId };
  });

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const settleTo = useCallback(
    (nextOffset: number) => {
      clearSettleTimer();
      offsetRef.current = nextOffset;
      setPresentation({
        offset: nextOffset,
        dragging: false,
        animating: true,
        armedSide: null,
      });
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null;
        setPresentation((current) =>
          current.dragging ? current : { ...current, animating: false },
        );
      }, SWIPE_SETTLE_MS);
    },
    [clearSettleTimer],
  );

  const closeRow = useCallback(() => {
    const currentStore = latestRef.current.store;
    if (currentStore?.getState().openRowId === latestRef.current.threadId) {
      currentStore.setState({ openRowId: null });
    }
    if (offsetRef.current !== 0) {
      settleTo(0);
    } else {
      setPresentation(RESTING_SWIPE);
    }
  }, [settleTo]);

  // Snap closed when another row opens or the list closes all open rows.
  useEffect(() => {
    if (!isStoreOpen && offsetRef.current !== 0 && dragRef.current === null) {
      settleTo(0);
    }
  }, [isStoreOpen, settleTo]);

  // Reset immediately if swipe disables mid-gesture (e.g. rename or long-press sheet opens).
  useEffect(() => {
    if (enabled) return;
    dragRef.current = null;
    clearSettleTimer();
    if (offsetRef.current !== 0) {
      offsetRef.current = 0;
      setPresentation(RESTING_SWIPE);
    }
    const currentStore = latestRef.current.store;
    if (currentStore?.getState().openRowId === latestRef.current.threadId) {
      currentStore.setState({ openRowId: null });
    }
  }, [enabled, clearSettleTimer]);

  useEffect(() => clearSettleTimer, [clearSettleTimer]);

  // Non-passive touchmove lets us lock horizontal swipes without native scroll
  // stealing the gesture, while still letting vertical scrolls pass untouched.
  useEffect(() => {
    const node = rootRef.current;
    if (!enabled || node === null) return;

    const getBounds = () => {
      const { leadingAction: lead, trailingActions: trail } = latestRef.current;
      return computeSwipeBounds({
        rowWidth: node.clientWidth || node.getBoundingClientRect().width,
        leadingCount: lead === null ? 0 : 1,
        trailingCount: trail.length,
      });
    };

    const onTouchStart = (event: TouchEvent) => {
      if (event.touches.length !== 1) {
        dragRef.current = null;
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest("[data-gtd-swipe-actions]") !== null) {
        return;
      }
      const currentStore = latestRef.current.store;
      if (
        currentStore !== null &&
        currentStore.getState().openRowId !== null &&
        currentStore.getState().openRowId !== latestRef.current.threadId
      ) {
        currentStore.setState({ openRowId: null });
      }
      const touch = event.touches[0]!;
      clearSettleTimer();
      dragRef.current = beginSwipeDrag(
        touch.clientX,
        touch.clientY,
        offsetRef.current,
        event.timeStamp || performance.now(),
      );
    };

    const onTouchMove = (event: TouchEvent) => {
      const current = dragRef.current;
      if (current === null) return;
      if (event.touches.length !== 1) {
        dragRef.current = null;
        if (offsetRef.current !== 0) settleTo(0);
        return;
      }
      const touch = event.touches[0]!;
      const bounds = getBounds();
      const result = moveSwipeDrag(
        current,
        touch.clientX,
        touch.clientY,
        event.timeStamp || performance.now(),
        bounds,
      );
      dragRef.current = result.state;
      if (result.state.kind !== "horizontal") return;
      if (event.cancelable) event.preventDefault();
      if (result.crossedThreshold) haptic("selection");
      offsetRef.current = result.state.offset;
      setPresentation({
        offset: result.state.offset,
        dragging: true,
        animating: false,
        armedSide: result.state.armedSide,
      });
    };

    const finish = (cancelled: boolean) => {
      const current = dragRef.current;
      dragRef.current = null;
      if (current === null) return;
      const bounds = getBounds();
      const outcome = endSwipeDrag(current, bounds, cancelled);
      if (outcome.kind === "none") return;

      suppressClickUntilRef.current = performance.now() + SWIPE_CLICK_SUPPRESS_MS;
      const {
        leadingAction: lead,
        trailingActions: trail,
        store: s,
        threadId: id,
      } = latestRef.current;

      if (outcome.kind === "trigger") {
        if (s?.getState().openRowId === id) s.setState({ openRowId: null });
        settleTo(0);
        if (outcome.side === "leading") {
          lead?.onAction();
        } else {
          const primary = trail.at(-1);
          primary?.onAction();
        }
        return;
      }
      if (outcome.kind === "open") {
        s?.setState({ openRowId: id });
        settleTo(outcome.offset);
        return;
      }
      if (s?.getState().openRowId === id) s.setState({ openRowId: null });
      settleTo(0);
    };

    const onTouchEnd = () => finish(false);
    const onTouchCancel = () => finish(true);

    node.addEventListener("touchstart", onTouchStart, { passive: true });
    node.addEventListener("touchmove", onTouchMove, { passive: false });
    node.addEventListener("touchend", onTouchEnd, { passive: true });
    node.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      node.removeEventListener("touchstart", onTouchStart);
      node.removeEventListener("touchmove", onTouchMove);
      node.removeEventListener("touchend", onTouchEnd);
      node.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [enabled, clearSettleTimer, settleTo]);

  if (!enabled) return children;

  const { active, side, stateLabel } = describeSwipePresentation(presentation);
  const { offset, animating, armedSide } = presentation;

  const onClickCapture = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest("[data-gtd-swipe-actions]") !== null) return;
    if (performance.now() < suppressClickUntilRef.current) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (offsetRef.current !== 0) {
      event.preventDefault();
      event.stopPropagation();
      closeRow();
    }
  };

  return (
    <div
      ref={rootRef}
      data-gtd-swipe-row={threadId}
      data-gtd-swipe-state={stateLabel}
      data-no-sidebar-swipe=""
      className="gtd-swipe-row relative overflow-hidden rounded-xl"
      onClickCapture={onClickCapture}
    >
      <SwipeActionTrays
        side={side}
        offset={offset}
        armedSide={armedSide}
        leadingAction={leadingAction}
        trailingActions={trailingActions}
        onClose={closeRow}
      />
      <div
        data-gtd-swipe-content=""
        data-gtd-swipe-animating={animating ? "true" : undefined}
        className={cn("gtd-swipe-content relative", active && "gtd-swipe-content-active")}
        style={active ? { transform: `translate3d(${offset}px, 0, 0)` } : undefined}
      >
        {children}
      </div>
    </div>
  );
}

function describeSwipePresentation({ offset, dragging, animating, armedSide }: SwipePresentation): {
  active: boolean;
  side: SwipeSide | null;
  stateLabel: string;
} {
  const active = offset !== 0 || dragging || animating;
  const side: SwipeSide | null = offset > 0 ? "leading" : offset < 0 ? "trailing" : null;
  let stateLabel = "closed";
  if (armedSide === "leading") stateLabel = "armed-leading";
  else if (armedSide === "trailing") stateLabel = "armed-trailing";
  else if (dragging) stateLabel = "dragging";
  else if (offset > 0) stateLabel = "open-leading";
  else if (offset < 0) stateLabel = "open-trailing";
  return { active, side, stateLabel };
}

function SwipeActionTrays({
  side,
  offset,
  armedSide,
  leadingAction,
  trailingActions,
  onClose,
}: {
  side: SwipeSide | null;
  offset: number;
  armedSide: SwipeSide | null;
  leadingAction: SwipeAction | null;
  trailingActions: readonly SwipeAction[];
  onClose: () => void;
}) {
  if (side === "leading" && leadingAction !== null) {
    return (
      <div
        data-gtd-swipe-actions="leading"
        className="absolute inset-y-0 left-0 flex overflow-hidden rounded-l-xl"
        style={{ width: `${Math.max(offset, 0)}px` }}
      >
        <SwipeActionButton
          action={leadingAction}
          armed={armedSide === "leading"}
          align={armedSide === "leading" ? "end" : "center"}
          onActivate={() => {
            onClose();
            leadingAction.onAction();
          }}
        />
      </div>
    );
  }
  if (side === "trailing" && trailingActions.length > 0) {
    const primary = trailingActions.at(-1)!;
    return (
      <div
        data-gtd-swipe-actions="trailing"
        className="absolute inset-y-0 right-0 flex overflow-hidden rounded-r-xl"
        style={{ width: `${Math.max(-offset, 0)}px` }}
      >
        {armedSide === "trailing" ? (
          <SwipeActionButton
            action={primary}
            armed
            align="start"
            onActivate={() => {
              onClose();
              primary.onAction();
            }}
          />
        ) : (
          trailingActions.map((action) => (
            <SwipeActionButton
              key={action.id}
              action={action}
              armed={false}
              align="center"
              onActivate={() => {
                onClose();
                action.onAction();
              }}
            />
          ))
        )}
      </div>
    );
  }
  return null;
}

function SwipeActionButton({
  action,
  armed,
  align,
  onActivate,
}: {
  action: SwipeAction;
  armed: boolean;
  align: "start" | "center" | "end";
  onActivate: () => void;
}) {
  return (
    <button
      type="button"
      data-gtd-swipe-action={action.id}
      data-gtd-swipe-armed={armed ? "true" : undefined}
      aria-label={action.ariaLabel}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onActivate();
      }}
      className={cn(
        "gtd-swipe-action-btn flex h-full min-w-0 flex-1 items-center px-3 text-2xs font-medium leading-none select-none",
        align === "start" ? "justify-start" : align === "end" ? "justify-end" : "justify-center",
        TONE_CLASS[action.tone],
      )}
    >
      <span className="flex flex-col items-center justify-center gap-0.5">
        <Icon name={action.icon} className="size-3.5 shrink-0" aria-hidden />
        <span className="whitespace-nowrap">{action.label}</span>
      </span>
    </button>
  );
}

const fallbackSwipeStore = createStore<SwipeRowStore>(() => ({ openRowId: null }));
