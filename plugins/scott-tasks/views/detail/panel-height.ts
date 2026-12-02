import { type RefObject, useEffect } from "react";

/** The height of the panel the task page scrolls in, set on the page as a CSS length. */
export const PANEL_HEIGHT_VAR = "--tasks-panel-height";

/**
 * Keeps `PANEL_HEIGHT_VAR` on the page element equal to the height of the nearest scrolling
 * ancestor (the Tasks page or a thread's side panel), from a ResizeObserver, so CSS can size the
 * pinned composer against it. Writes the style directly; nothing re-renders.
 */
export function usePanelHeightVar(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const page = ref.current;
    if (!page || typeof ResizeObserver === "undefined") return;
    let scroller = page.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!scroller) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry) page.style.setProperty(PANEL_HEIGHT_VAR, `${entry.contentRect.height}px`);
    });
    observer.observe(scroller);
    return () => {
      observer.disconnect();
      page.style.removeProperty(PANEL_HEIGHT_VAR);
    };
  }, [ref]);
}
