import { useCallback, useEffect, useRef, type MouseEvent } from "react";
import { isEarly, SETTLE_MS } from "./loading.tsx";

const ANSWERS = "[data-captain-answer], [data-captain-dismiss]";
const ROW = "[data-captain-item]";
/** How often the buttons are looked at. */
const LOOK_MS = 100;

/**
 * Drops a press on a button that answers or dismisses, when it was made within half a second of
 * the button coming to where it is: it was aimed at what stood there before. The buttons are looked
 * at ten times a second while `on`, so nothing here has to know what can move them, and once more
 * at each press. A press from the keyboard always counts. What the banner is first drawn with has
 * not moved, nor has what shows as the user comes back to the page.
 */
export function useMovedButtons(root: HTMLElement | null, on: boolean) {
  /** Where each button stands, and when it was first seen there. */
  const seen = useRef(new Map<Element, { place: string; at: number }>());
  /** When a button in a row was last pressed. */
  const pressed = useRef(new WeakMap<Element, number>());
  /** The next look is the first one, or the first since the page was hidden. */
  const first = useRef(true);
  const look = useCallback(() => {
    const now = performance.now();
    /** The answers of a row the user just opened, or its next step, are what the press was for. */
    const isAwaited = (button: Element) => {
      const row = button.closest(ROW);
      return (
        row?.matches("[data-open]") && now - (pressed.current.get(row) ?? -Infinity) < SETTLE_MS
      );
    };
    const last = seen.current;
    seen.current = new Map();
    for (const button of root?.querySelectorAll(ANSWERS) ?? []) {
      const { left, top, right, bottom } = button.getBoundingClientRect();
      // In a folded row, or a hidden pane: it is new when it shows again.
      if (left === right) continue;
      const place = [left, top, right, bottom].map(Math.round).join(" ");
      const was = last.get(button);
      const free = first.current || (was === undefined && isAwaited(button));
      const at = was?.place === place ? was.at : free ? -Infinity : now;
      seen.current.set(button, { place, at });
    }
    first.current = false;
  }, [root]);
  useEffect(() => {
    if (root === null) return;
    if (!on) {
      seen.current.clear();
      first.current = false;
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame = 0;
    // In a frame, where the page is laid out anyway.
    const next = () => {
      frame = requestAnimationFrame(() => {
        look();
        timer = setTimeout(next, LOOK_MS);
      });
    };
    const stop = () => {
      clearTimeout(timer);
      cancelAnimationFrame(frame);
    };
    const onVisibility = () => {
      stop();
      if (document.hidden) first.current = true;
      else next();
    };
    if (!document.hidden) next();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [root, on, look]);

  return (press: MouseEvent) => {
    const target = press.target as Element;
    const button = target.closest(ANSWERS);
    if (!on) return;
    if (button !== null) {
      look();
      if (isEarly(press, seen.current.get(button)?.at ?? -Infinity)) {
        press.preventDefault();
        press.stopPropagation();
        return;
      }
    }
    const row = target.closest("button") && target.closest(ROW);
    if (row) pressed.current.set(row, performance.now());
  };
}
