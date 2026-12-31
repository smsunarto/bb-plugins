// Class names controls and captions share.

/**
 * On a control's label inside a `relative` row: on compact or touch layouts its overlay makes
 * the whole row (switch, box or radio included) one target, so a row sized
 * to 44px is tapped as one. Clicking a label clicks its control.
 */
export const ROW_TARGET =
  "max-md:after:absolute max-md:after:inset-0 max-md:after:content-[''] pointer-coarse:after:absolute pointer-coarse:after:inset-0 pointer-coarse:after:content-['']";

export const FOCUS_RING = "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";

/** The small caption above a control. */
export const CAPTION = "text-xs leading-5 text-muted-foreground";

/** A caption that names a control or a group: one line, ending in "…" when it doesn't fit. */
export const CAPTION_LINE = `${CAPTION} block min-w-0 max-w-full truncate`;
