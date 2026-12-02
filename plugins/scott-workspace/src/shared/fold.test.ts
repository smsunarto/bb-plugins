// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/fold.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import { foldText } from "./fold";

describe("foldText", () => {
  it("leaves an ordinary message whole", () => {
    expect(foldText("Merge it once green")).toBeNull();
    expect(foldText(Array.from({ length: 30 }, (_, i) => "line " + i).join("\n"))).toBeNull();
  });

  it("folds a pasted 59 KB log to its first 12 lines and counts the rest", () => {
    const log = Array.from(
      { length: 370 },
      (_, i) => "Line " + (i + 1) + ": " + "x".repeat(150),
    ).join("\n");
    const fold = foldText(log)!;
    expect(fold.preview.split("\n").length).toBeLessThanOrEqual(12);
    expect(fold.preview.length).toBeLessThanOrEqual(701);
    expect(fold.preview.endsWith("…")).toBe(true);
    expect(log.startsWith(fold.preview.slice(0, -1))).toBe(true);
    expect(fold.more).toMatch(/^Show more · 3\d\d more lines$/);
  });

  it("folds one very long line at a word and gives its size", () => {
    const wall = "word ".repeat(2000);
    const fold = foldText(wall)!;
    expect(fold.preview.length).toBeLessThanOrEqual(701);
    expect(fold.preview).toMatch(/word…$/);
    expect(fold.more).toBe("Show more · 10 KB");
  });
});
