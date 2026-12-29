/**
 * What Captain's pages and dialogs share while a value is read for the first time: the words a
 * screen reader hears once for the whole surface, and the rule that a later reload keeps what shows.
 * The banner above the message box is not one of them: it draws nothing until it has content.
 */
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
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
type Press = { detail: number; timeStamp: number; target?: EventTarget };

const buttonOf = (target: EventTarget | undefined) =>
  (target as Element | undefined)?.closest?.("button");
let began: { button?: Element | null | undefined; at: number } = { at: 0 };
const begin = ({ target, timeStamp }: PointerEvent | KeyboardEvent) =>
  void (began = { button: buttonOf(target), at: timeStamp });
/** For the root of what answers: a press that is held is known there from its start. */
export const PRESS_START = {
  onPointerDownCapture: begin,
  onKeyDownCapture: (event: KeyboardEvent) =>
    /^( |Enter)$/u.test(event.key) && !event.repeat && begin(event),
};
/** When a press began: a click comes only as the button is let go. */
export const startOf = ({ timeStamp, target }: Omit<Press, "detail">): number =>
  began.button && began.button === buttonOf(target) ? Math.min(began.at, timeStamp) : timeStamp;

/**
 * Whether a press was made too soon after `at`. It counts from when it began, as a page that is
 * busy gets to it later. One from the keyboard is never too soon, but for what goes by `keys` too.
 */
export const isEarly = (press: Press, at: number, keys = false): boolean =>
  (keys || press.detail > 0) && startOf(press) - at < SETTLE_MS;
/** Whether a press is meant for a control that goes by `value`. */
export function useMeant(value: string, keys = false): (press: Press) => boolean {
  const seen = useRef({ value, at: -Infinity });
  useLayoutEffect(() => {
    if (seen.current.value !== value) seen.current = { value, at: performance.now() };
  }, [value]);
  return (press) => !isEarly(press, seen.current.at, keys);
}

/** Keep keyboard focus on the banner when the pressed control is about to leave it. */
export const keepFocusIn = (root: HTMLElement | null): void => {
  if (root?.contains(document.activeElement)) root.focus();
};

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
