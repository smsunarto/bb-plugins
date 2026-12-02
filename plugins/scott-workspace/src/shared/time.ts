// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/time.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { locale, t } from "./i18n";

export const pad = (n: number): string => String(n).padStart(2, "0");
export const dkey = (d: Date): string =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const fromKey = (k: string): Date => {
  const [y, m, d] = k.split("-").map(Number);
  return new Date(y, m - 1, d);
};
export const day0 = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate());
export const addDays = (d: Date, n: number): Date => {
  const x = day0(d);
  x.setDate(x.getDate() + n);
  return x;
};
/** Whole calendar days from one date key to another; counted by date, so DST changes don't skew it. */
export const daysBetween = (from: string, to: string): number =>
  Math.round((fromKey(to).getTime() - fromKey(from).getTime()) / 864e5);
/** The date key `n` days after `k`. */
export const plusDays = (k: string, n: number): string => dkey(addDays(fromKey(k), n));
/** The instant `n` days after `t` at the same local time of day, even across a DST change. */
export const shiftDays = (t: number, n: number): number => {
  const d = new Date(t);
  d.setDate(d.getDate() + n);
  return d.getTime();
};
export const dow = (d: Date): number => (d.getDay() + 6) % 7;
export const mondayOf = (d: Date): Date => addDays(d, -dow(d));

let sundayFirst = false;
/** Calendars start their weeks on Sunday when set (a setting); scheduling words like "next week" still mean Monday. */
export const setWeekStart = (sunday: boolean): void => {
  sundayFirst = sunday;
};
/** A date's column in a calendar week: 0 is the first day of the week. */
export const weekCol = (d: Date): number => (d.getDay() + (sundayFirst ? 0 : 6)) % 7;
export const weekStartOf = (d: Date): Date => addDays(d, -weekCol(d));
/** Short weekday names in calendar order, in the language in use. */
export const weekDays = (): string[] =>
  Array.from({ length: 7 }, (_, i) => weekdayName(new Date(2024, 0, (sundayFirst ? 0 : 1) + i)));
export const nowMin = (): number => {
  const n = new Date();
  return n.getHours() * 60 + n.getMinutes();
};
export const todayKey = (): string => dkey(new Date());

const dateFormats = new Map<string, Intl.DateTimeFormat>();
/** A date through Intl in the language in use (or `at`, such as 'en' for a model's prompt), with one cached formatter per shape. */
export function formatDate(
  d: Date | number,
  options: Intl.DateTimeFormatOptions,
  at: string = locale(),
): string {
  const id = `${at}|${JSON.stringify(options)}`;
  let f = dateFormats.get(id);
  if (!f) dateFormats.set(id, (f = new Intl.DateTimeFormat(at, options)));
  return f.format(d);
}
/** The first letter in capitals, for a name that starts a label (Spanish writes "lunes" and "noviembre" in lower case). */
export const capitalize = (s: string): string => s.charAt(0).toLocaleUpperCase() + s.slice(1);
/** "Mon" or "Monday". */
export const weekdayName = (d: Date, width: "short" | "long" = "short", at?: string): string =>
  formatDate(d, { weekday: width }, at);
/** "Nov 23". */
export const monthDay = (d: Date, at?: string): string =>
  formatDate(d, { month: "short", day: "numeric" }, at);
/** "Nov 23, 2025". */
export const monthDayYear = (d: Date, at?: string): string =>
  formatDate(d, { month: "short", day: "numeric", year: "numeric" }, at);
/** "Mon, Nov 23". */
export const weekdayMonthDay = (d: Date, at?: string): string =>
  formatDate(d, { weekday: "short", month: "short", day: "numeric" }, at);
/** "Monday, November 23". */
export const longWeekdayMonthDay = (d: Date, at?: string): string =>
  formatDate(d, { weekday: "long", month: "long", day: "numeric" }, at);
/** "November 2026". */
export const monthYear = (d: Date, at?: string): string =>
  formatDate(d, { month: "long", year: "numeric" }, at);
/** "November 2026" in parts, so the year can be styled apart ("2026年11月" puts it first). */
export const monthYearParts = (d: Date, at: string = locale()): Intl.DateTimeFormatPart[] =>
  new Intl.DateTimeFormat(at, { month: "long", year: "numeric" }).formatToParts(d);
/** "Nov" or "November" on its own, such as a month grid's first-of-month label. */
export const monthName = (d: Date, width: "short" | "long" = "short", at?: string): string =>
  formatDate(d, { month: width }, at);

/** Whether a locale writes 13:30 rather than 1:30 PM; undefined is the runtime's own. */
export function localeHour24(locale?: string): boolean {
  try {
    return new Intl.DateTimeFormat(locale, { hour: "numeric" })
      .format(new Date(2000, 0, 1, 13))
      .includes("13");
  } catch {
    return false;
  }
}

/** 12 or 24 hour time, a setting: `auto` follows the language and region. */
export type TimeFormat = "auto" | "12" | "24";
let hour24 = false;
/** Every time below reads 13:30 rather than 1:30 PM when set. */
export const setTimeFormat = (format: TimeFormat, locale?: string): void => {
  hour24 = format === "24" || (format === "auto" && localeHour24(locale));
};
export const isHour24 = (): boolean => hour24;
/** For toLocaleTimeString and Intl.DateTimeFormat, so locale-formatted times follow the setting too. */
export const hourOpt = (): { hour12: boolean } => ({ hour12: !hour24 });

/** "1:30", or "13:30" in 24 hour time. */
export const clock = (m: number): string =>
  hour24
    ? `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`
    : `${Math.floor(m / 60) % 12 || 12}:${pad(m % 60)}`;
/** "AM" or "PM" in the language in use ("am" or "pm" when `short`), whatever the time format. */
const period = (m: number, short = false): string =>
  t(
    Math.floor(m / 60) % 24 < 12
      ? short
        ? "time.amShort"
        : "time.am"
      : short
        ? "time.pmShort"
        : "time.pm",
  );
/** "AM" or "PM", or nothing in 24 hour time. */
export const mer = (m: number): string => (hour24 ? "" : period(m));
/** A time of day: "1:30 PM" ("1:30 pm" when `lower`), or "13:30". Japanese puts the period first. */
export const hm = (m: number, lower = false): string =>
  hour24 ? clock(m) : t("time.withPeriod", { time: clock(m), period: period(m, lower) });
/** When something happened, for a sentence: "at 2:32 PM" today, else "on Nov 23 at 2:32 PM". */
export const whenAt = (ms: number, now = Date.now()): string => {
  const d = new Date(ms),
    time = hm(d.getHours() * 60 + d.getMinutes());
  return dkey(d) === dkey(new Date(now))
    ? t("time.at", { time })
    : t("time.onAt", { date: monthDay(d), time });
};
/** A day and a time of day kept apart, so "Tue, Dec 1" and "1pm" never run together as "Dec 11pm": "Tue, Dec 1 · 1pm". */
export const dayTime = (date: string, time: string): string => t("time.dayTime", { date, time });
export const range = (s: number, e: number): string =>
  hour24
    ? `${clock(s)} – ${clock(e)}`
    : mer(s) === mer(e)
      ? t("time.withPeriod", { time: `${clock(s)} – ${clock(e)}`, period: mer(e) })
      : `${hm(s)} – ${hm(e)}`;
export const tshort = (m: number): string => {
  if (hour24) return clock(m);
  const hour = String(Math.floor(m / 60) % 12 || 12),
    mm = m % 60;
  return mm
    ? t("time.withPeriodShort", { time: `${hour}:${pad(mm)}`, period: period(m, true) })
    : t("time.hourWithPeriodShort", { hour, period: period(m, true) });
};
export const dur = (m: number): string => {
  const h = Math.floor(m / 60),
    mm = m % 60;
  return h && mm ? t("time.hm", { h, m: mm }) : h ? t("time.h", { h }) : t("time.m", { m: mm });
};
export const longDate = (k: string): string => weekdayMonthDay(fromKey(k));
export const match = (text: string, q: string): boolean =>
  !q || text.toLowerCase().includes(q.toLowerCase());
export const trunc = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + "…" : s);
/** A calendar block's time, e.g. "1:30 PM". */
export const blockTime = (m: number): string => {
  if (hour24) return clock(m);
  const hour = String(Math.floor(m / 60) % 12 || 12),
    mm = m % 60;
  return mm
    ? t("time.withPeriod", { time: `${hour}:${pad(mm)}`, period: period(m) })
    : t("time.hourWithPeriod", { hour, period: period(m) });
};
export const hourLabel = (h: number): string =>
  hour24
    ? `${pad(h % 24)}:00`
    : h === 12
      ? t("time.noon")
      : t("time.hourWithPeriod", {
          hour: String(h % 12 || 12),
          period: t(h < 12 ? "time.amShort" : "time.pmShort"),
        });

export function dayLabel(k: string): string {
  const today = todayKey();
  if (k === today) return t("time.today");
  if (k === dkey(addDays(new Date(), 1))) return t("time.tomorrow");
  if (k === dkey(addDays(new Date(), -1))) return t("time.yesterday");
  const d = fromKey(k),
    diff = Math.round((d.getTime() - fromKey(today).getTime()) / 864e5);
  return Math.abs(diff) < 7 ? weekdayName(d) : monthDay(d);
}

export function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const n = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - n);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - y0.getTime()) / 864e5 + 1) / 7);
}

/** The nth weekday before (n < 0) or after (n > 0) the given day, skipping weekends. */
export function weekday(n: number, from: Date = new Date()): string {
  let d = day0(from);
  const step = n < 0 ? -1 : 1;
  let c = Math.abs(n);
  while (c > 0) {
    d = addDays(d, step);
    if (dow(d) < 5) c--;
  }
  return dkey(d);
}
