import { describe, expect, it } from "vite-plus/test";
import {
  addItem,
  isoDate,
  itemProblem,
  radioOptions,
  ratingMax,
  ratingValue,
  replaceItem,
  starFill,
  stepBy,
  stepRange,
  stepperValue,
} from "./fieldLogic";

describe("stepBy", () => {
  it("keeps a preset value's finer precision", () => {
    expect(stepBy(1.25, 1, stepRange(null, null, 1))).toBe(2.25);
  });
});

describe("stepperValue", () => {
  it("starts from min, else 0, and clamps a preset state", () => {
    expect(stepperValue(null, stepRange(2, 8, 1))).toBe(2);
    expect(stepperValue(undefined, stepRange(null, null, 1))).toBe(0);
    expect(stepperValue(-3, stepRange(null, 5, 1))).toBe(-3);
    expect(stepperValue(12, stepRange(0, 10, 1))).toBe(10);
    expect(stepperValue("7", stepRange(1, 10, 1))).toBe(1);
  });
});

describe("radioOptions", () => {
  it("accepts scalars and {value, detail?} objects and drops the rest", () => {
    expect(
      radioOptions([
        "a",
        2,
        null,
        { value: "b", detail: "Second" },
        { value: "c" },
        { detail: "x" },
        ["d"],
      ]),
    ).toEqual([
      { value: "a", detail: null },
      { value: 2, detail: null },
      { value: null, detail: null },
      { value: "b", detail: "Second" },
      { value: "c", detail: null },
    ]);
  });
});

describe("list editing", () => {
  it("rejects empty drafts and duplicates, comparing entries as text", () => {
    expect(itemProblem(["a"], "   ")).toBe("empty");
    expect(itemProblem(["a"], " a ")).toBe("duplicate");
    expect(itemProblem([3], "3")).toBe("duplicate");
    expect(addItem(["a"], "a")).toBeNull();
    expect(addItem([], "")).toBeNull();
  });

  it("replaces an entry in place under the same rules, ignoring the entry itself", () => {
    expect(replaceItem(["a", "b"], 0, " c ")).toEqual(["c", "b"]);
    expect(replaceItem(["a", "b"], 0, "b")).toBeNull();
    expect(replaceItem(["a", "b"], 0, " ")).toBeNull();
    expect(replaceItem(["a", "b"], 0, " a ")).toBeNull();
    expect(replaceItem(["a", "b"], 5, "c")).toBeNull();
  });
});

describe("isoDate", () => {
  it("accepts real yyyy-mm-dd dates only", () => {
    expect(isoDate("2026-02-28")).toBe("2026-02-28");
    expect(isoDate("2024-02-29")).toBe("2024-02-29");
    expect(isoDate("2026-02-29")).toBeNull();
    expect(isoDate("2026-13-01")).toBeNull();
    expect(isoDate("2026-1-01")).toBeNull();
    expect(isoDate("2026-01-01T00:00")).toBeNull();
    expect(isoDate(20260101)).toBeNull();
    expect(isoDate(null)).toBeNull();
  });
});

describe("rating", () => {
  it("clamps the star count to whole stars from 1 to 10, default 5", () => {
    expect(ratingMax(undefined)).toBe(5);
    expect(ratingMax(0)).toBe(1);
    expect(ratingMax(40)).toBe(10);
    expect(ratingMax(3.6)).toBe(4);
  });

  it("clamps the value to 0..max", () => {
    expect(ratingValue(null, 5)).toBe(0);
    expect(ratingValue(-1, 5)).toBe(0);
    expect(ratingValue(9, 5)).toBe(5);
    expect(ratingValue(3.5, 5)).toBe(3.5);
  });

  it("fills stars up to the value, with a partial star for fractions", () => {
    expect([1, 2, 3, 4, 5].map((star) => starFill(3.5, star))).toEqual([1, 1, 1, 0.5, 0]);
  });
});
