/**
 * Windows a list of fixed-height items: past 50, only those near the view mount.
 *
 * The list does not own its scrolling. In bb's sidebar, bb scrolls the
 * sidebar body around the plugin's content, so the window follows whichever
 * ancestor scrolls, found once by its computed overflow (a style read, no
 * layout). Sizes are fixed per item kind, so nothing is measured; the
 * scroller's height and the list's offset in it are read in ResizeObserver
 * callbacks and scroll events, when layout is already clean.
 */
import { useEffect, useLayoutEffect, useMemo, useState } from "react";

/** Below this many items every item mounts. */
export const WINDOW_AFTER = 50;
/** Items mounted past each edge of the viewport: about 700 px of rows. */
export const OVERSCAN = 12;
/** The window moves in steps of this many pixels, well inside its overscan. */
const STEP = 64;

/**
 * The nearest ancestor that scrolls vertically: bb's sidebar body, or the
 * page's column. Looked up directly rather than cached in a WeakMap so layout
 * or drawer transitions that change an ancestor's overflow stay accurate.
 */
export function scrollParent(element: HTMLElement): HTMLElement | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if (overflow === "auto" || overflow === "scroll" || overflow === "overlay") return at;
  }
  return null;
}

/**
 * Where the list starts inside its scroller, kept current from ResizeObserver
 * callbacks on the list, scroller, parent wrappers, and preceding siblings:
 * they run after layout, so the reads there force none.
 */
function useScrollMargin(list: HTMLElement | null, scroller: HTMLElement | null): number {
  const [margin, setMargin] = useState(0);
  useEffect(() => {
    if (!list || !scroller || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      const top =
        list.getBoundingClientRect().top -
        scroller.getBoundingClientRect().top +
        scroller.scrollTop;
      setMargin(Math.max(0, Math.round(top)));
    };
    const observer = new ResizeObserver(measure);
    const observed = new Set<Element>();
    const watch = (el: Element | null) => {
      if (el && !observed.has(el)) {
        observed.add(el);
        observer.observe(el);
      }
    };
    watch(list);
    watch(scroller);
    for (let at: HTMLElement | null = list; at && at !== scroller; at = at.parentElement) {
      watch(at.parentElement);
      for (let prev = at.previousElementSibling; prev; prev = prev.previousElementSibling) {
        watch(prev);
      }
    }
    return () => observer.disconnect();
  }, [list, scroller]);
  return margin;
}

/** How far the scroller has scrolled, in whole steps, and its height. */
function useView(scroller: HTMLElement | null, starts: readonly number[], initialHeight: number) {
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(initialHeight);
  useLayoutEffect(() => {
    if (!scroller) return;
    const read = () => setTop(Math.floor(scroller.scrollTop / STEP) * STEP);
    // An already-scrolled list draws the part it shows first, and one whose rows changed the part
    // it shows now: a shorter list moves the scroll, which would tell only after a frame of nothing.
    read();
    scroller.addEventListener("scroll", read, { passive: true });
    return () => scroller.removeEventListener("scroll", read);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- new rows can move the scroll.
  }, [scroller, starts]);
  useEffect(() => {
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const box = entries.at(-1)?.contentRect;
      if (box) setHeight(Math.round(box.height));
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scroller]);
  return { top, height };
}

/** The last item that starts at or above `px`. `starts` ends with the list's own height. */
function itemAt(starts: readonly number[], px: number): number {
  let low = 0;
  let high = Math.max(0, starts.length - 2);
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= px) low = middle;
    else high = middle - 1;
  }
  return low;
}

/** `start` is from the list's own top. */
export type WindowItem = { index: number; key: string; start: number; size: number };

export type ListWindow = {
  /** Null while every item mounts in flow. */
  items: WindowItem[] | null;
  total: number;
  /** Where the list starts inside its scroller. */
  margin: number;
};

export function useListWindow({
  count,
  sizeOf,
  keyOf,
  list,
  scroller: explicitScroller = null,
  initialHeight = 800,
}: {
  count: number;
  /** Keep its identity until a size changes. */
  sizeOf: (index: number) => number;
  keyOf: (index: number) => string;
  /** The list's own element, from a callback ref; the window follows its scrolling ancestor. */
  list: HTMLElement | null;
  /** Explicit scrolling ancestor when known; otherwise resolved from `list`. */
  scroller?: HTMLElement | null;
  initialHeight?: number;
}): ListWindow {
  const windowed = count > WINDOW_AFTER;
  const scroller = windowed && list ? (explicitScroller ?? scrollParent(list)) : null;
  const margin = useScrollMargin(windowed ? list : null, scroller);
  const starts = useMemo(() => {
    const edges = [0];
    if (windowed)
      for (let index = 0; index < count; index++) edges.push(edges[index]! + sizeOf(index));
    return edges;
  }, [windowed, count, sizeOf]);
  const { top, height } = useView(scroller, starts, initialHeight);
  if (!windowed) return { items: null, total: 0, margin: 0 };
  const first = Math.max(0, itemAt(starts, top - margin) - OVERSCAN);
  const last = Math.min(count - 1, itemAt(starts, top - margin + height + STEP) + OVERSCAN);
  const items: WindowItem[] = [];
  for (let index = first; index <= last; index++) {
    const start = starts[index]!;
    items.push({ index, key: keyOf(index), start, size: starts[index + 1]! - start });
  }
  return { items, total: starts[count]!, margin };
}
