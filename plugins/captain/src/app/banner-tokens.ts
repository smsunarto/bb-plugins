/** Shared layout/touch-target tokens used by both the banner and ship-ask components. */

/** Every control a phone user taps gets a 44px target. */
export const TAP = "pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** Scrollable strip with hidden native scrollbars. */
export const HORIZONTAL_SCROLL =
  "overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

/**
 * A visible keyboard outline for a plugin-drawn control that sets
 * `outline-none`. In Tailwind v4 `outline-none` sets the style to none, so a
 * bare `focus-visible:outline-1` draws nothing; the style must come back too.
 */
export const FOCUS_OUTLINE =
  "outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring focus-visible:outline-solid";

/**
 * Immediate pointer-down press feedback for banner text actions.
 * Keeps the no-glimmer guard and lighten-on-hover surface while giving an
 * instant response on mouse-down and touch (including Monokai's pointerdown
 * attribute before WebKit/Chromium promotes :active) and dropping transition
 * lag under prefers-reduced-motion.
 */
export const TEXT_ACTION_PRESS =
  "transition-[color,opacity,background-color] active:text-foreground active:opacity-75 active:duration-0 data-[monokai-pressed]:text-foreground data-[monokai-pressed]:opacity-75 data-[monokai-pressed]:duration-0 motion-reduce:transition-none";

/** Group-scoped twin of TEXT_ACTION_PRESS for text pills inside a button. */
export const GROUP_TEXT_ACTION_PRESS =
  "transition-[color,opacity,background-color] group-active:text-foreground group-active:opacity-75 group-active:duration-0 group-data-[monokai-pressed]:text-foreground group-data-[monokai-pressed]:opacity-75 group-data-[monokai-pressed]:duration-0 motion-reduce:transition-none";
