import { describe, expect, test } from "vite-plus/test";
import {
  formatSnoozeTime,
  localDateTimeValue,
  parseLocalDateTime,
  snoozePresets,
  snoozeProblem,
  SNOOZE_MAX_MS,
} from "./snooze.ts";

/** A local time, so the presets read the same in any time zone. */
const local = (day: number, hour: number, minute = 0) =>
  new Date(2026, 10, day, hour, minute).getTime();

describe("snoozePresets", () => {
  test("a Wednesday morning: an hour, 6 PM, tomorrow 9 AM and Monday 9 AM", () => {
    // 2026-11-25 is a Wednesday.
    const now = local(25, 10, 15);
    expect(snoozePresets(now).map(({ id, label, at }) => ({ id, label, at }))).toEqual([
      { id: "hour", label: "In 1 hour", at: local(25, 11, 15) },
      { id: "later", label: "Later today", at: local(25, 18) },
      { id: "tomorrow", label: "Tomorrow 9 AM", at: local(26, 9) },
      { id: "monday", label: "Monday 9 AM", at: local(30, 9) },
    ]);
  });

  test("past 5 PM, Later today is three hours out", () => {
    const now = local(25, 17, 30);
    expect(snoozePresets(now)[1]).toEqual({
      id: "later",
      label: "In 3 hours",
      at: local(25, 20, 30),
    });
  });

  test("on a Monday the Monday preset is a week out and reads Next week", () => {
    // 2026-11-30 is a Monday.
    const presets = snoozePresets(local(30, 8));
    expect(presets.at(-1)).toEqual({ id: "week", label: "Next week", at: local(30 + 7, 9) });
    expect(new Set(presets.map((preset) => preset.at)).size).toBe(presets.length);
  });

  test("on a Sunday Monday is tomorrow, so only Tomorrow 9 AM is listed", () => {
    // 2026-11-29 is a Sunday.
    expect(snoozePresets(local(29, 12)).map(({ label, at }) => ({ label, at }))).toEqual([
      { label: "In 1 hour", at: local(29, 13) },
      { label: "Later today", at: local(29, 18) },
      { label: "Tomorrow 9 AM", at: local(30, 9) },
    ]);
  });

  test("lists no time twice, at any hour of any day in any time zone, clock changes included", () => {
    const zone = process.env["TZ"];
    const zones = new Set<number>();
    try {
      for (const tz of ["UTC", "America/New_York", "Asia/Kolkata", "Pacific/Apia", "Asia/Beirut"]) {
        process.env["TZ"] = tz;
        zones.add(new Date(0).getHours() * 60 + new Date(0).getMinutes());
        // Every hour of 2026, both clock changes of each zone in it.
        for (let now = Date.UTC(2026, 0, 1); now < Date.UTC(2027, 0, 1); now += 60 * 60_000) {
          const times = snoozePresets(now).map((preset) => preset.at);
          if (new Set(times).size !== times.length)
            throw new Error(`${tz} ${new Date(now).toString()}: ${times.join(" ")}`);
        }
      }
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
    // Each zone really applied.
    expect(zones.size).toBe(5);
  });
});

describe("snoozeProblem", () => {
  const now = local(25, 10);
  test("accepts a time ahead and within a year", () => {
    expect(snoozeProblem(now + 1, now)).toBeNull();
    expect(snoozeProblem(now + SNOOZE_MAX_MS, now)).toBeNull();
  });
  test("refuses the past, past a year, and not-a-time", () => {
    expect(snoozeProblem(now, now)).toMatch(/future/u);
    expect(snoozeProblem(now + SNOOZE_MAX_MS + 1, now)).toMatch(/year/u);
    expect(snoozeProblem(Number.NaN, now)).toMatch(/valid/u);
  });
});

test("a datetime-local value round-trips through local time", () => {
  const at = local(26, 9, 5);
  expect(localDateTimeValue(at)).toBe("2026-11-26T09:05");
  expect(parseLocalDateTime("2026-11-26T09:05")).toBe(at);
  expect(parseLocalDateTime("tomorrow")).toBeNaN();
});

test("a wake time reads by distance: a clock today, a weekday this week, a date after", () => {
  const now = local(25, 10);
  expect(formatSnoozeTime(local(25, 18), now)).not.toMatch(/Wed|Nov/u);
  expect(formatSnoozeTime(local(27, 9), now)).toMatch(/Fri/u);
  expect(formatSnoozeTime(local(25, 9) + 10 * 86_400_000, now)).toMatch(/Dec/u);
});
