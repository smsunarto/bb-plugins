// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/rowMeta.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// What a task row shows after its title: first tag, project, length, then one date chip
// last: the schedule, or the deadline when the task isn't scheduled, matching the task page's single
// date property. Desktop and mobile both render rows from this.
import type { Model } from "./model";
import { dayLabel, dur, fromKey, todayKey } from "./time";
import type { Project, Task } from "./types";

export interface RowDisplay {
  tags: boolean;
  project: boolean;
  length: boolean;
  due: boolean;
  when: boolean;
}

/** How urgent a date reads: red once missed, orange today, yellow in the next two days. */
export type DateTone = "late" | "today" | "soon" | "";

export function dateTone(day: string, today: string, missed = day < today): DateTone {
  if (missed) return "late";
  if (day === today) return "today";
  return (fromKey(day).getTime() - fromKey(today).getTime()) / 864e5 <= 2 ? "soon" : "";
}

export interface RowMeta {
  tag?: { name: string; color: string; more: number };
  project?: Project;
  length?: string;
  /** The deadline, only for tasks that aren't scheduled. */
  due?: { label: string; tone: DateTone };
  /** The schedule. */
  when?: { label: string; tone: DateTone };
}

/** `inProject`: the list already shows one project, so rows leave the project chip out. */
export function rowMeta(
  m: Model,
  t: Task,
  D: RowDisplay,
  inProject = false,
  today = todayKey(),
): RowMeta {
  const out: RowMeta = {};
  if (D.tags && t.tags.length)
    out.tag = { name: t.tags[0], color: m.tagColor(t.tags[0]), more: t.tags.length - 1 };
  const p = m.project(t.project);
  if (D.project && !inProject && p) out.project = p;
  if (D.length) out.length = dur(t.length);
  const when = m.whenLabel(t),
    whenDay = m.sessionOf(t)?.day ?? t.day;
  if (when && whenDay) {
    if (D.when)
      out.when = {
        label: when,
        tone: t.status === "done" ? "" : dateTone(whenDay, today, m.overdue(t)),
      };
  } else if (D.due && t.due && t.status !== "done") {
    out.due = { label: dayLabel(t.due), tone: dateTone(t.due, today) };
  }
  return out;
}
