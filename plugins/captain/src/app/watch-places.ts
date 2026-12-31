/**
 * Tells of an element that is no longer where it was, whatever moved it, and costs nothing while
 * all stand still. Each has an `IntersectionObserver` whose root is cut down to the element's own
 * box: a move takes part of the element out of it, which the browser tells after its next layout.
 */

/** Boxes this close, in CSS pixels, are at one place: an observer's edges are whole pixels. */
const SLACK_PX = 2;
/** `now` is where `was` stood, or in it. What a button that got smaller still covers, it did before. */
export const isWithin = (
  now: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  was: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
): boolean =>
  now.left > was.left - SLACK_PX &&
  now.top > was.top - SLACK_PX &&
  now.right < was.right + SLACK_PX &&
  now.bottom < was.bottom + SLACK_PX;

/** An element's box on the screen, and the list that scrolls it, or null for one that stands outside. */
export type Place = { box: DOMRect; list: Element | null };

/** How much of an element shows, in steps: one that its row cuts off is never whole. */
const STEPS = Array.from({ length: 21 }, (_, step) => step / 20);

/** The box an observer measures from: the list without its borders, or the window. */
function frameOf(list: Element | null) {
  const { clientWidth, clientHeight, clientLeft, clientTop } = list ?? document.documentElement;
  const { left, top } = list?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const start = { left: left + clientLeft, top: top + clientTop };
  return { ...start, right: start.left + clientWidth, bottom: start.top + clientHeight };
}

export function watchPlaces(moved: () => void) {
  type Watch = { observer: IntersectionObserver; margin: string; box: DOMRect };
  const watches = new Map<Element, Watch>();
  const stop = (element: Element) => {
    watches.get(element)?.observer.disconnect();
    watches.delete(element);
  };
  const watch = (element: Element, { box, list }: Place, margin: string) => {
    stop(element);
    const observer = new IntersectionObserver(
      (entries) => {
        const own = watches.get(element);
        if (own?.observer === observer && !isWithin(entries.at(-1)!.boundingClientRect, own.box))
          moved();
      },
      // The list, not the window: one that is scrolled out of sight is watched like the others.
      { root: list ?? document, rootMargin: margin, threshold: STEPS },
    );
    watches.set(element, { observer, margin, box });
    observer.observe(element);
  };
  return {
    /** Watches these from where they are now, and nothing else. */
    set(places: ReadonlyMap<Element, Place>) {
      const frames = new Map<Element | null, ReturnType<typeof frameOf>>();
      for (const element of watches.keys()) if (!places.has(element)) stop(element);
      for (const [element, place] of places) {
        const { box, list } = place;
        const frame = frames.get(list) ?? frameOf(list);
        frames.set(list, frame);
        const margin = [
          box.top - frame.top,
          frame.right - box.right,
          frame.bottom - box.bottom,
          box.left - frame.left,
        ]
          .map((inset) => `${-Math.floor(inset)}px`)
          .join(" ");
        const own = watches.get(element);
        if (own?.margin === margin) own.box = box;
        else watch(element, place, margin);
      }
    },
    stop: () => [...watches.keys()].forEach(stop),
  };
}
