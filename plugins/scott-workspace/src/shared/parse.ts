// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/parse.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
// The quick-add parser, ported from the mockup's parseQuick().
import type { Model } from "./model";
import { addDays, day0, dkey, dow, mondayOf, nowMin, todayKey } from "./time";
import type { Session } from "./types";

export interface Mark {
  str: string;
  /** CSS color for the highlight behind the matched words. */
  c: string;
}

export interface Parsed {
  title: string;
  tags: string[];
  priority: number;
  length: number | null;
  day: string | null;
  time: number | null;
  due: string | null;
  sessionId: string | null;
  link: string;
  marks: Mark[];
}

const DAYW: Record<string, number> = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };
const MONW: Record<string, number> = {
  jan: 0,
  feb: 1,
  mar: 2,
  apr: 3,
  may: 4,
  jun: 5,
  jul: 6,
  aug: 7,
  sep: 8,
  oct: 9,
  nov: 10,
  dec: 11,
};
const DAYRX =
  "today|tonight|tomorrow|tmrw|tmr|mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*\\.?\\s+\\d{1,2}";

export const mixA = (c: string, p: number): string =>
  `color-mix(in oklab, ${c} ${p}%, transparent)`;
const DATE = "var(--acc-soft)";
const LEN = "var(--b2)";

export function parseDayWord(word: string, next: boolean): string | null {
  const w = word.toLowerCase().trim(),
    t0 = day0(new Date());
  if (w === "today" || w === "tonight") return dkey(t0);
  if (w === "tomorrow" || w === "tmrw" || w === "tmr") return dkey(addDays(t0, 1));
  if (w === "week") return dkey(addDays(mondayOf(t0), 7));
  const m = w.match(/^([a-z]{3})[a-z]*\.?\s+(\d{1,2})$/);
  if (m && m[1] in MONW) {
    let d = new Date(t0.getFullYear(), MONW[m[1]], +m[2]);
    if (d < addDays(t0, -60)) d = new Date(t0.getFullYear() + 1, MONW[m[1]], +m[2]);
    return dkey(d);
  }
  const k = w.slice(0, 3);
  if (k in DAYW)
    return next
      ? dkey(addDays(mondayOf(t0), 7 + DAYW[k]))
      : dkey(addDays(t0, (DAYW[k] - dow(t0) + 7) % 7));
  return null;
}

/** A date on its own, e.g. "oct 20", "fri", "next mon". */
export function parseDateOnly(q: string): string | null {
  const m = q.trim().match(/^(next\s+)?(.+)$/i);
  return m ? parseDayWord(m[2], !!m[1]) : null;
}

/** A length on its own, e.g. "45m", "2h", "90". */
export function parseLen(q: string): number | null {
  const m = q.trim().match(/^(\d+(?:\.\d+)?)\s*(h|hr|hrs|hours?|m|min|mins|minutes?)?$/i);
  if (!m) return null;
  const v = m[2] && /^h/i.test(m[2]) ? Math.round(parseFloat(m[1]) * 60) : parseInt(m[1], 10);
  return v > 0 && v <= 720 ? v : null;
}

/** The upcoming titled session whose name contains the word, else the most recent one. */
export function findSession(model: Model, word: string): Session | null {
  const w = word.toLowerCase();
  const c = model.sessions.filter((s) => s.title && s.title.toLowerCase().includes(w));
  const upcoming = c
    .filter((s) => !model.isPast(s))
    .sort((a, b) => a.day.localeCompare(b.day) || a.start - b.start);
  return upcoming[0] || [...c].sort((a, b) => b.day.localeCompare(a.day))[0] || null;
}

export function parseQuick(text: string, model: Model): Parsed {
  let s = ` ${text} `;
  const out: Parsed = {
    title: "",
    tags: [],
    priority: 0,
    length: null,
    day: null,
    time: null,
    due: null,
    sessionId: null,
    link: "",
    marks: [],
  };
  const mark = (m: string, c: string) => out.marks.push({ str: m.trim(), c });
  out.link = /\s(https?:\/\/\S+)(?=\s)/i.exec(s)?.[1] ?? "";
  s = s.replace(/\s#([a-z0-9-]+)(?=\s)/gi, (m, w: string) => {
    const k = w.toLowerCase();
    if (model.isTag(k) && !out.tags.includes(k)) {
      out.tags.push(k);
      mark(m, mixA(model.tagColor(k), 34));
      return " ";
    }
    return m;
  });
  s = s.replace(
    /\s(?:p([0-4])|!(urgent|high|med|medium|low))(?=\s)/i,
    (m, n: string | undefined, w: string | undefined) => {
      out.priority =
        n != null
          ? +n
          : ({ urgent: 1, high: 2, med: 3, medium: 3, low: 4 } as Record<string, number>)[
              w!.toLowerCase()
            ];
      mark(m, mixA("var(--orange)", 30));
      return " ";
    },
  );
  s = s.replace(/\s@([\w-]+)(?=\s)/i, (m, w: string) => {
    const b = findSession(model, w);
    if (b) {
      out.sessionId = b._id;
      mark(m, mixA(model.sessionColor(b), 34));
      return " ";
    }
    return m;
  });
  s = s.replace(
    new RegExp(`\\s(?:due|by)\\s+(next\\s+)?(week|${DAYRX})(?=\\s)`, "i"),
    (m, nx: string | undefined, d: string) => {
      const k = parseDayWord(d, !!nx);
      if (k) {
        out.due = k;
        mark(m, DATE);
        return " ";
      }
      return m;
    },
  );
  s = s.replace(
    /\s(\d{1,2})(?::(\d{2}))?\s?(am|pm)?\s?(?:-|–|to)\s?(\d{1,2})(?::(\d{2}))?\s?(am|pm)(?=\s)/i,
    (
      m,
      h1: string,
      m1: string | undefined,
      a1: string | undefined,
      h2: string,
      m2: string | undefined,
      a2: string,
    ) => {
      const e12 = +h2 % 12,
        s12 = +h1 % 12;
      const am = a1 || (s12 <= e12 ? a2 : a2.toLowerCase() === "pm" ? "am" : "pm");
      const st = s12 * 60 + (+(m1 ?? 0) || 0) + (am.toLowerCase() === "pm" ? 720 : 0);
      const en = e12 * 60 + (+(m2 ?? 0) || 0) + (a2.toLowerCase() === "pm" ? 720 : 0);
      if (en > st) {
        out.time = st;
        out.length = en - st;
        mark(m, DATE);
        return " ";
      }
      return m;
    },
  );
  if (out.time == null)
    s = s.replace(
      /\s(?:at\s)?(\d{1,2})(?::(\d{2}))?\s?(am|pm)(?=\s)/i,
      (m, hh: string, mm: string | undefined, ap: string) => {
        if (+hh > 12) return m;
        out.time = (+hh % 12) * 60 + (+(mm ?? 0) || 0) + (ap.toLowerCase() === "pm" ? 720 : 0);
        mark(m, DATE);
        return " ";
      },
    );
  if (out.time == null)
    s = s.replace(/\s(?:at\s)?([01]?\d|2[0-3]):([0-5]\d)(?=\s)/, (m, hh: string, mm: string) => {
      out.time = +hh * 60 + +mm;
      mark(m, DATE);
      return " ";
    });
  if (out.time == null)
    s = s.replace(/\s(?:at\s)?noon(?=\s)/i, (m) => {
      out.time = 720;
      mark(m, DATE);
      return " ";
    });
  if (out.length == null)
    s = s.replace(
      /\s(\d+(?:\.\d+)?)\s?(h|hr|hrs|hours?)(?:\s?(\d+)\s?(?:m|min|mins))?(?=\s)/i,
      (m, a: string, _u: string, b: string | undefined) => {
        out.length = Math.round(parseFloat(a) * 60) + (b ? +b : 0);
        mark(m, LEN);
        return " ";
      },
    );
  if (out.length == null)
    s = s.replace(/\s(\d+)\s?(m|min|mins|minutes?)(?=\s)/i, (m, a: string) => {
      out.length = +a;
      mark(m, LEN);
      return " ";
    });
  let weekdayWord = false;
  s = s.replace(
    new RegExp(`\\s(?:on\\s)?(next\\s+)?(week|${DAYRX})(?=\\s)`, "i"),
    (m, nx: string | undefined, d: string) => {
      if (d.toLowerCase() === "week" && !nx) return m;
      const k = parseDayWord(d, !!nx);
      if (k) {
        out.day = k;
        weekdayWord = !nx && d.slice(0, 3).toLowerCase() in DAYW;
        mark(m, DATE);
        return " ";
      }
      return m;
    },
  );
  out.title = s.replace(/\s+/g, " ").trim();
  if (out.time != null && !out.day)
    out.day = out.time > nowMin() ? todayKey() : dkey(addDays(new Date(), 1));
  if (weekdayWord && out.time != null && out.day === todayKey() && out.time <= nowMin())
    out.day = dkey(addDays(new Date(), 7));
  return out;
}

export interface Segment {
  text: string;
  c?: string;
}

/** Splits the input into plain and highlighted runs for the inline highlight layer. */
export function highlight(text: string, marks: Mark[]): Segment[] {
  const ranges: { i: number; j: number; c: string }[] = [];
  for (const m of marks) {
    let from = 0,
      i: number;
    while (m.str && (i = text.indexOf(m.str, from)) >= 0) {
      const j = i + m.str.length;
      if (!ranges.some((r) => i < r.j && j > r.i)) {
        ranges.push({ i, j, c: m.c });
        break;
      }
      from = i + 1;
    }
  }
  ranges.sort((a, b) => a.i - b.i);
  const out: Segment[] = [];
  let p = 0;
  for (const r of ranges) {
    if (r.i > p) out.push({ text: text.slice(p, r.i) });
    out.push({ text: text.slice(r.i, r.j), c: r.c });
    p = r.j;
  }
  if (p < text.length) out.push({ text: text.slice(p) });
  return out;
}
