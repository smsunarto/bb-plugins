/**
 * Pure touch-swipe state machine for iOS-Mail-style row actions.
 *
 * A touch starts in `pending`, locks either to `vertical` (handing the gesture
 * back to native scroll) or to `horizontal` (owning the row's slide), tracks
 * crossing the full-swipe threshold with release hysteresis so haptic feedback
 * fires once per crossing, and resolves on release to `closed`, `open`, or a
 * full-swipe `trigger`.
 */

/** Minimum finger movement before committing to horizontal vs vertical. */
export const SWIPE_LOCK_DISTANCE_PX = 10;

/**
 * Horizontal dominance ratio: `|dx| > |dy| * ratio` locks horizontal; anything
 * steeper hands off to vertical scrolling.
 */
export const SWIPE_HORIZONTAL_LOCK_RATIO = 1.2;

/** Width of a single revealed leading action button (Mark read / unread). */
export const LEADING_ACTION_WIDTH_PX = 76;

/** Width of each trailing action button (Pin / Unpin, Archive). */
export const TRAILING_ACTION_WIDTH_PX = 72;

/**
 * Hysteresis below the full-swipe threshold before un-arming, so small finger
 * jitter on the boundary never buzzes haptics repeatedly.
 */
export const FULL_SWIPE_HYSTERESIS_PX = 12;

/** Horizontal release velocity (px/ms) that snaps a short flick open. */
export const SWIPE_OPEN_VELOCITY_PX_PER_MS = 0.35;

/** Fraction of the reveal width past which a slow drag snaps open. */
export const SWIPE_OPEN_RATIO = 0.45;

export type SwipeSide = "leading" | "trailing";

export interface SwipeGeometry {
  /** Total width of the row in CSS pixels. */
  rowWidth: number;
  /** Number of leading actions (0 or 1). */
  leadingCount: number;
  /** Number of trailing actions (0, 1, or 2). */
  trailingCount: number;
}

export interface SwipeBounds {
  leadingReveal: number;
  trailingReveal: number;
  leadingThreshold: number;
  trailingThreshold: number;
  maxLeading: number;
  maxTrailing: number;
}

/**
 * Computes reveal widths, full-swipe thresholds, and drag limits for a row.
 * Thresholds stay clear of the reveal width so a normal half-swipe never
 * accidentally triggers the primary action.
 */
export function computeSwipeBounds({
  rowWidth,
  leadingCount,
  trailingCount,
}: SwipeGeometry): SwipeBounds {
  const safeWidth = Math.max(rowWidth, 240);
  const leadingReveal = leadingCount * LEADING_ACTION_WIDTH_PX;
  const trailingReveal = trailingCount * TRAILING_ACTION_WIDTH_PX;
  const leadingThreshold =
    leadingCount === 0
      ? Number.POSITIVE_INFINITY
      : Math.round(Math.min(Math.max(safeWidth * 0.45, leadingReveal + 56), 184));
  const trailingThreshold =
    trailingCount === 0
      ? Number.POSITIVE_INFINITY
      : Math.round(Math.min(Math.max(safeWidth * 0.52, trailingReveal + 44), 220));
  return {
    leadingReveal,
    trailingReveal,
    leadingThreshold,
    trailingThreshold,
    maxLeading: leadingCount === 0 ? 0 : Math.min(safeWidth * 0.82, leadingThreshold + 72),
    maxTrailing: trailingCount === 0 ? 0 : Math.min(safeWidth * 0.82, trailingThreshold + 72),
  };
}

/** Smooth rubber-band damping past a soft limit. */
export function dampBeyond(distance: number, limit: number, ceiling: number): number {
  if (distance <= limit) return distance;
  const extra = distance - limit;
  const room = Math.max(0, ceiling - limit);
  if (room === 0) return limit;
  return limit + (extra * room) / (extra + room);
}

export type SwipeDragState =
  | {
      kind: "pending";
      startX: number;
      startY: number;
      startOffset: number;
      lastX: number;
      lastTimeMs: number;
    }
  | {
      kind: "vertical";
    }
  | {
      kind: "horizontal";
      startX: number;
      startOffset: number;
      offset: number;
      lastX: number;
      lastTimeMs: number;
      velocityX: number;
      armedSide: SwipeSide | null;
    };

export interface SwipeMoveResult {
  state: SwipeDragState;
  /** True on the exact move step where the swipe crosses a full-swipe threshold. */
  crossedThreshold: boolean;
}

export type SwipeReleaseOutcome =
  | { kind: "none" }
  | { kind: "close" }
  | { kind: "open"; side: SwipeSide; offset: number }
  | { kind: "trigger"; side: SwipeSide };

export function beginSwipeDrag(
  x: number,
  y: number,
  startOffset: number,
  timeMs: number,
): SwipeDragState {
  return {
    kind: "pending",
    startX: x,
    startY: y,
    startOffset,
    lastX: x,
    lastTimeMs: timeMs,
  };
}

function clampSwipeOffset(rawOffset: number, bounds: SwipeBounds): number {
  if (rawOffset > 0) {
    if (bounds.leadingReveal === 0) return 0;
    return dampBeyond(rawOffset, bounds.leadingThreshold, bounds.maxLeading);
  }
  if (rawOffset < 0) {
    if (bounds.trailingReveal === 0) return 0;
    return -dampBeyond(-rawOffset, bounds.trailingThreshold, bounds.maxTrailing);
  }
  return 0;
}

function nextArmedSide(
  offset: number,
  previous: SwipeSide | null,
  bounds: SwipeBounds,
): SwipeSide | null {
  if (offset > 0) {
    if (previous === "leading") {
      return offset >= bounds.leadingThreshold - FULL_SWIPE_HYSTERESIS_PX ? "leading" : null;
    }
    return offset >= bounds.leadingThreshold ? "leading" : null;
  }
  if (offset < 0) {
    const abs = -offset;
    if (previous === "trailing") {
      return abs >= bounds.trailingThreshold - FULL_SWIPE_HYSTERESIS_PX ? "trailing" : null;
    }
    return abs >= bounds.trailingThreshold ? "trailing" : null;
  }
  return null;
}

export function moveSwipeDrag(
  state: SwipeDragState,
  x: number,
  y: number,
  timeMs: number,
  bounds: SwipeBounds,
): SwipeMoveResult {
  if (state.kind === "vertical") return { state, crossedThreshold: false };

  if (state.kind === "pending") {
    const dx = x - state.startX;
    const dy = y - state.startY;
    if (Math.hypot(dx, dy) < SWIPE_LOCK_DISTANCE_PX) {
      return { state, crossedThreshold: false };
    }
    if (Math.abs(dx) <= Math.abs(dy) * SWIPE_HORIZONTAL_LOCK_RATIO) {
      return { state: { kind: "vertical" }, crossedThreshold: false };
    }
    // Lock horizontal. Subtract the lock slop along the drag direction so the
    // row moves smoothly from 0 instead of jumping by 10px on the first frame.
    const adjustedStartX = state.startX + Math.sign(dx) * SWIPE_LOCK_DISTANCE_PX;
    const offset = clampSwipeOffset(state.startOffset + (x - adjustedStartX), bounds);
    const armedSide = nextArmedSide(offset, null, bounds);
    const elapsed = timeMs - state.lastTimeMs;
    const velocityX = elapsed > 0 ? (x - state.lastX) / elapsed : 0;
    return {
      state: {
        kind: "horizontal",
        startX: adjustedStartX,
        startOffset: state.startOffset,
        offset,
        lastX: x,
        lastTimeMs: timeMs,
        velocityX,
        armedSide,
      },
      crossedThreshold: armedSide !== null,
    };
  }

  const offset = clampSwipeOffset(state.startOffset + (x - state.startX), bounds);
  const armedSide = nextArmedSide(offset, state.armedSide, bounds);
  const crossedThreshold = armedSide !== null && armedSide !== state.armedSide;
  const elapsed = timeMs - state.lastTimeMs;
  const velocityX = elapsed > 0 ? (x - state.lastX) / elapsed : state.velocityX;
  return {
    state: {
      ...state,
      offset,
      lastX: x,
      lastTimeMs: timeMs,
      velocityX,
      armedSide,
    },
    crossedThreshold,
  };
}

export function endSwipeDrag(
  state: SwipeDragState,
  bounds: SwipeBounds,
  cancelled = false,
): SwipeReleaseOutcome {
  if (state.kind !== "horizontal") return { kind: "none" };
  if (cancelled) return { kind: "close" };
  if (state.armedSide !== null) {
    return { kind: "trigger", side: state.armedSide };
  }
  const { offset, velocityX } = state;
  if (offset > 0 && bounds.leadingReveal > 0) {
    const flickClose = velocityX <= -SWIPE_OPEN_VELOCITY_PX_PER_MS;
    const flickOpen = velocityX >= SWIPE_OPEN_VELOCITY_PX_PER_MS;
    if (!flickClose && (offset >= bounds.leadingReveal * SWIPE_OPEN_RATIO || flickOpen)) {
      return { kind: "open", side: "leading", offset: bounds.leadingReveal };
    }
  }
  if (offset < 0 && bounds.trailingReveal > 0) {
    const flickClose = velocityX >= SWIPE_OPEN_VELOCITY_PX_PER_MS;
    const flickOpen = velocityX <= -SWIPE_OPEN_VELOCITY_PX_PER_MS;
    if (!flickClose && (-offset >= bounds.trailingReveal * SWIPE_OPEN_RATIO || flickOpen)) {
      return { kind: "open", side: "trailing", offset: -bounds.trailingReveal };
    }
  }
  return { kind: "close" };
}
