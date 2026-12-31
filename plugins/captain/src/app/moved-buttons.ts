import { useCallback, useEffect, useRef, type MouseEvent } from "react";
import { usePageVisible } from "./banner-actions.tsx";
import { isEarly, SETTLE_MS } from "./loading.tsx";

export const ANSWERS = "[data-captain-answer], [data-captain-dismiss]";
const ROW = "[data-captain-item]";
/** What brings answers the user waits for: it opens a row, or goes to another guided step. */
const LEADS = "[data-captain-toggle], [data-captain-opens], [data-captain-steps] li button";
/** How often the buttons are looked at. */
const LOOK_MS = 100;

/** Where a button stands, on the screen and `inList`, scrolled or not, and since when. */
type Stand = { box: DOMRect; inList: number; at: number };

const near = (a: number, b: number) => Math.abs(a - b) < 0.6;
/** Whether a button is where it was, or `scrolled` along with the list as the user did that. */
const hasStayed = (was: Stand, { box, inList }: Stand, scrolled: boolean): boolean =>
  near(box.left, was.box.left) &&
  near(box.width, was.box.width) &&
  near(box.height, was.box.height) &&
  (near(box.top, was.box.top) || (scrolled && near(inList, was.inList)));

/**
 * Drops a press on a button that answers or dismisses, when it was made within half a second of
 * the button coming to where it is: it was aimed at what stood there before. The buttons are looked
 * at ten times a second while `on` and their pane shows, so nothing here has to know what can move
 * them, and once more at each press. The user's own scroll is no such move, and a press from the
 * keyboard always counts. What the banner is first drawn with has not moved, nor has what shows as
 * the user comes back to the page or the pane.
 */
export function useMovedButtons(root: HTMLElement | null, on: boolean) {
  const seen = useRef(new Map<Element, Stand>());
  /** The list's place with the height of what is in it, and its scroll: the user's while those stay. */
  const list = useRef({ place: "", scroll: 0 });
  /** When a press in a row led on, unless another button of it was pressed since. */
  const led = useRef(new WeakMap<Element, number>());
  /** When one last did in any row: the banner itself then scrolls to what comes. */
  const ledAt = useRef(-Infinity);
  /** The next look is the first one, or the first since the page or the pane was hidden. */
  const first = useRef(true);
  const visible = usePageVisible();
  /** Whether the pane shows, null until the browser tells, and what to do as that changes. */
  const pane = useRef<{ shows: boolean | null; changed: () => void }>({
    shows: null,
    changed: () => {},
  });
  const look = useCallback(() => {
    const now = performance.now();
    const isAwaited = (button: Element) => {
      const row = button.closest(ROW);
      return row?.matches("[data-open]") && now - (led.current.get(row) ?? -Infinity) < SETTLE_MS;
    };
    const last = seen.current;
    seen.current = new Map();
    // Hidden, and the observer below has yet to hear of it: nothing in it is read.
    if (!root?.offsetWidth) {
      first.current = true;
      return;
    }
    const body = root.querySelector("[data-captain-body]");
    const { x, y, width, height } = body?.getBoundingClientRect() ?? new DOMRect();
    const before = list.current;
    const place = [x, y, width, height, body?.scrollHeight].join(" ");
    const scroll = body?.scrollTop ?? 0;
    const scrolled =
      before.place === place && before.scroll !== scroll && now - ledAt.current >= SETTLE_MS;
    list.current = { place, scroll };
    for (const button of root.querySelectorAll(ANSWERS)) {
      const box = button.getBoundingClientRect();
      // In a folded row: it is new when it shows again.
      if (box.width === 0) continue;
      const row = button.closest(ROW);
      // An open row's answers stick to the list's end for a part of the way, so they go by the row.
      const sticks = button.closest("[data-captain-answers], [data-captain-step-nav]") !== null;
      const { top } = sticks && row ? row.getBoundingClientRect() : box;
      const stand = { box, inList: top + scroll, at: now };
      const was = last.get(button);
      if (was && hasStayed(was, stand, scrolled && row !== null)) stand.at = was.at;
      else if (first.current || (was === undefined && isAwaited(button))) stand.at = -Infinity;
      seen.current.set(button, stand);
    }
    first.current = false;
  }, [root]);
  useEffect(() => {
    if (root === null || typeof IntersectionObserver === "undefined") return;
    const now = pane.current;
    // Not `root` in bb, which hides the banner's card while there is nothing in it: what the card
    // stands in, past the plugin's root, which has no box.
    const mount = root.parentElement?.closest('[data-bb-plugin="captain"]');
    const around = mount?.parentElement ?? root;
    // It tells only whether the pane shows: where the buttons are is for the timer below to read.
    // bb hides one by `display` or, beside a maximized pane, by `content-visibility`, which leaves
    // it its size.
    const sight = new IntersectionObserver((entries) => {
      const shows = entries.at(-1)!.isIntersecting;
      if (shows === now.shows) return;
      now.shows = shows;
      now.changed();
    });
    sight.observe(around);
    return () => {
      sight.disconnect();
      now.shows = null;
    };
  }, [root]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const next = () => {
      look();
      timer = setTimeout(next, LOOK_MS);
    };
    const start = () => {
      clearTimeout(timer);
      const { shows } = visible ? pane.current : { shows: false };
      if (shows && on) {
        // Not while the banner is being drawn.
        timer = setTimeout(next, 0);
        return;
      }
      seen.current.clear();
      if (shows !== null) first.current = !shows;
      // Nothing to answer yet, so what comes is new, unless the browser tells of a hidden pane.
      else if (!on) first.current = false;
    };
    pane.current.changed = start;
    start();
    return () => clearTimeout(timer);
  }, [visible, on, look]);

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
    if (target.closest(LEADS)) {
      ledAt.current = performance.now();
      led.current.set(row, ledAt.current);
    } else led.current.delete(row);
  };
}
