// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/time.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { daysBetween, dkey, plusDays, shiftDays, whenAt } from "./time";

describe("moving by whole days", () => {
  it("counts calendar days between date keys, in either direction", () => {
    expect(daysBetween("2026-10-14", "2026-10-14")).toBe(0);
    expect(daysBetween("2026-10-14", "2026-10-17")).toBe(3);
    expect(daysBetween("2026-10-17", "2026-10-14")).toBe(-3);
    expect(daysBetween("2026-10-29", "2026-11-03")).toBe(5);
    expect(daysBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(daysBetween("2026-03-07", "2026-03-09")).toBe(2);
  });

  it("adds days to a date key across month and year ends", () => {
    expect(plusDays("2026-10-14", 2)).toBe("2026-10-16");
    expect(plusDays("2026-10-31", 1)).toBe("2026-11-01");
    expect(plusDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(plusDays("2026-03-01", -1)).toBe("2026-02-28");
    expect(plusDays("2026-11-02", 0)).toBe("2026-11-02");
  });

  it("keeps the local time of day when shifting an instant", () => {
    const t = new Date(2026, 9, 14, 9, 30).getTime();
    const moved = new Date(shiftDays(t, 3));
    expect(dkey(moved)).toBe("2026-10-17");
    expect([moved.getHours(), moved.getMinutes()]).toEqual([9, 30]);
    expect(dkey(new Date(shiftDays(t, -14)))).toBe("2026-09-30");
  });

  it("keeps the local time of day across a DST change", () => {
    for (const [from, n] of [
      [new Date(2026, 9, 30, 9, 0), 3],
      [new Date(2026, 2, 6, 17, 45), 3],
      [new Date(2026, 10, 2, 23, 15), -4],
    ] as const) {
      const moved = new Date(shiftDays(from.getTime(), n));
      expect(daysBetween(dkey(from), dkey(moved))).toBe(n);
      expect([moved.getHours(), moved.getMinutes()]).toEqual([from.getHours(), from.getMinutes()]);
    }
  });

  it("moves an event by the days between the grabbed and dropped cells, keeping its length", () => {
    const start = new Date(2026, 9, 14, 22, 0).getTime(),
      end = new Date(2026, 9, 15, 1, 0).getTime();
    const n = daysBetween("2026-10-15", "2026-10-20");
    const s = shiftDays(start, n),
      e = shiftDays(end, n);
    expect(dkey(new Date(s))).toBe("2026-10-19");
    expect(dkey(new Date(e))).toBe("2026-10-20");
    expect(e - s).toBe(end - start);
  });
});

describe("when something happened, in a sentence", () => {
  it("says the time today, and the day too for an earlier one", () => {
    const now = new Date(2026, 10, 24, 16, 5).getTime();
    expect(whenAt(new Date(2026, 10, 24, 14, 32).getTime(), now)).toBe("at 2:32 PM");
    expect(whenAt(new Date(2026, 10, 24, 0, 7).getTime(), now)).toBe("at 12:07 AM");
    expect(whenAt(new Date(2026, 10, 23, 9, 0).getTime(), now)).toBe("on Nov 23 at 9:00 AM");
  });
});
