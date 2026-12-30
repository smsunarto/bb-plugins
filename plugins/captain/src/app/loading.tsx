/**
 * What Captain's pages and dialogs share while a value is read for the first time: the words a
 * screen reader hears once for the whole surface, and the rule that a later reload keeps what shows.
 * The banner above the message box is not one of them: it draws nothing until it has content.
 */
import { useContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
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
type Press = { detail: number; timeStamp: number };
/**
 * Whether a press was made too soon after `at`. It counts from when it was made, as a page that is
 * busy gets to it later. One from the keyboard is never too soon.
 */
export const isEarly = ({ detail, timeStamp }: Press, at: number): boolean =>
  detail > 0 && timeStamp - at < SETTLE_MS;
/** Whether a press is meant for a control that goes by `value`. */
export function useMeant(value: string): (press: Press) => boolean {
  const seen = useRef({ value, at: -Infinity });
  useLayoutEffect(() => {
    if (seen.current.value !== value) seen.current = { value, at: performance.now() };
  }, [value]);
  return (press) => !isEarly(press, seen.current.at);
}

/** For `onClickCapture`: drops a press on anything inside that is too soon after `value` changed. */
export function useDropEarly(value: string): (press: MouseEvent) => void {
  const meant = useMeant(value);
  return (press) => {
    if (meant(press)) return;
    press.preventDefault();
    press.stopPropagation();
  };
}

/** Two taps this close, in CSS pixels, are at one place. */
const FINGER_PX = 44;
/**
 * For `onClickCapture`: drops the second press of a double tap, which lands on whatever came under
 * the finger as the first one moved things: same place, moments later. `moves` tells whether a
 * press does. One meant for another control lands somewhere else, and one from the keyboard is
 * always meant.
 */
export function useDropSecondPress(moves: (press: MouseEvent) => boolean) {
  const moved = useRef({ x: 0, y: 0, at: Number.NEGATIVE_INFINITY });
  return (press: MouseEvent) => {
    const { detail, clientX: x, clientY: y, timeStamp: at } = press;
    if (detail === 0) return;
    const last = moved.current;
    if (at - last.at < SETTLE_MS && Math.hypot(x - last.x, y - last.y) < FINGER_PX) {
      press.preventDefault();
      press.stopPropagation();
    } else if (moves(press)) moved.current = { x, y, at };
  };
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
