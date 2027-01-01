import { describe, expect, test } from "vite-plus/test";
import { countdown } from "../src/app/countdown.ts";
import { parseForecast } from "../src/server/lib/codex-reset.ts";
import type { ResetReading } from "../src/shared/codex-reset-contract.ts";
import feed from "./fixtures/codex-reset-forecast.json";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** The saved answer: "We will reset again tomorrow", by the end of Tuesday in California. */
const announced = parseForecast(feed);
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
});
