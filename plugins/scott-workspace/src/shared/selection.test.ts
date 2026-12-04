// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/selection.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { describe, expect, it } from "vitest";
import {
  extend,
  isTaskKey,
  NO_PICKS,
  parseKey,
  prunePicks,
  rangeTo,
  selectAll,
  subKey,
  toggleRow,
  type Picks,
} from "./selection";

const rows = ["a", "b", "b:0", "b:1", "c", "d", "e"];

describe("row keys", () => {
  it("names subtask rows by task and subtask id, and tells them from tasks", () => {
    expect(subKey("b", "s_1")).toBe("b:s_1");
    expect(parseKey("b:s_1")).toEqual({ task: "b", sub: "s_1" });
    // A subtask without an id yet is named by its place, which no write takes.
    expect(subKey("b", undefined, 2)).toBe("b:#2");
    expect(parseKey("b")).toEqual({ task: "b" });
    expect(isTaskKey("b")).toBe(true);
    expect(isTaskKey("b:0")).toBe(false);
  });
});

describe("toggle", () => {
  it("picks a row, unpicks it again, and anchors on it each time", () => {
    const one = toggleRow(NO_PICKS, "c");
    expect(one).toEqual({ picked: ["c"], anchor: "c" });
    const two = toggleRow(one, "b:0");
    expect(two).toEqual({ picked: ["c", "b:0"], anchor: "b:0" });
    expect(toggleRow(two, "c")).toEqual({ picked: ["b:0"], anchor: "c" });
  });
});

describe("range", () => {
  it("picks every row from the anchor to the clicked row, subtask rows included, in either direction", () => {
    const s = toggleRow(NO_PICKS, "b");
    expect(rangeTo(s, rows, "d").picked).toEqual(["b", "b:0", "b:1", "c", "d"]);
    expect(rangeTo(toggleRow(NO_PICKS, "d"), rows, "b").picked).toEqual([
      "d",
      "b",
      "b:0",
      "b:1",
      "c",
    ]);
  });

  it("keeps rows picked earlier and keeps the anchor, so a second ⇧-click re-aims from the same row", () => {
    const s: Picks = { picked: ["e", "a"], anchor: "a" };
    const first = rangeTo(s, rows, "c");
    expect(first).toEqual({ picked: ["e", "a", "b", "b:0", "b:1", "c"], anchor: "a" });
    expect(rangeTo(first, rows, "d").picked).toEqual(["e", "a", "b", "b:0", "b:1", "c", "d"]);
  });

  it("starts from the focused row when nothing is picked, and just picks the row with neither", () => {
    expect(rangeTo(NO_PICKS, rows, "c", "a")).toEqual({
      picked: ["a", "b", "b:0", "b:1", "c"],
      anchor: "a",
    });
    expect(rangeTo(NO_PICKS, rows, "c")).toEqual({ picked: ["c"], anchor: "c" });
  });

  it("ignores an anchor that is no longer shown and a row that is not in the list", () => {
    expect(rangeTo({ picked: ["zz"], anchor: "zz" }, rows, "b", "a").picked).toEqual([
      "zz",
      "a",
      "b",
    ]);
    const s = toggleRow(NO_PICKS, "a");
    expect(rangeTo(s, rows, "gone")).toBe(s);
  });
});

describe("select all and clear", () => {
  it("picks every row shown, anchored on the first", () => {
    expect(selectAll(["a", "c", "e"])).toEqual({ picked: ["a", "c", "e"], anchor: "a" });
    expect(selectAll([])).toEqual(NO_PICKS);
  });

  it("drops picks whose row is gone, and the anchor with them", () => {
    const s: Picks = { picked: ["a", "b:1", "c"], anchor: "b:1" };
    expect(prunePicks(s, () => true)).toBe(s);
    expect(prunePicks(s, (k) => k !== "b:1")).toEqual({ picked: ["a", "c"], anchor: null });
    expect(prunePicks(s, () => false)).toEqual(NO_PICKS);
  });
});

describe("⇧↑ / ⇧↓", () => {
  const list = ["a", "b", "c", "d"];
  it("grows the run from the focused row, then shrinks it when stepping back", () => {
    let r = extend(NO_PICKS, list, "b", 1);
    expect(r).toEqual({ picks: { picked: ["b", "c"], anchor: "b" }, focus: "c" });
    r = extend(r.picks, list, r.focus, 1);
    expect(r.picks.picked).toEqual(["b", "c", "d"]);
    r = extend(r.picks, list, r.focus, -1);
    expect(r).toEqual({ picks: { picked: ["b", "c"], anchor: "b" }, focus: "c" });
    r = extend(r.picks, list, r.focus, -1);
    expect(r).toEqual({ picks: { picked: ["b"], anchor: "b" }, focus: "b" });
    r = extend(r.picks, list, r.focus, -1);
    expect(r).toEqual({ picks: { picked: ["b", "a"], anchor: "b" }, focus: "a" });
  });

  it("starts at the first or last row with no focus, and stops at the ends", () => {
    expect(extend(NO_PICKS, list, null, 1)).toEqual({
      picks: { picked: ["a"], anchor: "a" },
      focus: "a",
    });
    expect(extend(NO_PICKS, list, null, -1).focus).toBe("d");
    expect(extend(NO_PICKS, list, "d", 1)).toEqual({
      picks: { picked: ["d"], anchor: "d" },
      focus: "d",
    });
  });
});
