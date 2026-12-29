/**
 * What Captain's pages and dialogs share while a value is read for the first time: the words a
 * screen reader hears once for the whole surface, and the rule that a later reload keeps what shows.
 * The banner above the message box is not one of them: it draws nothing until it has content.
 */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cn } from "@bb-plugins/ui/utils";
import { NO_INPUT } from "./collapsed-storage.ts";
import { LoadingShimmer } from "./item-text.tsx";
import { useCaptainQuery } from "./rpc-hooks.ts";

/**
 * Says `label` once while a surface first loads. One for each surface, however many placeholders it
 * draws. The words go in after the live region is on the page, as one that arrives filled is not
 * always read out.
 */
export function LoadingStatus({ busy, label }: { busy: boolean; label: string }) {
  const [said, say] = useState("");
  // oxlint-disable-next-line react/set-state-in-effect -- the region must be there before its words
  useEffect(() => say(busy ? label : ""), [busy, label]);
  return (
    <output className="sr-only" data-captain-loading-status="">
      {said}
    </output>
  );
}

/**
 * What keeps the place of a control that is not known to be right yet, spread on the control
 * itself so that its size cannot differ: `HELD` hides it, and `HeldFill` inside it shimmers in a
 * page and draws nothing in the banner. Make the control `disabled` too.
 */
export const HELD = "relative invisible disabled:opacity-100";
export const HeldFill = (props: { held?: boolean | undefined; className?: string }) =>
  useContext(LoadingShimmer) && props.held ? (
    // The kit's skeleton is a `div`, which a button or a line of text may not hold.
    <span
      className={cn(
        "visible absolute inset-0 animate-pulse rounded-md bg-surface-selected motion-reduce:animate-none",
        props.className,
      )}
    />
  ) : null;

/** A press this soon after a control changed or moved was aimed at what stood there before. */
export const SETTLE_MS = 500;
/** Whether a press is meant for a control that goes by `value`. One from the keyboard always is. */
export function useMeant(value: string): (press: { detail: number }) => boolean {
  const seen = useRef({ value, at: Number.NEGATIVE_INFINITY });
  useLayoutEffect(() => {
    if (seen.current.value !== value) seen.current = { value, at: performance.now() };
  }, [value]);
  return ({ detail }) => detail === 0 || performance.now() - seen.current.at >= SETTLE_MS;
}

const placeOf = ({ right, bottom }: DOMRectReadOnly) =>
  `${Math.round(right)} ${Math.round(bottom)}`;
/** Every hundredth of a node, so that a row which moves by a pixel crosses one. */
const STEPS = Array.from({ length: 101 }, (_, n) => n / 100);
/** While a node keeps moving, how often its place is read. Presses are dropped all the while. */
const LOOK_MS = 100;

/**
 * Tells of each place on the screen that `node` comes to, the first included. The browser watches
 * for it, in a frame drawn as closely around the node as it stands, so nothing here has to know
 * what can move it, and nothing is measured while it stands still.
 */
function watchPlace(node: Element, onPlace: (place: string) => void): () => void {
  let observer: IntersectionObserver;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const look = () => {
    observer = new IntersectionObserver(([entry]) => {
      onPlace(placeOf(entry!.boundingClientRect));
      if (entry!.isIntersecting && entry!.rootBounds)
        hold(entry!.boundingClientRect, entry!.rootBounds);
    });
    observer.observe(node);
  };
  const hold = (at: DOMRectReadOnly, screen: DOMRectReadOnly) => {
    observer.disconnect();
    const gaps = [
      at.top - screen.top,
      screen.right - at.right,
      screen.bottom - at.bottom,
      at.left - screen.left,
    ];
    observer = new IntersectionObserver(
      (entries) => {
        const place = placeOf(entries.at(-1)!.boundingClientRect);
        if (place === placeOf(at)) return;
        onPlace(place);
        observer.disconnect();
        timer = setTimeout(look, LOOK_MS);
      },
      { rootMargin: gaps.map((gap) => `${-Math.floor(gap)}px`).join(" "), threshold: STEPS },
    );
    observer.observe(node);
  };
  look();
  return () => {
    clearTimeout(timer);
    observer.disconnect();
  };
}

/**
 * Whether a press is meant for what shows at a place: not while it moves, nor for a moment after
 * it came there, as the press was aimed at what stood there before. One from the keyboard always
 * is. A place is the node's right and bottom edges, since the banner grows upward: a row that opens
 * keeps its own. In a list that scrolls it may not, so after a press inside the node, told with
 * `pressed`, it moves because of that press, and what is pressed next was seen there. Give the node
 * the `ref`.
 */
export function useStill() {
  const seen = useRef({ node: null as Element | null, place: "", at: Number.NEGATIVE_INFINITY });
  const pressedAt = useRef(Number.NEGATIVE_INFINITY);
  const see = useCallback((place: string) => {
    if (place === seen.current.place) return;
    const now = performance.now();
    seen.current.place = place;
    if (now - pressedAt.current >= SETTLE_MS) seen.current.at = now;
  }, []);
  const ref = useCallback(
    (node: Element | null) => {
      // Only a page with layout has places.
      if (node === null || typeof IntersectionObserver === "undefined") return;
      seen.current.node = node;
      return watchPlace(node, see);
    },
    [see],
  );
  const still = useCallback(
    ({ detail }: { detail: number }) => {
      const { node } = seen.current;
      if (detail === 0 || node === null) return true;
      // It may have moved in this very frame.
      see(placeOf(node.getBoundingClientRect()));
      return performance.now() - seen.current.at >= SETTLE_MS;
    },
    [see],
  );
  const pressed = useCallback(() => void (pressedAt.current = performance.now()), []);
  return { ref, still, pressed };
}

type Failure = { code: string; message: string } | null;
export type Read<T> = {
  data: T | undefined;
  error: Failure;
  isFetching: boolean;
  refetch: () => unknown;
};

/**
 * A read that has never succeeded drops its error while it is tried again. Keep it until the read
 * settles, so that Retry, or a refresh, doesn't take away what the failure left on show.
 * `id` is what is read.
 */
export function useSteadyRead<T>({ data, error, isFetching, refetch }: Read<T>, id = ""): Read<T> {
  const [last, setLast] = useState<{ id: string; error: Failure }>({ id, error: null });
  if (error !== null && (error.message !== last.error?.message || last.id !== id))
    setLast({ id, error });
  const kept = data === undefined && isFetching && last.id === id ? last.error : null;
  return { data, error: error ?? kept, isFetching, refetch };
}

/** While an answer says its server still loads the rest, reads it again every 2 s, on a page that shows. */
export function useReadAgain(
  read: { isFetching: boolean; refetch: () => Promise<void> },
  loading: boolean,
): void {
  const { isFetching, refetch } = read;
  const waiting = loading && !isFetching;
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => {
      if (!document.hidden) void refetch();
    }, 2_000);
    return () => clearInterval(timer);
  }, [waiting, refetch]);
}

/**
 * The newest answer that was not marked `loading`, so a server that starts again and has to load
 * its tasks anew does not empty a list on screen. Before there is one, the answer as it is.
 */
export function useLastLoaded<T extends { loading?: true | undefined }>(
  data: T | undefined,
  id: string,
): T | undefined {
  const [kept, keep] = useState<{ id: string; data: T } | null>(null);
  const settled = data !== undefined && !data.loading;
  if (settled && (kept?.data !== data || kept.id !== id)) keep({ id, data });
  return data?.loading && kept?.id === id ? kept.data : data;
}

/**
 * Hides a read's error until the Captain list is read. A tab that bb kept open may be of a Captain
 * since archived, which refuses every read: bb takes the tab away once the list says so.
 */
export function useSettled(visible: boolean) {
  const captains = useCaptainQuery("captains", NO_INPUT, visible);
  const unsure = captains.data === undefined && captains.error === null;
  return <T extends { error: unknown }>(read: T): T => (unsure ? { ...read, error: null } : read);
}
