/** Bubbles from a panel as its fold starts, with the fold's timing. */
export const DISCLOSURE_START_EVENT = "sidebar-disclosure-start";

export interface DisclosureTiming {
  /** Milliseconds. */
  duration: number;
  easing: string;
}

/**
 * Linear's fold, measured from its sidebar (BBP-310): one exponential
 * ease-out (time constant about 37ms) drives a panel's height and its fade
 * together, the same way open and closed, landing at 170ms. `linear()` holds
 * the sampled curve; where it can't be parsed, a cubic-bezier close to it
 * stands in.
 */
const FOLD_CURVE =
  "linear(0, 0.28, 0.482, 0.628, 0.734, 0.811, 0.866, 0.906, 0.935, 0.956, 0.971, 0.982, 0.99, 0.996, 1)";
const FOLD_CURVE_FALLBACK = "cubic-bezier(0.215, 0.61, 0.355, 1)";

/**
 * Linear's fold, and the fallback when a theme's timing does not animate.
 * WAAPI throws on an easing it can't parse, so the curve is checked once.
 */
export const DEFAULT_DISCLOSURE_TIMING: DisclosureTiming = {
  duration: 170,
  easing:
    typeof CSS !== "undefined" && CSS.supports("transition-timing-function", FOLD_CURVE)
      ? FOLD_CURVE
      : FOLD_CURVE_FALLBACK,
};

/** A CSS `<time>` in milliseconds, or null when the value is not one. */
function parseTime(value: string): number | null {
  const match = /^(\d*\.?\d+)(ms|s)$/.exec(value.trim());
  if (!match) return null;
  const amount = Number.parseFloat(match[1]!);
  return match[2] === "s" ? amount * 1000 : amount;
}

/**
 * The fold timing the theme sets where `element` sits: bb Monokai's
 * `--monokai-disclosure-duration` and `--monokai-disclosure-ease`. Another
 * theme or an unset variable, and a duration that is not a CSS time, fall
 * back to Linear's 170ms curve. The easing is passed through as written:
 * sliding-disclosure.tsx falls back when Web Animations rejects it. Reads
 * computed style, so call it when a fold starts, not on every render.
 */
export function disclosureTiming(element: Element | null): DisclosureTiming {
  if (!element) return DEFAULT_DISCLOSURE_TIMING;
  const style = getComputedStyle(element);
  const duration = parseTime(style.getPropertyValue("--monokai-disclosure-duration"));
  const easing = style.getPropertyValue("--monokai-disclosure-ease").replace(/\s+/g, " ").trim();
  return {
    duration: duration ?? DEFAULT_DISCLOSURE_TIMING.duration,
    easing: easing || DEFAULT_DISCLOSURE_TIMING.easing,
  };
}
