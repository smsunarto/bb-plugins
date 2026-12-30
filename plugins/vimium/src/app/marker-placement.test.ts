import { describe, expect, test } from "vite-plus/test";
import { placeMarkers, type MarkerBox } from "./marker-placement.ts";

const bounds = { left: 0, top: 0, right: 400, bottom: 300 };
const box = (left: number, top: number, pinned = false): MarkerBox => ({
  left,
  top,
  width: 20,
  height: 16,
  pinned,
});

function intersects(
  a: { left: number; top: number },
  b: { left: number; top: number },
  size = { width: 20, height: 16 },
): boolean {
  return (
    a.left < b.left + size.width &&
    b.left < a.left + size.width &&
    a.top < b.top + size.height &&
    b.top < a.top + size.height
  );
}

describe("placeMarkers", () => {
  test("leaves markers that do not touch at their targets", () => {
    expect(placeMarkers([box(10, 10), box(100, 10)], bounds)).toEqual([
      { left: 10, top: 10 },
      { left: 100, top: 10 },
    ]);
  });

  test("moves a colliding marker right of the one before it", () => {
    const [first, second] = placeMarkers([box(10, 10), box(14, 12)], bounds);
    expect(first).toEqual({ left: 10, top: 10 });
    expect(second).toEqual({ left: 32, top: 12 });
  });

  test("keeps a pinned marker in place and moves the other one", () => {
    const [plain, pinned] = placeMarkers([box(10, 10), box(12, 10, true)], bounds);
    expect(pinned).toEqual({ left: 12, top: 10 });
    expect(plain && pinned && intersects(plain, pinned)).toBe(false);
  });

  test("drops below when the row runs out of room", () => {
    const [, second] = placeMarkers([box(378, 10), box(380, 10)], bounds);
    expect(second).toEqual({ left: 380, top: 28 });
  });

  test("keeps markers inside the safe area", () => {
    const safe = { left: 0, top: 62, right: 440, bottom: 922 };
    expect(placeMarkers([box(10, 20), box(10, 950)], safe)).toEqual([
      { left: 10, top: 62 },
      { left: 10, top: 906 },
    ]);
  });

  test("a packed cluster ends with no intersecting pair", () => {
    const boxes = Array.from({ length: 12 }, (_, index) => box(40 + index * 3, 40 + (index % 3)));
    const placed = placeMarkers(boxes, bounds);
    for (const [i, a] of placed.entries())
      for (const b of placed.slice(i + 1)) expect(intersects(a, b)).toBe(false);
  });
});
