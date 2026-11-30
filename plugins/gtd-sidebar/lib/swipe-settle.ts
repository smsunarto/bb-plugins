import { SWIPE_TILE_WIDTH_PX } from "./swipe-gesture";

/**
 * The settle slide in app.css: `transform 220ms cubic-bezier(0.32, 0.72, 0, 1)`
 * on `.gtd-swipe-content[data-gtd-swipe-animating]`. Keep the two in step.
 */
export const SWIPE_SETTLE_SLIDE_MS = 220;
const SETTLE_CURVE = [0.32, 0.72, 0, 1] as const;
/** Settle slide duration plus a small margin, when the settle's end values apply. */
export const SWIPE_SETTLE_MS = 250;
/** The label fade in app.css: `[data-gtd-swipe-label-fade]`. */
export const SWIPE_LABEL_FADE_MS = 100;

/** Minimum uncovered width before a tile's label fades in (prevents mid-drag clipping). */
const TILE_LABEL_FADE_START_PX = 52;
const TILE_LABEL_FADE_END_PX = 62;

/** Label opacity for the tile at `index` when the row sits at `offset`. */
export function tileLabelOpacity(index: number, offset: number, revealWidth: number): number {
  const uncovered =
    offset >= revealWidth ? SWIPE_TILE_WIDTH_PX : offset - index * SWIPE_TILE_WIDTH_PX;
  if (uncovered <= TILE_LABEL_FADE_START_PX) return 0;
  if (uncovered >= TILE_LABEL_FADE_END_PX) return 1;
  const opacity =
    (uncovered - TILE_LABEL_FADE_START_PX) / (TILE_LABEL_FADE_END_PX - TILE_LABEL_FADE_START_PX);
  return Math.round(opacity * 100) / 100;
}

/**
 * How long after a settle starts the tile at `index` is uncovered enough for
 * its whole label, as the row slides from `from` to `to` on the settle curve.
 * 0 when it already is; null when the slide never uncovers it.
 */
export function labelRevealDelayMs(
  index: number,
  from: number,
  to: number,
  revealWidth: number,
): number | null {
  const uncoveredAt = Math.min(index * SWIPE_TILE_WIDTH_PX + TILE_LABEL_FADE_END_PX, revealWidth);
  if (from >= uncoveredAt) return 0;
  if (to < uncoveredAt) return null;
  return Math.ceil(settleTimeAt((uncoveredAt - from) / (to - from)));
}

/** Milliseconds into the settle slide when it has covered `progress` (0–1) of its distance. */
function settleTimeAt(progress: number): number {
  const [x1, y1, x2, y2] = SETTLE_CURVE;
  // The curve's y is monotonic, so bisect its parameter for `progress`.
  let lo = 0;
  let hi = 1;
  for (let step = 0; step < 24; step++) {
    const mid = (lo + hi) / 2;
    if (bezier(y1, y2, mid) < progress) lo = mid;
    else hi = mid;
  }
  return bezier(x1, x2, hi) * SWIPE_SETTLE_SLIDE_MS;
}

function bezier(p1: number, p2: number, t: number): number {
  const u = 1 - t;
  return 3 * u * u * t * p1 + 3 * u * t * t * p2 + t * t * t;
}
