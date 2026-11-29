/**
 * Pure state machine and rubber-band curve for pull-to-refresh at the top of
 * the sidebar list.
 *
 * A pull only engages when the scroll container starts and stays at
 * `scrollTop <= 0` and the finger moves predominantly downward past a short
 * slop. Horizontal gestures (row swipes) and upward scrolls immediately hand
 * back control. Crossing `PULL_TRIGGER_PX` arms the refresh and signals a
 * single haptic tick (with release hysteresis so boundary jitter does not
 * repeat it).
 */

/** Minimum downward finger movement before engaging pull-to-refresh. */
export const PULL_START_SLOP_PX = 8;

/** Rubber-banded pull offset at which releasing triggers a refresh. */
export const PULL_TRIGGER_PX = 56;

/** Asymptotic maximum rubber-band offset, in CSS pixels. */
export const PULL_MAX_OFFSET_PX = 96;

/** Resting offset held while the refresh spinner is active. */
export const PULL_REFRESHING_OFFSET_PX = 48;

/** Hysteresis below `PULL_TRIGGER_PX` before un-arming. */
export const PULL_HYSTERESIS_PX = 8;

/** Vertical dominance ratio: `dy > |dx| * ratio` engages pull. */
export const PULL_VERTICAL_LOCK_RATIO = 1.2;

/** Rubber-band curve constant: hits `PULL_TRIGGER_PX` at ~119px finger travel. */
const RUBBER_BAND_CONSTANT_PX = 85;

/** Asymptotic rubber-band curve matching iOS overscroll resistance. */
export function rubberBandPull(rawDelta: number): number {
  if (rawDelta <= 0) return 0;
  return Math.min(
    PULL_MAX_OFFSET_PX,
    (rawDelta * PULL_MAX_OFFSET_PX) / (rawDelta + RUBBER_BAND_CONSTANT_PX),
  );
}

export type PullGestureState =
  | { kind: "idle" }
  | { kind: "rejected" }
  | { kind: "pending"; startX: number; startY: number }
  | { kind: "pulling"; startY: number; offset: number; armed: boolean }
  | { kind: "refreshing"; offset: number };

export interface PullMoveResult {
  state: PullGestureState;
  /** True on the exact move step where the pull crosses the trigger point. */
  crossedTrigger: boolean;
  /** True when an active pull was aborted mid-drag (e.g. scrollTop moved > 0). */
  aborted: boolean;
}

export type PullReleaseResult =
  | { kind: "none"; state: PullGestureState }
  | { kind: "reset"; state: PullGestureState }
  | { kind: "refresh"; state: PullGestureState };

/**
 * Starts tracking a potential pull if the list is idle and at `scrollTop <= 0`.
 * Never starts when the list is scrolled down.
 */
export function beginPull(
  current: PullGestureState,
  x: number,
  y: number,
  scrollTop: number,
): PullGestureState {
  if (current.kind === "refreshing") return current;
  if (scrollTop > 0) return { kind: "rejected" };
  return { kind: "pending", startX: x, startY: y };
}

export function movePull(
  state: PullGestureState,
  x: number,
  y: number,
  scrollTop: number,
): PullMoveResult {
  if (state.kind === "idle" || state.kind === "rejected" || state.kind === "refreshing") {
    return { state, crossedTrigger: false, aborted: false };
  }

  if (state.kind === "pending") {
    if (scrollTop > 0)
      return { state: { kind: "rejected" }, crossedTrigger: false, aborted: false };
    const dx = x - state.startX;
    const dy = y - state.startY;
    if (Math.hypot(dx, dy) < PULL_START_SLOP_PX) {
      return { state, crossedTrigger: false, aborted: false };
    }
    // Reject upward scrolls and horizontal swipes so native scroll and row
    // swipe actions take over with zero interference.
    if (dy <= 0 || dy <= Math.abs(dx) * PULL_VERTICAL_LOCK_RATIO) {
      return { state: { kind: "rejected" }, crossedTrigger: false, aborted: false };
    }
    const startY = state.startY + PULL_START_SLOP_PX;
    const offset = rubberBandPull(y - startY);
    const armed = offset >= PULL_TRIGGER_PX;
    return {
      state: { kind: "pulling", startY, offset, armed },
      crossedTrigger: armed,
      aborted: false,
    };
  }

  // Already pulling: if the container scrolls away from 0 mid-pull, abort and
  // signal the caller to settle cleanly back to 0.
  if (scrollTop > 0) {
    return { state: { kind: "idle" }, crossedTrigger: false, aborted: true };
  }
  const offset = rubberBandPull(y - state.startY);
  const armed = state.armed
    ? offset >= PULL_TRIGGER_PX - PULL_HYSTERESIS_PX
    : offset >= PULL_TRIGGER_PX;
  return {
    state: { ...state, offset, armed },
    crossedTrigger: armed && !state.armed,
    aborted: false,
  };
}

export function endPull(state: PullGestureState, cancelled = false): PullReleaseResult {
  if (state.kind === "refreshing") return { kind: "none", state };
  if (state.kind !== "pulling") return { kind: "none", state: { kind: "idle" } };
  if (!cancelled && state.armed) {
    return {
      kind: "refresh",
      state: { kind: "refreshing", offset: PULL_REFRESHING_OFFSET_PX },
    };
  }
  return { kind: "reset", state: { kind: "idle" } };
}
