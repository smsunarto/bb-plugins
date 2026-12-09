import { describe, expect, test } from "vitest";
import { askAdvice, askAdviceCodes } from "./ask-advice.ts";

const TWO = ["Redis", "SQLite"];

describe("askAdvice", () => {
  test("a clear ask with buttons gets no tip", () => {
    expect(askAdvice("Pick the cache backend", "Builds re-download deps.", TWO)).toBeNull();
  });

  test("choices spelled out in prose with no buttons", () => {
    expect(askAdviceCodes("Which cache?", "Options: (a) Redis (b) SQLite", [])).toEqual([
      "prose_choices",
    ]);
    expect(askAdvice("Pick one", 'Reply "yes" to go ahead', [])).toMatch(/--option/u);
    // With buttons given, prose naming them is fine.
    expect(askAdviceCodes("Pick one", "Option A is Redis.", TWO)).toEqual([]);
  });

  test("raw ids or hashes in the ask line, but not in code, links or the detail", () => {
    expect(askAdviceCodes("Retry thr_a4jv5rae68 now", "d", TWO)).toEqual(["raw_ids"]);
    expect(askAdviceCodes("Ship 99067ca2ac4a992b", "d", TWO)).toEqual(["raw_ids"]);
    expect(askAdviceCodes("Drop 123e4567-e89b-12d3-a456-426614174000", "d", TWO)).toEqual([
      "raw_ids",
    ]);
    expect(askAdviceCodes("Retry `thr_a4jv5rae68` now", "d", TWO)).toEqual([]);
    expect(askAdviceCodes("Open https://x.dev/99067ca2ac4a992b", "d", TWO)).toEqual([]);
    expect(askAdviceCodes("Pick one", "thr_a4jv5rae68 failed", TWO)).toEqual([]);
  });

  test("a long detail with no line breaks reads as a wall; the same with structure does not", () => {
    const wall = "word ".repeat(150);
    expect(askAdviceCodes("Pick one", wall, TWO)).toEqual(["wall_of_text"]);
    expect(askAdviceCodes("Pick one", `${wall}\n- and a list`, TWO)).toEqual([]);
  });

  test("only the highest-priority tip is said", () => {
    const codes = askAdviceCodes("Retry thr_a4jv5rae68", `Choose: ${"x ".repeat(400)}`, []);
    expect(codes).toEqual(["prose_choices", "raw_ids", "wall_of_text"]);
    expect(askAdvice("Retry thr_a4jv5rae68", `Choose: ${"x ".repeat(400)}`, [])).toMatch(
      /--option/u,
    );
  });

  test("a huge detail is scanned in bounded time", () => {
    const huge = `${"a".repeat(1_000_000)}`;
    const started = performance.now();
    askAdviceCodes("Pick one", huge, TWO);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
