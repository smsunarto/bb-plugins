import { describe, expect, test } from "bun:test";
import { chipState, oldFrom } from "../src/app/chip-state.ts";
import { parseForecast } from "../src/server/lib/codex-reset.ts";
import type { ResetReading } from "../src/shared/codex-reset-contract.ts";
import feed from "./fixtures/codex-reset-forecast.json";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The saved answer: "We will reset again tomorrow", by the end of Tuesday in California. */
const announced = parseForecast(feed);
const saidAt = Date.parse("2026-12-29T00:58:05Z");
const target = Date.parse("2026-12-30T07:59:59.999Z");
const quiet: ResetReading = { ...announced, promise: null };
const says = (reading: ResetReading, now: number) => {
  const { kind, value } = chipState(reading, now);
  return `${kind}: ${value}`;
};

describe("an announced reset, still ahead", () => {
  test.each([
    ["2026-12-29T10:30:49Z", "21h"],
    ["2026-12-29T00:58:05Z", "31h"],
    [target - HOUR, "1h"],
    [target - HOUR + 1, "59m"],
    [target - 90_000, "1m"],
    [target - 1, "1m"],
    [target - 48 * HOUR, "2d"],
    [target - 48 * HOUR + 1, "47h"],
  ])("at %s the chip reads %s", (now, value) => {
    expect(says(announced, new Date(now).getTime())).toBe(`countdown: ${value}`);
  });

  test("the time to the next change is exact, so the chip needs no other tick", () => {
    let now = Date.parse("2026-12-29T10:30:49Z");
    const seen: string[] = [];
    while (now < Infinity && seen.length < 200) {
      const { kind, value, changesAt } = chipState(announced, now);
      expect(changesAt).toBeGreaterThan(now);
      if (changesAt !== Infinity) expect(says(announced, changesAt - 1)).toBe(`${kind}: ${value}`);
      seen.push(value);
      now = changesAt;
    }
    const hours = Array.from({ length: 21 }, (_, index) => `${21 - index}h`);
    const minutes = Array.from({ length: 59 }, (_, index) => `${59 - index}m`);
    // The last minute keeps "1m" while its count goes from one to none.
    expect(seen).toEqual([...hours, ...minutes, "1m", "due"]);
  });

  test("the reset before the promise does not count as keeping it", () => {
    expect(announced.lastResetAt).toBeLessThan(saidAt);
    expect(says(announced, saidAt + MINUTE)).toBe("countdown: 31h");
  });

  test("a reset dated like the promise itself does not count as keeping it", () => {
    expect(says({ ...announced, lastResetAt: saidAt }, saidAt + HOUR)).toBe("countdown: 30h");
  });
});

test("past its target, a reset nobody confirmed is due, however late", () => {
  for (const late of [0, 1, HOUR, 30 * 24 * HOUR]) {
    expect(says(announced, target + late)).toBe("due: due");
  }
});

describe("a confirmed reset", () => {
  const landedAt = target - 5 * HOUR;
  const kept = { ...announced, lastResetAt: landedAt };
  test.each([
    [0, "1m ago"],
    [59 * MINUTE, "59m ago"],
    [2 * HOUR, "2h ago"],
    [6 * HOUR - 1, "5h ago"],
  ])("%i ms later reads %s, though the promise's target may be ahead", (later, value) => {
    expect(says(kept, landedAt + later)).toBe(`confirmed: ${value}`);
  });

  test("after a few hours shows the chance, and never the kept promise again", () => {
    for (const later of [6 * HOUR, 7 * HOUR, 48 * HOUR]) {
      expect(says(kept, landedAt + later)).toBe("chance: 43%");
    }
  });

  test("ends the promise, which is open until then", () => {
    expect(chipState(announced, target + HOUR).promise).toEqual(announced.promise);
    const vague = { ...announced, promise: { ...announced.promise!, targetAt: null } };
    expect(chipState(vague, saidAt + HOUR).promise).toEqual(vague.promise);
    for (const later of [HOUR, 48 * HOUR]) {
      expect(chipState(kept, landedAt + later).promise).toBeNull();
      expect(chipState({ ...vague, lastResetAt: landedAt }, landedAt + later).promise).toBeNull();
    }
  });

  test("shows without a promise, and not for a time that has not come", () => {
    expect(says({ ...quiet, lastResetAt: saidAt }, saidAt + 2 * HOUR)).toBe("confirmed: 2h ago");
    expect(says({ ...quiet, lastResetAt: saidAt + HOUR }, saidAt)).toBe("chance: 43%");
  });
});

describe("with nothing to count down to", () => {
  const later = saidAt + 7 * HOUR;
  test("the chip shows the front page's chance in 24 hours", () => {
    expect(says(quiet, later)).toBe("chance: 43%");
    expect(says({ ...quiet, chance24h: 0 }, later)).toBe("chance: 0%");
  });
  test("a promise that names no time counts as nothing to count down to", () => {
    const vague = { ...announced, promise: { ...announced.promise!, targetAt: null } };
    expect(says(vague, later)).toBe("chance: 43%");
  });
});

test("a reading is old an hour after it was read, or after the site stopped updating", () => {
  const readAt = announced.updatedAt + 10 * MINUTE;
  expect(oldFrom({ ...announced, updatedAt: readAt }, readAt)).toBe(readAt + HOUR);
  expect(oldFrom(announced, readAt)).toBe(announced.updatedAt + HOUR);
});
