const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

/** A queue row's age: "now", "38m", "2h", "3d", then the date after a week. */
export function shortAge(at: number, now: number) {
  const age = now - at;
  if (age < MINUTE) return "now";
  if (age < HOUR) return `${Math.floor(age / MINUTE)}m`;
  if (age < DAY) return `${Math.floor(age / HOUR)}h`;
  return age < 7 * DAY ? `${Math.floor(age / DAY)}d` : date.format(at);
}
