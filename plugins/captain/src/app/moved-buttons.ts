import { useCallback, useEffect, useRef, type MouseEvent } from "react";
import { usePageVisible } from "./banner-actions.tsx";
import { isEarly, SETTLE_MS } from "./loading.tsx";

export const ANSWERS = "[data-captain-answer], [data-captain-dismiss]";
const ROW = "[data-captain-item]";
/** What brings answers the user waits for: it opens a row, or goes to another guided step. */
const LEADS = "[data-captain-toggle], [data-captain-opens], [data-captain-steps] li button";
/** How often the buttons are looked at, and how often while none shows, as in a hidden pane. */
const LOOK_MS = 100;
const NONE_MS = 250;

/** Where a button stands, how far its list was scrolled then, and since when it is there. */
type Stand = { box: DOMRect; scroll: number; at: number };

/** Whether a button is where it was, or went along as the user scrolled its list `by`. */
function hasStayed(button: Element, { box: was }: Stand, now: DOMRect, by: number): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) < 0.6;
  const down = now.top - was.top;
  return (
    near(now.left, was.left) &&
    near(now.width, was.width) &&
    near(now.height, was.height) &&
    (near(down, 0) ||
      near(down, by) ||
      // An open row's answers stick to the list's end for a part of the way.
      (button.closest("[data-captain-answers]") !== null && down / by > 0 && down / by < 1))
  );
}

/**
 * Drops a press on a button that answers or dismisses, when it was made within half a second of
 * the button coming to where it is: it was aimed at what stood there before. The buttons are looked
 * at ten times a second while `on`, so nothing here has to know what can move them, and once more
 * at each press. The user's own scroll is no such move, and a press from the keyboard always
 * counts. What the banner is first drawn with has not moved, nor has what shows as the user comes
 * back to the page.
 */
export function useMovedButtons(root: HTMLElement | null, on: boolean) {
  const seen = useRef(new Map<Element, Stand>());
  /** The place of the list and the height of what is in it: while they stay, only the user scrolls. */
  const list = useRef("");
  /** When a press in a row led on, unless another button of it was pressed since. */
  const led = useRef(new WeakMap<Element, number>());
  /** The next look is the first one, or the first since the page was hidden. */
  const first = useRef(true);
  const visible = usePageVisible();
  const look = useCallback(() => {
    const now = performance.now();
    const isAwaited = (button: Element) => {
      const row = button.closest(ROW);
      return row?.matches("[data-open]") && now - (led.current.get(row) ?? -Infinity) < SETTLE_MS;
    };
    const last = seen.current;
    seen.current = new Map();
    // A hidden pane has no width, and nothing in it is read.
    const body = root?.offsetWidth ? root.querySelector("[data-captain-body]") : null;
    const { x, y, width, height } = body?.getBoundingClientRect() ?? new DOMRect();
    const before = list.current;
    list.current = [x, y, width, height, body?.scrollHeight].join(" ");
    for (const button of body ? root!.querySelectorAll(ANSWERS) : []) {
      const box = button.getBoundingClientRect();
      // In a folded row: it is new when it shows again.
      if (box.width === 0) continue;
      const scroll = body!.contains(button) ? body!.scrollTop : 0;
      const was = last.get(button);
      const by = was && before === list.current ? was.scroll - scroll : 0;
      const free = first.current || (was === undefined && isAwaited(button));
      const at = was && hasStayed(button, was, box, by) ? was.at : free ? -Infinity : now;
      seen.current.set(button, { box, scroll, at });
    }
    first.current = false;
  }, [root]);
  useEffect(() => {
    if (!visible) {
      first.current = true;
      return;
    }
    if (root === null) return;
    if (!on) {
      seen.current.clear();
      first.current = false;
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      look();
      timer = setTimeout(next, seen.current.size > 0 ? LOOK_MS : NONE_MS);
    };
    // Not while the banner is being drawn.
    timer = setTimeout(next, 0);
    return () => clearTimeout(timer);
  }, [visible, root, on, look]);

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
    if (!row) return;
    if (target.closest(LEADS)) led.current.set(row, performance.now());
    else led.current.delete(row);
  };
}
