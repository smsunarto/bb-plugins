/** Shared layout/touch-target tokens and small UI hooks used by banner and ship-ask components. */
import { useLayoutEffect, useRef, type RefObject } from "react";

/** Every control a phone user taps gets a 44px target. */
export const TAP =
  "max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/**
 * Undoes `TAP`'s box on a control drawn smaller than 44px, such as a button inside a row: the kit
 * already spreads a button's touch area to 44px around it.
 */
export const SMALL_BOX =
  "max-md:min-h-0 max-md:min-w-0 pointer-coarse:min-h-0 pointer-coarse:min-w-0";

/**
 * A 44px touch target for the link that starts an opened row's 20px facts line. The control above
 * ends where the line starts, so the target hangs from the line's top, and a short link's grows to
 * the left, into the row's indent. The line needs `LINK_ROOM` under it.
 */
export const LINK_REACH =
  "relative h-5 max-md:after:absolute max-md:after:top-0 max-md:after:-right-1 max-md:after:h-11 max-md:after:w-[calc(100%+0.5rem)] max-md:after:min-w-11 pointer-coarse:after:absolute pointer-coarse:after:top-0 pointer-coarse:after:-right-1 pointer-coarse:after:h-11 pointer-coarse:after:w-[calc(100%+0.5rem)] pointer-coarse:after:min-w-11";
/** With the row's own 12px gap, what is left of `LINK_REACH` under its line, clear of what follows. */
export const LINK_ROOM = "max-md:mb-3 pointer-coarse:mb-3";

/**
 * An opened item's buttons, in view at the end of the list however long its text is, but not in a
 * low window. Text that scrolls under them fades into them, in the 12px gap above.
 */
export const IN_VIEW =
  "sticky bottom-0 -mb-3.5 bg-popover pb-3.5 [@media(max-height:34rem)]:static before:pointer-events-none before:absolute before:inset-x-0 before:-top-3 before:h-3 before:bg-linear-to-b before:from-popover/0 before:to-popover";

/** A phone or touch screen row gets 44px height, Apple's minimum. */
export const TOUCH_ROW = "max-md:min-h-11 pointer-coarse:min-h-11";

/** High-contrast primary banner button fill and visible focus ring. */
export const BANNER_PRIMARY =
  "aria-disabled:cursor-default aria-disabled:bg-(--foreground)! bg-(--foreground) text-background focus-visible:outline-2 focus-visible:outline-offset-1! focus-visible:outline-(--foreground) focus-visible:outline-solid";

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

/**
 * Show a More/Less toggle only while `box` overflows or needs disclosure (`measure(node)`).
 * Runs in a ResizeObserver so `button.hidden` lands before paint; restores focus via
 * `onToggleGone` if the button hides while focused.
 */
export function useDisclosureToggle(
  box: RefObject<HTMLElement | null>,
  open: boolean,
  content: string,
  onToggleGone: () => void,
  measure: (node: HTMLElement) => boolean,
  onOpen?: (node: HTMLElement) => void,
): RefObject<HTMLButtonElement | null> {
  const toggle = useRef<HTMLButtonElement>(null);
  const callbacks = useRef({ measure, onOpen });
  useLayoutEffect(() => {
    callbacks.current = { measure, onOpen };
  });
  useLayoutEffect(() => {
    const node = box.current;
    const button = toggle.current;
    if (node === null || button === null) return;
    if (open) {
      callbacks.current.onOpen?.(node);
      return;
    }
    if (typeof ResizeObserver === "undefined") return;
    const sizes = new ResizeObserver(() => {
      const show = callbacks.current.measure(node);
      if (!show && button.contains(document.activeElement)) onToggleGone();
      button.hidden = !show;
    });
    sizes.observe(node);
    return () => sizes.disconnect();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- new content is measured afresh.
  }, [box, onToggleGone, open, content]);
  return toggle;
}

/** An item’s own words, or a plan’s. A table keeps its words whole and scrolls sideways, as bb lets it. */
export const PROSE =
  "min-w-0 text-sm leading-relaxed text-foreground wrap-anywhere [&_td]:wrap-break-word [&_th]:wrap-break-word";
