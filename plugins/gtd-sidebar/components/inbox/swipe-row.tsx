import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { Icon, type IconName } from "../hugeicon";
import { cn } from "../../lib/utils";
import { haptic } from "../../lib/native-shell";
import {
  beginSwipeDrag,
  computeSwipeBounds,
  endSwipeDrag,
  moveSwipeDrag,
  SWIPE_TILE_WIDTH_PX,
  type SwipeDragState,
} from "../../lib/swipe-gesture";

export type SwipeActionTone = "destructive" | "primary" | "info";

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
  destructive: "gtd-swipe-tile-destructive",
  primary: "gtd-swipe-tile-primary",
  info: "gtd-swipe-tile-info",
};

/** How long a trailing synthetic click is swallowed after a swipe or dismiss tap. */
const SWIPE_CLICK_SUPPRESS_MS = 320;
/** Matches `.gtd-swipe-content` settle duration plus a small margin. */
const SWIPE_SETTLE_MS = 250;

type SwipeRowPhase = "closed" | "dragging" | "armed" | "open";

interface SwipeVisualState {
  phase: SwipeRowPhase;
  animating: boolean;
}

const RESTING_VISUAL: SwipeVisualState = { phase: "closed", animating: false };

interface RegisteredSwipeRow {
  threadId: string;
  getRowElement: () => HTMLDivElement | null;
  getActions: () => readonly SwipeAction[];
  isDisabled: () => boolean;
  getOffset: () => number;
  applyOffset: (offset: number, revealWidth: number) => void;
  setDragging: (armed: boolean) => void;
  settleTo: (targetOffset: number, revealWidth: number) => void;
  resetImmediate: () => void;
}

interface ActiveSwipe {
  rowId: string;
  drag: SwipeDragState;
}

class SwipeRowController {
  private readonly rows = new Map<string, RegisteredSwipeRow>();
  private openRowId: string | null = null;
  private active: ActiveSwipe | null = null;
  private suppressClickUntil = 0;
  private swallowCurrentTouch = false;
  private docListenersAttached = false;
  private docDetachTimer: ReturnType<typeof setTimeout> | null = null;

  private ensureDocListeners(): void {
    if (this.docDetachTimer !== null) {
      clearTimeout(this.docDetachTimer);
      this.docDetachTimer = null;
    }
    if (this.docListenersAttached || typeof document === "undefined") return;
    this.docListenersAttached = true;
    document.addEventListener("touchstart", this.handleDocumentTouchStart, {
      capture: true,
      passive: true,
    });
    document.addEventListener("click", this.handleDocumentClickCapture, true);
  }

  private scheduleDocDetach(): void {
    if (!this.docListenersAttached || this.openRowId !== null) return;
    if (this.docDetachTimer !== null) clearTimeout(this.docDetachTimer);
    const delay = Math.max(0, this.suppressClickUntil - performance.now()) + 16;
    this.docDetachTimer = setTimeout(() => {
      this.docDetachTimer = null;
      if (this.openRowId === null && performance.now() >= this.suppressClickUntil) {
        this.detachDocListeners();
      }
    }, delay);
  }

  private detachDocListeners(): void {
    if (this.docDetachTimer !== null) {
      clearTimeout(this.docDetachTimer);
      this.docDetachTimer = null;
    }
    if (!this.docListenersAttached || typeof document === "undefined") return;
    this.docListenersAttached = false;
    document.removeEventListener("touchstart", this.handleDocumentTouchStart, true);
    document.removeEventListener("click", this.handleDocumentClickCapture, true);
  }

  private setSuppressClick(): void {
    this.suppressClickUntil = performance.now() + SWIPE_CLICK_SUPPRESS_MS;
    this.ensureDocListeners();
    this.scheduleDocDetach();
  }

  dispose(): void {
    this.closeAll();
    this.detachDocListeners();
  }

  register(row: RegisteredSwipeRow): () => void {
    this.rows.set(row.threadId, row);
    return () => {
      if (this.active?.rowId === row.threadId) this.active = null;
      if (this.openRowId === row.threadId) {
        this.openRowId = null;
        this.scheduleDocDetach();
      }
      this.rows.delete(row.threadId);
    };
  }

  /** Settles every open or active row to closed (used by scroll, pull, cancel, disable). */
  closeAll = (): void => {
    const activeId = this.active?.rowId ?? null;
    this.active = null;
    if (activeId !== null) this.settleRowClosed(activeId);
    if (this.openRowId !== null) {
      const openId = this.openRowId;
      this.openRowId = null;
      if (openId !== activeId) this.settleRowClosed(openId);
    }
    this.scheduleDocDetach();
  };

  /** Immediately resets a single row without animation when disabled mid-gesture. */
  resetRow(threadId: string): void {
    if (this.active?.rowId === threadId) this.active = null;
    if (this.openRowId === threadId) {
      this.openRowId = null;
      this.scheduleDocDetach();
    }
    this.rows.get(threadId)?.resetImmediate();
  }

  /** Closes a row from an action button tap or programmatic close. */
  closeRow(threadId: string): void {
    if (this.active?.rowId === threadId) this.active = null;
    if (this.openRowId === threadId) {
      this.openRowId = null;
      this.scheduleDocDetach();
    }
    this.settleRowClosed(threadId);
  }

  /**
   * Document-level touchstart capture: while a row is open, a tap anywhere
   * outside that row (and outside its action tiles) immediately closes the row
   * and swallows the trailing click, matching iOS Mail.
   */
  handleDocumentTouchStart = (event: TouchEvent): void => {
    if (this.openRowId === null) return;
    const target = event.target;
    if (target instanceof Element && target.closest("[data-gtd-swipe-actions]") !== null) {
      return;
    }
    const rowEl = target instanceof Element ? target.closest("[data-gtd-swipe-row]") : null;
    if (rowEl?.getAttribute("data-gtd-swipe-row") === this.openRowId) {
      return;
    }
    this.swallowCurrentTouch = true;
    this.setSuppressClick();
    this.closeAll();
  };

  /**
   * Document-level click capture: swallows clicks on the open row's body, any
   * dismiss tap outside the open row, or a trailing synthetic click after a
   * horizontal swipe. Action buttons inside `[data-gtd-swipe-actions]` pass through.
   */
  handleDocumentClickCapture = (event: MouseEvent): void => {
    const target = event.target;
    if (target instanceof Element && target.closest("[data-gtd-swipe-actions]") !== null) {
      return;
    }
    if (performance.now() < this.suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (this.openRowId !== null) {
      event.preventDefault();
      event.stopPropagation();
      this.closeAll();
    }
  };

  handleTouchStart = (event: TouchEvent): void => {
    if (event.touches.length !== 1) {
      // Second finger mid-swipe always settles cleanly to closed.
      this.closeAll();
      return;
    }
    if (this.swallowCurrentTouch) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest("[data-gtd-swipe-actions]") !== null) return;
    const rowEl = target.closest("[data-gtd-swipe-row]");
    const rowId = rowEl?.getAttribute("data-gtd-swipe-row") ?? null;
    if (rowId === null) return;
    const row = this.rows.get(rowId);
    if (row === undefined || row.isDisabled() || row.getActions().length === 0) return;

    const touch = event.touches[0]!;
    this.active = {
      rowId,
      drag: beginSwipeDrag(
        touch.clientX,
        touch.clientY,
        row.getOffset(),
        event.timeStamp || performance.now(),
      ),
    };
  };

  handleTouchMove = (event: TouchEvent): void => {
    const current = this.active;
    if (current === null) return;
    if (event.touches.length !== 1) {
      this.closeAll();
      return;
    }
    if (current.drag.kind === "vertical" || current.drag.kind === "rejected") {
      return;
    }
    const row = this.rows.get(current.rowId);
    if (row === undefined || row.isDisabled()) {
      this.closeAll();
      return;
    }
    const touch = event.touches[0]!;
    const result = moveSwipeDrag(
      current.drag,
      touch.clientX,
      touch.clientY,
      event.timeStamp || performance.now(),
      () => {
        const node = row.getRowElement();
        const width = node === null ? 0 : node.clientWidth || node.getBoundingClientRect().width;
        return computeSwipeBounds({ rowWidth: width, actionCount: row.getActions().length });
      },
    );
    current.drag = result.state;

    if (result.state.kind === "vertical") {
      // Vertical scroll starting on an open row immediately settles it closed.
      if (row.getOffset() !== 0 || this.openRowId === current.rowId) {
        if (this.openRowId === current.rowId) {
          this.openRowId = null;
          this.scheduleDocDetach();
        }
        this.settleRowClosed(current.rowId);
      }
      return;
    }
    if (result.state.kind !== "horizontal") return;

    if (event.cancelable) event.preventDefault();
    if (result.crossedThreshold) haptic("selection");
    row.applyOffset(result.state.offset, result.state.bounds.revealWidth);
    row.setDragging(result.state.armed);
  };

  handleTouchEnd = (cancelled: boolean): void => {
    this.swallowCurrentTouch = false;
    const current = this.active;
    this.active = null;
    if (current === null) return;

    const row = this.rows.get(current.rowId);
    if (row === undefined) return;

    const outcome = endSwipeDrag(current.drag, cancelled);
    if (outcome.kind === "none") {
      // Tap on an already-open row body (never moved enough to lock horizontal)
      // closes the row and swallows the tap so it does not navigate.
      if (row.getOffset() !== 0 || this.openRowId === current.rowId) {
        if (this.openRowId === current.rowId) this.openRowId = null;
        this.setSuppressClick();
        this.settleRowClosed(current.rowId);
      }
      return;
    }

    this.setSuppressClick();
    const revealWidth = current.drag.kind === "horizontal" ? current.drag.bounds.revealWidth : 0;

    if (outcome.kind === "trigger") {
      if (this.openRowId === current.rowId) this.openRowId = null;
      row.settleTo(0, revealWidth);
      const primary = row.getActions()[0];
      primary?.onAction();
      return;
    }
    if (outcome.kind === "open") {
      this.openRowId = current.rowId;
      this.ensureDocListeners();
      row.settleTo(outcome.offset, revealWidth);
      return;
    }
    if (this.openRowId === current.rowId) this.openRowId = null;
    row.settleTo(0, revealWidth);
  };

  private settleRowClosed(threadId: string): void {
    const row = this.rows.get(threadId);
    if (row === undefined) return;
    const revealWidth = row.getActions().length * SWIPE_TILE_WIDTH_PX;
    row.settleTo(0, revealWidth);
  }
}

const SwipeRowContext = createContext<SwipeRowController | null>(null);

function useSwipeController(): SwipeRowController {
  const controller = useContext(SwipeRowContext);
  if (controller === null) throw new Error("SwipeableThreadRow needs a SwipeRowArea");
  return controller;
}

/**
 * Coordinates touch swipe rows across the inbox with ONE delegated gesture
 * controller (4 listeners total on compact viewports, 0 on desktop).
 */
export function SwipeRowArea({
  enabled = true,
  className,
  children,
}: {
  enabled?: boolean;
  className?: string;
  children?: ReactNode;
}) {
  const [controller] = useState(() => new SwipeRowController());
  const areaRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const area = areaRef.current;
    if (!enabled || area === null) {
      controller.dispose();
      return;
    }
    const onTouchEnd = () => controller.handleTouchEnd(false);
    const onTouchCancel = () => controller.handleTouchEnd(true);

    area.addEventListener("touchstart", controller.handleTouchStart, { passive: true });
    area.addEventListener("touchmove", controller.handleTouchMove, { passive: false });
    area.addEventListener("touchend", onTouchEnd, { passive: true });
    area.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      controller.dispose();
      area.removeEventListener("touchstart", controller.handleTouchStart);
      area.removeEventListener("touchmove", controller.handleTouchMove);
      area.removeEventListener("touchend", onTouchEnd);
      area.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [controller, enabled]);

  return (
    <SwipeRowContext.Provider value={controller}>
      <div ref={areaRef} className={cn("flex min-h-0 flex-1 flex-col", className)}>
        {children}
      </div>
    </SwipeRowContext.Provider>
  );
}

/** Closes whichever row in the list is currently swiped open or active, if any. */
export function useCloseOpenSwipeRow(): () => void {
  return useSwipeController().closeAll;
}

/**
 * Compact-viewport swipe wrapper around a single thread row:
 * - Always keeps its wrapper mounted on compact viewports so toggling `disabled`
 *   (rename or long-press sheet) never remounts children.
 * - Never sets `data-no-sidebar-swipe` at rest, so leftward swipes on resting
 *   rows pass straight through to bb's sidebar drawer.
 * - Animates `transform` and `opacity` only (never `width`), updating DOM
 *   transforms directly during drags so React renders only on phase changes.
 */
export function SwipeableThreadRow({
  threadId,
  disabled = false,
  actions,
  children,
}: {
  threadId: string;
  disabled?: boolean;
  /** Ordered left → right; index 0 is the full-swipe primary action. */
  actions: readonly SwipeAction[];
  children?: ReactNode;
}) {
  const controller = useSwipeController();
  const [visual, setVisual] = useState<SwipeVisualState>(RESTING_VISUAL);
  const rowRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const trayRef = useRef<HTMLDivElement>(null);
  const armedBadgeRef = useRef<HTMLDivElement>(null);
  const offsetRef = useRef(0);
  const revealWidthRef = useRef(actions.length * SWIPE_TILE_WIDTH_PX);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const latestRef = useRef({ actions, disabled });
  useLayoutEffect(() => {
    latestRef.current = { actions, disabled };
    revealWidthRef.current = actions.length * SWIPE_TILE_WIDTH_PX;
  });

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const applyTransforms = useCallback((offset: number, revealWidth: number) => {
    offsetRef.current = offset;
    revealWidthRef.current = revealWidth;
    if (contentRef.current !== null) {
      contentRef.current.style.transform = `translate3d(${offset}px, 0, 0)`;
    }
    if (trayRef.current !== null) {
      const trayShift = Math.max(0, offset - revealWidth);
      trayRef.current.style.transform = `translate3d(${trayShift}px, 0, 0)`;
    }
    if (armedBadgeRef.current !== null) {
      const badgeX = Math.max(12, offset - SWIPE_TILE_WIDTH_PX - 12);
      armedBadgeRef.current.style.transform = `translate3d(${badgeX}px, 0, 0)`;
    }
  }, []);

  const clearTransforms = useCallback(() => {
    offsetRef.current = 0;
    if (contentRef.current !== null) contentRef.current.style.transform = "";
    if (trayRef.current !== null) trayRef.current.style.transform = "";
    if (armedBadgeRef.current !== null) armedBadgeRef.current.style.transform = "";
  }, []);

  useEffect(() => {
    const registration: RegisteredSwipeRow = {
      threadId,
      getRowElement: () => rowRef.current,
      getActions: () => latestRef.current.actions,
      isDisabled: () => latestRef.current.disabled,
      getOffset: () => offsetRef.current,
      applyOffset: (offset, revealWidth) => {
        clearSettleTimer();
        applyTransforms(offset, revealWidth);
      },
      setDragging: (armed) => {
        const nextPhase: SwipeRowPhase = armed ? "armed" : "dragging";
        setVisual((current) =>
          current.phase === nextPhase && !current.animating
            ? current
            : { phase: nextPhase, animating: false },
        );
      },
      settleTo: (targetOffset, revealWidth) => {
        if (offsetRef.current === targetOffset && targetOffset === 0) {
          // If already animating closed, let the transition finish cleanly.
          if (settleTimerRef.current !== null) return;
          clearTransforms();
          setVisual((current) =>
            current.phase === "closed" && !current.animating ? current : RESTING_VISUAL,
          );
          return;
        }
        clearSettleTimer();
        applyTransforms(targetOffset, revealWidth);
        const nextPhase: SwipeRowPhase = targetOffset > 0 ? "open" : "closed";
        setVisual({ phase: nextPhase, animating: true });
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          if (targetOffset === 0) clearTransforms();
          setVisual((current) =>
            current.phase === "dragging" || current.phase === "armed"
              ? current
              : { phase: nextPhase, animating: false },
          );
        }, SWIPE_SETTLE_MS);
      },
      resetImmediate: () => {
        clearSettleTimer();
        clearTransforms();
        setVisual(RESTING_VISUAL);
      },
    };
    const unregister = controller.register(registration);
    return () => {
      clearSettleTimer();
      unregister();
    };
  }, [controller, threadId, applyTransforms, clearTransforms, clearSettleTimer]);

  // Reset immediately if swipe disables mid-gesture (rename or long-press sheet opens).
  useEffect(() => {
    if (disabled) controller.resetRow(threadId);
  }, [controller, disabled, threadId]);

  const showSurface = visual.phase !== "closed" || visual.animating;
  const isClaimed = visual.phase !== "closed";
  const isArmed = visual.phase === "armed";
  const revealWidth = actions.length * SWIPE_TILE_WIDTH_PX;
  const activateAction = useCallback(
    (action: SwipeAction) => {
      controller.closeRow(threadId);
      action.onAction();
    },
    [controller, threadId],
  );

  // Sync transforms onto newly mounted tray/armed-badge elements before paint
  // without reading offsetRef during render.
  useLayoutEffect(() => {
    if (showSurface || isArmed) {
      applyTransforms(offsetRef.current, revealWidthRef.current);
    }
  }, [showSurface, isArmed, applyTransforms]);

  return (
    <div
      ref={rowRef}
      data-gtd-swipe-row={threadId}
      data-gtd-swipe-state={visual.phase}
      data-no-sidebar-swipe={isClaimed ? "" : undefined}
      className="gtd-swipe-row relative overflow-hidden rounded-xl"
    >
      {showSurface && actions.length > 0 ? (
        <SwipeActionTray
          actions={actions}
          revealWidth={revealWidth}
          armed={visual.phase === "armed"}
          animating={visual.animating}
          trayRef={trayRef}
          armedBadgeRef={armedBadgeRef}
          onActivate={activateAction}
        />
      ) : null}
      <div
        ref={contentRef}
        data-gtd-swipe-content=""
        data-gtd-swipe-animating={visual.animating ? "true" : undefined}
        className={cn("gtd-swipe-content relative", showSurface && "gtd-swipe-content-active")}
      >
        {children}
      </div>
    </div>
  );
}

function SwipeActionTray({
  actions,
  revealWidth,
  armed,
  animating,
  trayRef,
  armedBadgeRef,
  onActivate,
}: {
  actions: readonly SwipeAction[];
  revealWidth: number;
  armed: boolean;
  animating: boolean;
  trayRef: RefObject<HTMLDivElement | null>;
  armedBadgeRef: RefObject<HTMLDivElement | null>;
  onActivate: (action: SwipeAction) => void;
}) {
  const primary = actions[0]!;
  return (
    <div
      data-gtd-swipe-actions="right"
      data-gtd-swipe-armed={armed ? "true" : undefined}
      className={cn("absolute inset-0 overflow-hidden rounded-xl", TONE_CLASS[primary.tone])}
    >
      <div
        ref={trayRef}
        data-gtd-swipe-animating={animating ? "true" : undefined}
        className={cn(
          "gtd-swipe-tray absolute inset-y-0 left-0 flex",
          armed && "pointer-events-none opacity-0",
        )}
        style={{ width: `${revealWidth}px` }}
      >
        {actions.map((action) => (
          <SwipeActionButton
            key={action.id}
            action={action}
            armed={false}
            onActivate={() => onActivate(action)}
          />
        ))}
      </div>
      {armed ? (
        <div
          ref={armedBadgeRef}
          aria-hidden
          className="pointer-events-none absolute inset-y-0 left-0 flex items-center"
          style={{ width: `${SWIPE_TILE_WIDTH_PX}px` }}
        >
          <span className="flex w-full flex-col items-center justify-center gap-0.5 text-2xs font-medium leading-none select-none">
            <Icon name={primary.icon} className="size-3.5 shrink-0" aria-hidden />
            <span className="whitespace-nowrap">{primary.label}</span>
          </span>
        </div>
      ) : null}
    </div>
  );
}

function SwipeActionButton({
  action,
  armed,
  onActivate,
}: {
  action: SwipeAction;
  armed: boolean;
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
        "gtd-swipe-action-btn flex h-full min-h-11 shrink-0 items-center justify-center px-1.5 text-2xs font-medium leading-none select-none",
        TONE_CLASS[action.tone],
      )}
      style={{ width: `${SWIPE_TILE_WIDTH_PX}px` }}
    >
      <span className="flex flex-col items-center justify-center gap-0.5">
        <Icon name={action.icon} className="size-3.5 shrink-0" aria-hidden />
        <span className="whitespace-nowrap">{action.label}</span>
      </span>
    </button>
  );
}
