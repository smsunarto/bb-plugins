import { describe, expect, it } from "vite-plus/test";
import { CodeHeights } from "./codeHeight";

describe("CodeHeights", () => {
  it("reserves a cold viewer by line count, then follows measured text and padding", () => {
    const store = new CodeHeights();
    expect([1, 4, 9, 40].map((lines) => store.placeholder(lines, 384))).toEqual([
      50, 104, 194, 384,
    ]);
    store.record(1, 54);
    expect(store.placeholder(1, 384)).toBe(54);
    store.record(4, 114);
    expect(store.placeholder(9, 384)).toBe(214);
  });

  it("round-trips through storage and skips what a damaged copy holds", () => {
    const store = new CodeHeights();
    store.record(1, 50);
    store.record(2, 68);
    expect(CodeHeights.read(store.serialize()).predict(3, 384)).toBe(86);
    const mixed = CodeHeights.read(
      JSON.stringify([
        [1, 50],
        [2, -4],
        ["3", 86],
        [4, "tall"],
        [0, 30],
      ]),
    );
    expect([mixed.predict(1, 384), mixed.predict(2, 384)]).toEqual([50, null]);
    expect(CodeHeights.read("{not json").predict(1, 384)).toBeNull();
  });
});
