// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/motion.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// FLIP: when rows or cards move (status change, reorder, regroup, a deletion closing the gap), they glide
// from where they were on screen to their new place instead of jumping. Where they were is read during
// render, just before React changes the DOM, so a change that lands mid-glide (a sync confirming a move),
// after a scroll or while a group folds starts from where the row really is instead of snapping back. Every list
// glides on the one slide both apps share (SLIDE_MS on the sidebar's curve, shared/motion.ts).
import { useLayoutEffect, useRef, type RefObject } from "react";
import { SLIDE_CSS, SLIDE_MS } from "../../shared/motion";

export const reduced = (): boolean => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

const movers = (root: HTMLElement) =>
  root.querySelectorAll<HTMLElement>("[data-task], [data-flip]");
const keyOf = (n: HTMLElement): string => n.dataset.task ?? n.dataset.flip!;

export function useFlip(root: RefObject<HTMLElement | null>): void {
  const glides = useRef(new WeakMap<HTMLElement, Animation>());
  const before = new Map<string, DOMRect>();
  if (root.current && !reduced())
    for (const n of movers(root.current)) before.set(keyOf(n), n.getBoundingClientRect());
  useLayoutEffect(() => {
    const el = root.current;
    if (!el || !before.size) return;
    // Every position is read before any glide starts: starting one between reads makes the next read lay the list
    // out again, once per row. A row that is off screen both before and after just moves, since nobody sees it.
    const moves: [HTMLElement, number, number][] = [];
    for (const n of movers(el)) {
      const was = before.get(keyOf(n));
      if (!was) continue;
      const r = n.getBoundingClientRect();
      if (r.height === 0) continue;
      const dx = was.left - r.left,
        dy = was.top - r.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      if (Math.max(was.bottom, r.bottom) < 0 || Math.min(was.top, r.top) > window.innerHeight)
        continue;
      const glide = glides.current.get(n);
      let ox = 0,
        oy = 0;
      if (glide && glide.playState !== "finished") {
        const t = new DOMMatrixReadOnly(getComputedStyle(n).transform);
        ox = t.m41;
        oy = t.m42;
      }
      moves.push([n, dx + ox, dy + oy]);
    }
    for (const [n, x, y] of moves) {
      glides.current.get(n)?.cancel();
      glides.current.set(
        n,
        n.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: "none" }], {
          duration: SLIDE_MS,
          easing: SLIDE_CSS,
        }),
      );
    }
  });
}
