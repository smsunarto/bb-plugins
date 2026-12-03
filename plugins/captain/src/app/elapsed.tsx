/**
 * A live elapsed time for a working crew row. Every row shares one
 * one-second clock, which runs only while a row shows and the page is visible.
 * A surface that stays mounted while hidden, such as the Overview tab, wraps
 * its rows in `ClockLive value={visible}` so they stop the clock.
 */
import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { cn } from "@bb-plugins/ui/utils";
import { crewWaitingOn, formatElapsed, type CrewActivity } from "../contract/crew-activity.ts";
import { age } from "../contract/queue.ts";

const listeners = new Set<() => void>();
let now = Date.now();
let timer: ReturnType<typeof setInterval> | null = null;

function sync(): void {
  const run = listeners.size > 0 && document.visibilityState !== "hidden";
  if (run && timer === null) {
    now = Date.now();
    timer = setInterval(() => {
      now = Date.now();
      for (const listener of listeners) listener();
    }, 1_000);
  } else if (!run && timer !== null) {
    clearInterval(timer);
    timer = null;
  }
}

function onVisibility(): void {
  sync();
  now = Date.now();
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) document.addEventListener("visibilitychange", onVisibility);
  listeners.add(listener);
  sync();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) document.removeEventListener("visibilitychange", onVisibility);
    sync();
  };
}

/** The shared clock in ms; ticks each second while any caller shows. */
function useClock(): number {
  return useSyncExternalStore(subscribe, () => now);
}

/** Whole minutes since `at` on the shared clock, so a caller re-renders once a minute. */
function useMinutesSince(at: number): number {
  return useSyncExternalStore(subscribe, () => Math.floor(Math.max(0, now - at) / 60_000));
}

/** False while the surface holding crew clocks is hidden: they render nothing. */
export const ClockLive = createContext(true);

/** `4m 05s` since `since`, ticking; fixed-width digits so the row does not shift. */
export function Elapsed({ since, className }: { since: number; className?: string }) {
  const clock = useClock();
  return (
    <time
      dateTime={new Date(since).toISOString()}
      data-captain-elapsed=""
      className={cn("tabular-nums", className)}
    >
      {formatElapsed(clock - since)}
    </time>
  );
}

/** `12m ago` since `at`, on the same clock; it re-renders once a minute. `compact` drops the "ago": `12m`, or `now`. */
export function Ago({
  at,
  compact = false,
  className,
}: {
  at: number;
  compact?: boolean;
  className?: string;
}) {
  const minutes = useMinutesSince(at);
  const text =
    minutes === 0
      ? compact
        ? "now"
        : "just now"
      : `${age(at + minutes * 60_000, at)}${compact ? "" : " ago"}`;
  return (
    <time dateTime={new Date(at).toISOString()} className={cn("tabular-nums", className)}>
      {text}
    </time>
  );
}

/**
 * What a crew row adds after its state: how long a working crew has been at
 * it, or how long ago a crew waiting on the Captain reported. Nothing otherwise.
 * `compact` leads with a `·` separator and drops the "ago", for the banner's
 * one-line rows: `Needs Captain · 6d`.
 */
export function CrewClock({
  crew,
  compact = false,
  className,
}: {
  crew: CrewActivity;
  compact?: boolean;
  className?: string;
}) {
  const live = useContext(ClockLive);
  if (!live) return null;
  let clock: ReactNode = null;
  if (crew.state === "working" && crew.since != null) {
    clock = <Elapsed since={crew.since} className={className} />;
  } else if (crewWaitingOn(crew) === "captain" && crew.reportedAt != null) {
    clock = <Ago at={crew.reportedAt} compact={compact} className={className} />;
  }
  if (clock === null || !compact) return clock;
  return (
    <>
      <span aria-hidden className={className}>
        ·
      </span>
      {clock}
    </>
  );
}
