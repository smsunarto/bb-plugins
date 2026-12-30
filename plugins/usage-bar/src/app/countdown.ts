import type { ResetReading } from "../shared/codex-reset-contract.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Past this age a reading is marked as old. */
export const OLD_AFTER_MS = HOUR;
/** How far the site's clock may run ahead of this one before a "last reset" is not believed. */
const CLOCK_SKEW_MS = 5 * MINUTE;

export interface Countdown {
  /** The time left, in the largest whole unit: "2d", "21h", "59m". */
  value: string;
  /** When `value` next changes or the countdown ends. */
  changesAt: number;
  promise: NonNullable<ResetReading["promise"]> & { targetAt: number };
}

/** The countdown to a promised reset, or null unless its time is known and still ahead. */
export function countdown({ promise, lastResetAt }: ResetReading, now: number): Countdown | null {
  if (promise?.targetAt == null || promise.targetAt <= now) return null;
  // A promise "by" a time can be kept long before that time.
  const hasLanded = lastResetAt !== null && lastResetAt <= now + CLOCK_SKEW_MS;
  if (hasLanded && lastResetAt > promise.saidAt) return null;

  const { targetAt } = promise;
  const left = targetAt - now;
  // Days from two days on, then hours, then minutes.
  const [size, unit] = left >= 2 * DAY ? [DAY, "d"] : left >= HOUR ? [HOUR, "h"] : [MINUTE, "m"];
  const count = Math.floor(left / size);
  return {
    // The last minute reads "1m".
    value: `${Math.max(1, count)}${unit}`,
    // The count holds while exactly `count` units are left, and changes just after.
    changesAt: count === 0 ? targetAt : targetAt - count * size + 1,
    promise: { ...promise, targetAt },
  };
}

/** From when the reading counts as old: an hour after this read, or after the site's own update. */
export function oldFrom(reading: ResetReading, readAt: number): number {
  return Math.min(readAt, reading.updatedAt) + OLD_AFTER_MS;
}
