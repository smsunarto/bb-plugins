import { useRef, type PointerEvent, type MouseEvent } from "react";
import { fields, modalOpen } from "./triage.ts";

type Drag = {
  id: number;
  x: number;
  y: number;
  time: number;
  last: number;
  sampleX: number;
  sampleTime: number;
  width: number;
  locked: boolean;
  side?: "left" | "right";
  key: string;
};
type Pointer = PointerEvent<HTMLElement>;
export function swipeBlocked(target: Element, root: HTMLElement) {
  if (
    !root.contains(target) ||
    target.closest(fields + ",[data-captain-steps],[data-captain-undo]") ||
    modalOpen(root)
  )
    return true;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (
      (el.matches("pre,code") || /auto|scroll/u.test(getComputedStyle(el).overflowX)) &&
      el.scrollWidth > el.clientWidth
    )
      return true;
  }
  return false;
}
export function useTriageSwipe(
  key: string,
  left: string,
  right: string,
  commit: (right: boolean) => void,
) {
  const panel = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLSpanElement>(null);
  const drag = useRef<Drag | null>(null);
  const suppress = useRef(false);

  function finish(e: Pointer, cancel = false) {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    if (!d.locked) return;
    suppress.current = true;
    if (pill.current) pill.current.hidden = true;
    const dx = e.clientX - d.x;
    const velocity =
      e.timeStamp - d.sampleTime > 80
        ? 0
        : (e.clientX - d.last) / Math.max(1, e.timeStamp - d.time);
    const accept =
      !cancel &&
      d.key === key &&
      !!key &&
      !modalOpen(e.currentTarget) &&
      (Math.abs(dx) >= d.width * 0.32 || Math.sign(dx) * velocity >= 0.5);
    if (panel.current) {
      const style = panel.current.style;
      style.transition =
        accept || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          ? "none"
          : "transform 260ms cubic-bezier(.2,1.35,.4,1), opacity 180ms";
      style.transform = style.opacity = "";
    }
    if (accept) commit(dx > 0);
  }
  return {
    panel,
    pill,
    handlers: {
      onPointerDown(e: Pointer) {
        suppress.current = false;
        if (!e.isPrimary) {
          if (drag.current) drag.current.key = "";
          return;
        }
        if (
          !key ||
          e.pointerType === "mouse" ||
          e.button !== 0 ||
          swipeBlocked(e.target as Element, e.currentTarget)
        )
          return;
        e.stopPropagation();
        drag.current = {
          id: e.pointerId,
          x: e.clientX,
          y: e.clientY,
          last: e.clientX,
          sampleX: e.clientX,
          sampleTime: e.timeStamp,
          time: e.timeStamp,
          width: e.currentTarget.clientWidth,
          locked: false,
          key,
        };
      },
      onPointerMove(e: Pointer) {
        const d = drag.current;
        if (!d || d.id !== e.pointerId || !panel.current || !pill.current) return;
        if (d.key !== key || !key) return finish(e, true);
        const dx = e.clientX - d.x,
          dy = e.clientY - d.y;
        if (!d.locked) {
          if (Math.abs(dy) > 10 && Math.abs(dx) <= 1.2 * Math.abs(dy)) {
            drag.current = null;
            return;
          }
          if (Math.abs(dx) <= 10 || Math.abs(dx) <= 1.2 * Math.abs(dy)) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          d.locked = true;
          panel.current.style.transition = "none";
          panel.current.getAnimations?.().forEach((a) => a.cancel());
        }
        // Retain the preceding sample through pointerup, which often repeats
        // the final move coordinate. A pause before release cancels the flick.
        if (e.timeStamp - d.time > 60) {
          d.last = d.sampleX;
          d.time = d.sampleTime;
        }
        d.sampleX = e.clientX;
        d.sampleTime = e.timeStamp;
        const style = panel.current.style;
        style.transform = `translate3d(${dx}px,0,0)`;
        style.opacity = String(1 - Math.min(0.35, (Math.abs(dx) / d.width) * 0.6));
        const side = dx > 0 ? "right" : "left";
        if (d.side === side) return;
        d.side = side;
        const label = pill.current;
        label.hidden = false;
        label.textContent = dx > 0 ? right : left;
        label.style.left = dx > 0 ? "12px" : "auto";
        label.style.right = dx > 0 ? "auto" : "12px";
      },
      onPointerUp: (e: Pointer) => finish(e),
      onPointerCancel: (e: Pointer) => finish(e, true),
      // Implicit touch capture moves from the child to the frame on lock.
      onLostPointerCapture: (e: Pointer) => {
        if (e.target === e.currentTarget) finish(e, true);
      },
      onClickCapture(e: MouseEvent) {
        if (suppress.current && e.detail) {
          e.preventDefault();
          e.stopPropagation();
          suppress.current = false;
        }
      },
    },
  };
}
