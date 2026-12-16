import type { KeyboardEvent } from "react";

/**
 * Runs `handle` for Escape and keeps the key from reaching bb, whose page-level Escape
 * closes the whole Agent Instructions page. bb's own inline editors stop it the same way.
 */
export function claimEscape(event: KeyboardEvent, handle: () => void): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  handle();
}

/** Raises a control the plugin sizes itself to a 44px phone touch target. */
export const TOUCH_TARGET = "max-md:min-h-11 pointer-coarse:min-h-11";
