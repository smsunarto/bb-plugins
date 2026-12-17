/** Shared layout/touch-target tokens and small UI hooks used by banner and ship-ask components. */
import { useLayoutEffect, useRef, type RefObject } from "react";

/** Every control a phone user taps gets a 44px target. */
export const TAP =
  "max-md:min-h-11 max-md:min-w-11 pointer-coarse:min-h-11 pointer-coarse:min-w-11";

/** A phone or touch screen row gets 44px height, Apple's minimum. */
export const TOUCH_ROW = "max-md:min-h-11 pointer-coarse:min-h-11";

/** High-contrast primary banner button fill and visible focus ring. */
export const BANNER_PRIMARY =
  "bg-(--foreground) text-background focus-visible:outline-2 focus-visible:outline-offset-1! focus-visible:outline-(--foreground) focus-visible:outline-solid";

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

/**
 * A More/Less disclosure under text it opens: plain ink with its chevron,
 * starting where the text starts. Pair it with TAP, `surface.bannerHover`
 * (hover lightens) and TEXT_ACTION_PRESS (press dims, never fills), on a
 * `CompactButton` of variant `plain`, whose ink turns foreground while open.
 * Each call site sets its weight.
 */
export const DISCLOSURE_TOGGLE = "-ml-1.5 h-6 gap-1 self-start px-1.5 text-xs [&[hidden]]:hidden";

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
