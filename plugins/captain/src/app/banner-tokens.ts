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
