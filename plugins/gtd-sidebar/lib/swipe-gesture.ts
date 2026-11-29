/**
 * Pure one-side (rightward) touch-swipe state machine for compact thread rows.
 *
 * All row actions open with a rightward swipe (`offset > 0`), and a full
 * rightward swipe triggers the primary action (index 0: Archive, or Pin on
 * long-lived Captains). A leftward drag on a closed row is immediately rejected
 * without claiming the gesture, so bb's sidebar drawer dismiss always receives
 * leftward swipes from any resting row.
 */

/** Minimum finger movement before committing to horizontal vs vertical. */
export const SWIPE_LOCK_DISTANCE_PX = 10;

/**
 * Horizontal dominance ratio: `|dx| > |dy| * ratio` locks horizontal; anything
 * steeper hands off to vertical scrolling.
 */
export const SWIPE_HORIZONTAL_LOCK_RATIO = 1.2;

/** Fixed width of each revealed action tile (meets 44px touch-target minimum). */
export const SWIPE_TILE_WIDTH_PX = 64;

/**
 * Hysteresis below the full-swipe threshold before un-arming, so small finger
 * jitter on the boundary never buzzes haptics repeatedly.
 */
export const FULL_SWIPE_HYSTERESIS_PX = 12;

/** Horizontal release velocity (px/ms) that snaps a short flick open or closed. */
export const SWIPE_OPEN_VELOCITY_PX_PER_MS = 0.35;

/** Fraction of the reveal width past which a slow drag snaps open. */
export const SWIPE_OPEN_RATIO = 0.45;

export interface SwipeGeometry {
  /** Total width of the row in CSS pixels. */
  rowWidth: number;
  /** Number of actions in the rightward tray (0..3). */
  actionCount: number;
}

export interface SwipeBounds {
  revealWidth: number;
  fullThreshold: number;
  maxOffset: number;
}

/**
 * Computes reveal width, full-swipe threshold, and drag limit for a row.
 * Keeps at least 36px of clearance between reveal width and full-swipe trigger
 * so a normal half-swipe never accidentally fires the primary action.
 */
export function computeSwipeBounds({ rowWidth, actionCount }: SwipeGeometry): SwipeBounds {
  if (actionCount <= 0) {
    return { revealWidth: 0, fullThreshold: Number.POSITIVE_INFINITY, maxOffset: 0 };
  }
  const safeWidth = Math.max(rowWidth, 240);
  const revealWidth = actionCount * SWIPE_TILE_WIDTH_PX;
  const fullThreshold = Math.round(
    Math.max(revealWidth + 36, Math.min(safeWidth * 0.7, revealWidth + 64)),
  );
  const maxOffset = Math.min(safeWidth, Math.max(fullThreshold + 48, Math.round(safeWidth * 0.88)));
  return { revealWidth, fullThreshold, maxOffset };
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
  | { kind: "vertical" }
  | { kind: "rejected" }
  | {
      kind: "horizontal";
      startX: number;
      startOffset: number;
      offset: number;
      lastX: number;
      lastTimeMs: number;
      velocityX: number;
      armed: boolean;
      bounds: SwipeBounds;
    };

export interface SwipeMoveResult {
  state: SwipeDragState;
  /** True on the exact move step where the swipe crosses the full-swipe threshold. */
  crossedThreshold: boolean;
}

export type SwipeReleaseOutcome =
  | { kind: "none" }
  | { kind: "close" }
  | { kind: "open"; offset: number }
  | { kind: "trigger" };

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
  if (rawOffset <= 0 || bounds.revealWidth === 0) return 0;
  return dampBeyond(rawOffset, bounds.fullThreshold, bounds.maxOffset);
}

function nextArmed(offset: number, previous: boolean, bounds: SwipeBounds): boolean {
  if (bounds.revealWidth === 0) return false;
  if (previous) return offset >= bounds.fullThreshold - FULL_SWIPE_HYSTERESIS_PX;
  return offset >= bounds.fullThreshold;
}

/**
 * Advances a swipe drag by one pointer sample. `getBounds` is invoked at most
 * once — at the exact moment a horizontal swipe locks — so vertical scrolls,
 * rejected leftward drags, and idle moves perform zero layout reads.
 */
export function moveSwipeDrag(
  state: SwipeDragState,
  x: number,
  y: number,
  timeMs: number,
  getBounds: () => SwipeBounds,
): SwipeMoveResult {
  if (state.kind === "vertical" || state.kind === "rejected") {
    return { state, crossedThreshold: false };
  }

  if (state.kind === "pending") {
    const dx = x - state.startX;
    const dy = y - state.startY;
    if (Math.hypot(dx, dy) < SWIPE_LOCK_DISTANCE_PX) {
      return { state, crossedThreshold: false };
    }
    if (Math.abs(dx) <= Math.abs(dy) * SWIPE_HORIZONTAL_LOCK_RATIO) {
      return { state: { kind: "vertical" }, crossedThreshold: false };
    }
    // Never claim a leftward drag on a closed row: bb's sidebar drawer owns it.
    if (state.startOffset <= 0 && dx < 0) {
      return { state: { kind: "rejected" }, crossedThreshold: false };
    }
    const bounds = getBounds();
    if (bounds.revealWidth === 0) {
      return { state: { kind: "rejected" }, crossedThreshold: false };
    }
    // Subtract the lock slop along the drag direction so the row glides from 0
    // instead of jumping by 10px on the first horizontal frame.
    const adjustedStartX = state.startX + Math.sign(dx) * SWIPE_LOCK_DISTANCE_PX;
    const offset = clampSwipeOffset(state.startOffset + (x - adjustedStartX), bounds);
    const armed = nextArmed(offset, false, bounds);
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
        armed,
        bounds,
      },
      crossedThreshold: armed,
    };
  }

  const offset = clampSwipeOffset(state.startOffset + (x - state.startX), state.bounds);
  const armed = nextArmed(offset, state.armed, state.bounds);
  const elapsed = timeMs - state.lastTimeMs;
  const velocityX = elapsed > 0 ? (x - state.lastX) / elapsed : state.velocityX;
  return {
    state: {
      ...state,
      offset,
      lastX: x,
      lastTimeMs: timeMs,
      velocityX,
      armed,
    },
    crossedThreshold: armed && !state.armed,
  };
}

export function endSwipeDrag(state: SwipeDragState, cancelled = false): SwipeReleaseOutcome {
  if (state.kind !== "horizontal") return { kind: "none" };
  if (cancelled) return { kind: "close" };
  if (state.armed) return { kind: "trigger" };
  const { offset, velocityX, bounds } = state;
  if (offset > 0 && bounds.revealWidth > 0) {
    const flickClose = velocityX <= -SWIPE_OPEN_VELOCITY_PX_PER_MS;
    const flickOpen = velocityX >= SWIPE_OPEN_VELOCITY_PX_PER_MS;
    if (!flickClose && (offset >= bounds.revealWidth * SWIPE_OPEN_RATIO || flickOpen)) {
      return { kind: "open", offset: bounds.revealWidth };
    }
  }
  return { kind: "close" };
}
