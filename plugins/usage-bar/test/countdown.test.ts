import { describe, expect, test } from "vite-plus/test";
import { countdown, oldFrom } from "../src/app/countdown.ts";
import { parseForecast } from "../src/server/lib/codex-reset.ts";
import type { ResetReading } from "../src/shared/codex-reset-contract.ts";
import feed from "./fixtures/codex-reset-forecast.json";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The saved answer: "We will reset again tomorrow", by the end of Tuesday in California. */
const announced = parseForecast(feed);
const saidAt = Date.parse("2026-12-29T00:58:05Z");
const target = Date.parse("2026-12-30T07:59:59.999Z");
const says = (reading: ResetReading, now: number) => countdown(reading, now)?.value ?? null;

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
    expect(says(announced, new Date(now).getTime())).toBe(value);
  });

  test("the time to the next change is exact, so the countdown needs no other tick", () => {
    const start = Date.parse("2026-12-29T10:30:49Z");
    const seen: string[] = [];
    let now = start;
    for (let left = countdown(announced, now); left; left = countdown(announced, now)) {
      expect(left.changesAt).toBeGreaterThan(now);
      expect(says(announced, left.changesAt - 1)).toBe(left.value);
      seen.push(left.value);
      now = left.changesAt;
    }
    const hours = Array.from({ length: 21 }, (_, index) => `${21 - index}h`);
    const minutes = Array.from({ length: 59 }, (_, index) => `${59 - index}m`);
    // The last minute keeps "1m" while its count goes from one to none.
    expect(seen).toEqual([...hours, ...minutes, "1m"]);
    expect(now).toBe(target);
  });
});

describe("there is no countdown", () => {
  const absent = (reading: ResetReading, ...times: number[]) => {
    for (const now of times) expect(countdown(reading, now)).toBeNull();
  };

  test("with nothing promised", () => {
    absent({ ...announced, promise: null }, saidAt, saidAt + 7 * HOUR);
  });

  test("when the promise names no time", () => {
    absent({ ...announced, promise: { ...announced.promise!, targetAt: null } }, saidAt + HOUR);
  });

  test("from the promised time on", () => {
    expect(says(announced, target - 1)).toBe("1m");
    absent(announced, target, target + 1, target + HOUR, target + 30 * 24 * HOUR);
  });

  test("once a reset has landed, though the promised time may be ahead", () => {
    const landedAt = target - 5 * HOUR;
    const kept = { ...announced, lastResetAt: landedAt };
    absent(kept, landedAt, landedAt + HOUR, target - 1, target + HOUR);
    // A reset before the promise is an earlier one, and one far in the future is a wrong clock.
    expect(says({ ...announced, lastResetAt: saidAt - 1 }, target - 2 * HOUR)).toBe("2h");
    expect(says(kept, landedAt - HOUR)).toBe("6h");
  });
});

test("a reading is old an hour after it was read, or after the site stopped updating", () => {
  const readAt = announced.updatedAt + 10 * MINUTE;
  expect(oldFrom({ ...announced, updatedAt: readAt }, readAt)).toBe(readAt + HOUR);
  expect(oldFrom(announced, readAt)).toBe(announced.updatedAt + HOUR);
});
