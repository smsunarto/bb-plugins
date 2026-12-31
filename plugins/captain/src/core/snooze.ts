/**
 * Snooze ("Remind me later"): the presets resolve in the snoozing client's own
 * time zone; the server stores the instant. Pure, so the app and the server
 * share the bounds.
 */

/** The fallback when a client sends no time: an hour, as Later always was. */
export const SNOOZE_DEFAULT_MS = 60 * 60_000;
/** The latest a snooze may reach, so a typo can't hide an item for years. */
export const SNOOZE_MAX_MS = 366 * 24 * 60 * 60_000;

export type SnoozePresetId = "hour" | "later" | "tomorrow" | "monday" | "week";

export type SnoozePreset = { id: SnoozePresetId; label: string; at: number };

const MORNING_HOUR = 9;
const EVENING_HOUR = 18;
/** Past this hour 6 PM is too close to be "later", so Later today is three hours out. */
const LATER_CUTOFF_HOUR = 17;
const LATER_HOURS = 3;

function atHour(day: Date, hour: number): number {
  const time = new Date(day);
  time.setHours(hour, 0, 0, 0);
  return time.getTime();
}

/**
 * In 1 hour, Later today (6 PM, or in 3 hours past 5 PM), Tomorrow 9 AM and
 * Monday 9 AM, from `now` in local time. On a Monday, Monday is a week out
 * and reads Next week. A time already listed is left out, as Monday is on a
 * Sunday, when it is tomorrow.
 */
export function snoozePresets(now: number): SnoozePreset[] {
  const today = new Date(now);
  const evening = today.getHours() < LATER_CUTOFF_HOUR;
  const later: SnoozePreset = evening
    ? { id: "later", label: "Later today", at: atHour(today, EVENING_HOUR) }
    : { id: "later", label: `In ${LATER_HOURS} hours`, at: now + LATER_HOURS * 60 * 60_000 };
  const tomorrow = new Date(today);
  tomorrow.setDate(today.getDate() + 1);
  const monday = new Date(today);
  const isMonday = today.getDay() === 1;
  monday.setDate(today.getDate() + ((8 - today.getDay()) % 7 || 7));
  const presets: SnoozePreset[] = [
    { id: "hour", label: "In 1 hour", at: now + SNOOZE_DEFAULT_MS },
    later,
    { id: "tomorrow", label: "Tomorrow 9 AM", at: atHour(tomorrow, MORNING_HOUR) },
    {
      id: isMonday ? "week" : "monday",
      label: isMonday ? "Next week" : "Monday 9 AM",
      at: atHour(monday, MORNING_HOUR),
    },
  ];
  return presets.filter(({ at }, index) => presets.findIndex((p) => p.at === at) === index);
}

/** Why `until` cannot be a snooze from `now`, or null when it can. */
export function snoozeProblem(until: number, now: number): string | null {
  if (!Number.isFinite(until)) return "pick a valid time";
  if (until <= now) return "pick a time in the future";
  if (until > now + SNOOZE_MAX_MS) return "pick a time within a year";
  return null;
}

/** How a wake time reads: "6:00 PM" today, "Thu 9:00 AM" within the week, else "Nov 30, 9:00 AM". */
export function formatSnoozeTime(until: number, now: number): string {
  const time = { hour: "numeric", minute: "2-digit" } as const;
  const day = new Date(until);
  const today = new Date(now);
  const options: Intl.DateTimeFormatOptions =
    day.toDateString() === today.toDateString()
      ? time
      : until - now < 6 * 24 * 60 * 60_000
        ? { weekday: "short", ...time }
        : { month: "short", day: "numeric", ...time };
  return new Intl.DateTimeFormat(undefined, options).format(day);
}

/** `until` as a `datetime-local` input's value, in local time. */
export function localDateTimeValue(at: number): string {
  const date = new Date(at);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** A `datetime-local` value as an instant in local time; NaN when it is not one. */
export function parseLocalDateTime(value: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/u.exec(value);
  if (match === null) return Number.NaN;
  const [, year, month, day, hour, minute] = match.map(Number) as number[];
  return new Date(year!, month! - 1, day!, hour!, minute!).getTime();
}
