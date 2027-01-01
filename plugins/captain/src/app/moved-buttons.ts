import { useCallback, useEffect, useRef, type MouseEvent } from "react";
import { usePageVisible } from "./banner-actions.tsx";
import { isEarly, SETTLE_MS } from "./loading.tsx";
import { isWithin, watchPlaces, type Place } from "./watch-places.ts";

export const ANSWERS = "[data-captain-answer], [data-captain-dismiss]";
const ROW = "[data-captain-item]";
const LIST = "[data-captain-body]";
/** What brings answers the user waits for: it opens a row, or goes to another guided step. */
const LEADS = "[data-captain-toggle], [data-captain-opens], [data-captain-steps] li button";
/** How long after a move the buttons are looked at again, while they still move. */
const LOOK_MS = 100;

/**
 * Where a button stands, on the screen and `inList`, scrolled or not, and since when. An `awaited`
 * one came by the press that led to it.
 */
type Stand = { box: DOMRect; inList: number; at: number; awaited: boolean };

/** Whether a button is where it was, or `scrolled` along with the list. */
const hasStayed = (was: Stand, { box, inList }: Stand, scrolled: boolean): boolean => {
  if (isWithin(box, was.box)) return true;
  // As if the list had not scrolled.
  const { left, right, height } = box;
  const top = was.box.top + inList - was.inList;
  return scrolled && isWithin({ left, right, top, bottom: top + height }, was.box);
};

/**
 * Drops a press on a button that answers or dismisses, when it was made within half a second of
 * the button coming to where it is: it was aimed at what stood there before. While `on` and their
 * pane shows, the buttons are looked at as the browser tells that one of them, or the list, moved
 * or changed, so nothing here has to know what can move them, and once more at each press. The
 * user's own scroll is no such move, and a press from the keyboard always counts. What the banner
 * is first drawn with has not moved, nor has what shows as the user comes back to the page or the
 * pane.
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
  /** Tells where the list and the buttons are, and whether any of them has just come there. */
  const look = useCallback(() => {
    const now = performance.now();
    const isAwaited = (button: Element) => {
      const row = button.closest(ROW);
      return (
        row?.matches("[data-open]") === true &&
        now - (led.current.get(row) ?? -Infinity) < SETTLE_MS
      );
    };
    const places = new Map<Element, Place>();
    const last = seen.current;
    seen.current = new Map();
    // Hidden, and the observers below have yet to hear of it: nothing in it is read.
    if (!root?.offsetWidth) {
      first.current = true;
      return { places, moved: false };
    }
    const body = root.querySelector(LIST);
    const frame = body?.getBoundingClientRect() ?? new DOMRect();
    if (body) places.set(body, { box: frame, list: null });
    const before = list.current;
    const place = [frame.x, frame.y, frame.width, frame.height, body?.scrollHeight].join(" ");
    const scroll = body?.scrollTop ?? 0;
    const scrolled = before.place === place && before.scroll !== scroll;
    const byUser = now - ledAt.current >= SETTLE_MS;
    list.current = { place, scroll };
    let moved = before.place !== place || before.scroll !== scroll;
    for (const button of root.querySelectorAll(ANSWERS)) {
      const box = button.getBoundingClientRect();
      // In a folded row: it is new when it shows again.
      if (box.width === 0) continue;
      places.set(button, { box, list: body?.contains(button) ? body : null });
      const row = button.closest(ROW);
      // An open row's answers stick to the list's end for a part of the way, so they go by the row.
      const sticks = button.closest("[data-captain-answers], [data-captain-step-nav]") !== null;
      const { top } = sticks && row ? row.getBoundingClientRect() : box;
      const was = last.get(button);
      // The banner scrolls to what a press leads to, so that is where it comes.
      const awaited = (was?.awaited ?? true) && isAwaited(button);
      const stand = { box, inList: top + scroll, at: now, awaited };
      if (was && hasStayed(was, stand, scrolled && row !== null && (byUser || awaited)))
        stand.at = was.at;
      else if (first.current || (was === undefined && awaited)) stand.at = -Infinity;
      else moved = true;
      seen.current.set(button, stand);
    }
    first.current = false;
    return { places, moved };
  }, [root]);
  useEffect(() => {
    if (root === null || typeof IntersectionObserver === "undefined") return;
    const now = pane.current;
    // Not `root` in bb, which hides the banner's card while there is nothing in it: what the card
    // stands in, past the plugin's root, which has no box.
    const mount = root.parentElement?.closest('[data-bb-plugin="captain"]');
    const around = mount?.parentElement ?? root;
    // It tells only whether the pane shows. bb hides one by `display` or, beside a maximized pane,
    // by `content-visibility`, which leaves it its size.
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stop = () => {};
    /** Looks at once as something changed, and then ten times a second until all stand still. */
    const watch = (banner: HTMLElement) => {
      const next = () => {
        timer = undefined;
        const { places, moved } = look();
        if (moved) timer = setTimeout(next, LOOK_MS);
        else {
          still.set(places);
          for (const each of [...places.keys()].filter((element) => element.matches(LIST)))
            for (const part of [each, ...each.children]) if (!sized.has(part)) size(part);
        }
      };
      /** Has the browser tell of the banner after its next layout, as it does of one observed anew. */
      const afterLayout = () => {
        sizes.unobserve(banner);
        sizes.observe(banner);
      };
      const still = watchPlaces(afterLayout);
      const sized = new WeakSet<Element>();
      const sizes = new ResizeObserver((entries) => {
        // The banner's card was hidden, as it is while there is nothing in it.
        if (entries.some(({ target, contentRect }) => target === banner && !contentRect.width)) {
          seen.current.clear();
          first.current = true;
        } else if (timer === undefined) next();
      });
      const size = (element: Element) => {
        sized.add(element);
        sizes.observe(element);
      };
      const rows = new MutationObserver(afterLayout);
      rows.observe(banner, { childList: true, subtree: true });
      window.addEventListener("resize", afterLayout);
      stop = () => {
        still.stop();
        sizes.disconnect();
        rows.disconnect();
        window.removeEventListener("resize", afterLayout);
      };
      size(banner);
      next();
    };
    const start = () => {
      clearTimeout(timer);
      timer = undefined;
      stop();
      stop = () => {};
      const { shows } = visible ? pane.current : { shows: false };
      if (shows && on && root) {
        // Not while the banner is being drawn.
        timer = setTimeout(watch, 0, root);
        return;
      }
      seen.current.clear();
      if (shows !== null) first.current = !shows;
      // Nothing to answer yet, so what comes is new, unless the browser tells of a hidden pane.
      else if (!on) first.current = false;
    };
    pane.current.changed = start;
    start();
    return () => {
      clearTimeout(timer);
      stop();
    };
  }, [root, visible, on, look]);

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
