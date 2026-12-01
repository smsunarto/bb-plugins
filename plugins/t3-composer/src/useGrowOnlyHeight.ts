import { useLayoutEffect, type RefObject } from "react";
import {
  observedBorderBoxBlockSize,
  observeSharedResize,
} from "@bb-plugins/ui/lib/shared-resize-observer";

/**
 * The CSS min-height that holds a menu at `height`, capped by the typeahead's available height
 * (`useTypeaheadMenuMaxHeight`): a smaller window or a taller editor still shrinks the menu.
 */
export function heldMinHeight(height: number): string {
  return `min(${height}px, var(--promptbox-typeahead-max-height, ${height}px))`;
}

/**
 * Keeps an element at the tallest height it has reached until `resetKey` changes.
 *
 * The typeahead menu opens above the composer, so it grows and shrinks from its top edge: each
 * smaller result set moved the menu's header and every row. Held at its tallest, the menu only
 * grows within one open session, and shorter results leave space below the rows instead.
 * Heights come from resize entries, so nothing reads layout.
 */
export function useGrowOnlyHeight(
  ref: RefObject<HTMLElement | null>,
  resetKey: string | null,
): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    let tallest = 0;
    const stop = observeSharedResize(element, {
      read: (entry) => (entry ? observedBorderBoxBlockSize(entry) : undefined),
      write: (height) => {
        if (height === undefined || height <= tallest) return;
        tallest = height;
        element.style.minHeight = heldMinHeight(height);
      },
    });
    return () => {
      stop();
      element.style.minHeight = "";
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a new resetKey starts the hold over from the element's own height.
  }, [ref, resetKey]);
}
