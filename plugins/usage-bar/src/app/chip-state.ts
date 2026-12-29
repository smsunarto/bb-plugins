import type { ResetReading } from "../shared/codex-reset-contract.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long the chip says that a reset landed. */
const CONFIRMED_FOR_MS = 6 * HOUR;
/** Past this age a reading is marked as old. */
export const OLD_AFTER_MS = HOUR;
/** How far the site's clock may run ahead of this one before a "last reset" is not believed. */
const CLOCK_SKEW_MS = 5 * MINUTE;

export interface ChipState {
  kind: "countdown" | "due" | "confirmed" | "chance";
  /** What follows "Reset" on the chip. */
  value: string;
  /** When `value` or `kind` next changes, if time alone changes it. */
  changesAt: number;
  /** The promise while no reset has kept it. A kept one is history, and nothing shows it. */
  promise: ResetReading["promise"];
}

/** The largest whole unit in `ms`: days from two days on, then hours, then minutes. */
function wholeUnits(ms: number): { count: number; size: number; text: string } {
  const [size, unit] = ms >= 2 * DAY ? [DAY, "d"] : ms >= HOUR ? [HOUR, "h"] : [MINUTE, "m"];
  const count = Math.floor(ms / size);
  // The last minute before a target, and the first after a reset, read "1m".
  return { count, size, text: `${Math.max(1, count)}${unit}` };
}

export function chipState(reading: ResetReading, now: number): ChipState {
  const { lastResetAt } = reading;
  const landedAt = lastResetAt !== null && lastResetAt <= now + CLOCK_SKEW_MS ? lastResetAt : null;
  // Before the countdown: a promise "by" a time can be kept long before that time.
  const isKept = reading.promise !== null && landedAt !== null && landedAt > reading.promise.saidAt;
  const promise = isKept ? null : reading.promise;

  if (promise?.targetAt != null) {
    const left = promise.targetAt - now;
    if (left <= 0) return { kind: "due", value: "due", changesAt: Infinity, promise };
    const { count, size, text } = wholeUnits(left);
    // The count holds while exactly `count` units are left, and changes just after.
    const changesAt = count === 0 ? promise.targetAt : promise.targetAt - count * size + 1;
    return { kind: "countdown", value: text, changesAt, promise };
  }
  if (landedAt !== null && now - landedAt < CONFIRMED_FOR_MS) {
    const { count, size, text } = wholeUnits(Math.max(0, now - landedAt));
    const changesAt = landedAt + (count + 1) * size;
    return { kind: "confirmed", value: `${text} ago`, changesAt, promise };
  }
  const value = `${Math.round(reading.chance24h)}%`;
  return { kind: "chance", value, changesAt: Infinity, promise };
}

/** From when the reading counts as old: an hour after this read, or after the site's own update. */
export function oldFrom(reading: ResetReading, readAt: number): number {
  return Math.min(readAt, reading.updatedAt) + OLD_AFTER_MS;
}
