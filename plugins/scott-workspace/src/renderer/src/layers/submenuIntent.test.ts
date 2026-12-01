// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/submenuIntent.test.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GAP,
  GRACE,
  inTriangle,
  MARGIN,
  OPEN_DELAY,
  placeSubmenu,
  safeTriangle,
  SubmenuIntent,
  type Box,
  type Side,
} from "./submenuIntent";

const view = { width: 1200, height: 800 };
const size = { width: 240, height: 200 };
const box = (left: number, top: number, width: number, height: number): Box => ({
  left,
  top,
  right: left + width,
  bottom: top + height,
});

describe("placing the card", () => {
  it("sits to the right of the menu, its top level with the item", () => {
    const menu = box(100, 100, 240, 300),
      trigger = box(104, 160, 232, 28);
    expect(placeSubmenu(trigger, menu, size, view)).toEqual({
      left: 340 + GAP,
      top: 160 - GAP,
      side: "right",
    });
  });

  it("flips to the left when the right edge has no room", () => {
    const menu = box(900, 100, 240, 300),
      trigger = box(904, 160, 232, 28);
    expect(placeSubmenu(trigger, menu, size, view)).toEqual({
      left: 900 - GAP - 240,
      top: 156,
      side: "left",
    });
  });

  it("stays inside the window near the bottom edge", () => {
    const menu = box(100, 500, 240, 290),
      trigger = box(104, 750, 232, 28);
    expect(placeSubmenu(trigger, menu, size, view).top).toBe(view.height - size.height - MARGIN);
  });

  it("takes the roomier side when neither fits, and keeps on screen", () => {
    const narrow = { width: 600, height: 800 };
    const placed = placeSubmenu(box(150, 160, 232, 28), box(146, 100, 240, 300), size, narrow);
    expect(placed.side).toBe("right");
    expect(placed.left + size.width).toBeLessThanOrEqual(narrow.width - MARGIN);
  });
});

describe("the safe triangle", () => {
  const card = box(344, 96, 240, 200);
  it("covers the straight paths from the pointer to every part of the card", () => {
    const tri = safeTriangle({ x: 300, y: 110 }, card, "right");
    expect(inTriangle({ x: 320, y: 135 }, tri)).toBe(true);
    expect(inTriangle({ x: 340, y: 100 }, tri)).toBe(true);
    expect(inTriangle({ x: 280, y: 135 }, tri)).toBe(false);
    expect(inTriangle({ x: 320, y: 60 }, tri)).toBe(false);
  });
  it("points left when the card flipped", () => {
    const left = box(100, 96, 240, 200);
    expect(inTriangle({ x: 360, y: 140 }, safeTriangle({ x: 380, y: 110 }, left, "left"))).toBe(
      true,
    );
    expect(inTriangle({ x: 400, y: 140 }, safeTriangle({ x: 380, y: 110 }, left, "left"))).toBe(
      false,
    );
  });
});

describe("hover intent", () => {
  // Item 0 (Tag) and item 2 (Move) open cards; item 1 (Rename) doesn't. Rows are 30px tall from y=100, menu x 100–340.
  let opened: (number | null)[],
    lit: number[],
    card: { box: Box; side: Side } | null,
    intent: SubmenuIntent;
  beforeEach(() => {
    vi.useFakeTimers();
    opened = [];
    lit = [];
    card = null;
    intent = new SubmenuIntent(
      {
        open: (i) => {
          opened.push(i);
          card = i === null ? null : { box: box(344, 96 + i * 30, 240, 200), side: "right" };
        },
        highlight: (i) => lit.push(i),
        card: () => card,
      },
      (i) => i !== 1,
    );
  });
  afterEach(() => {
    intent.dispose();
    vi.useRealTimers();
  });

  it(`opens a value item's card only after the pointer rests ${OPEN_DELAY} ms`, () => {
    expect(intent.move(0, { x: 200, y: 110 })).toBe(true);
    vi.advanceTimersByTime(OPEN_DELAY - 1);
    expect(opened).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(opened).toEqual([0]);
  });

  it("opens nothing when the pointer sweeps past", () => {
    intent.move(0, { x: 200, y: 110 });
    vi.advanceTimersByTime(40);
    intent.move(1, { x: 200, y: 140 });
    vi.advanceTimersByTime(40);
    intent.move(2, { x: 200, y: 170 });
    vi.advanceTimersByTime(40);
    intent.move(1, { x: 200, y: 140 });
    vi.advanceTimersByTime(OPEN_DELAY * 3);
    expect(opened).toEqual([]);
  });

  it("keeps the card open while the pointer cuts diagonally across another item toward it", () => {
    intent.move(0, { x: 300, y: 110 });
    vi.advanceTimersByTime(OPEN_DELAY);
    expect(intent.shown).toBe(0);
    expect(intent.move(1, { x: 320, y: 135 })).toBe(false);
    expect(intent.move(1, { x: 330, y: 150 })).toBe(false);
    vi.advanceTimersByTime(GRACE - 1);
    intent.enterCard();
    vi.advanceTimersByTime(GRACE * 2);
    expect(intent.shown).toBe(0);
    expect(opened).toEqual([0]);
    expect(lit).toEqual([]);
  });

  it(`hands over to the crossed item once the pointer stops in the triangle for ${GRACE} ms`, () => {
    intent.move(0, { x: 300, y: 110 });
    vi.advanceTimersByTime(OPEN_DELAY);
    intent.move(2, { x: 320, y: 172 });
    vi.advanceTimersByTime(GRACE);
    expect(lit).toEqual([2]);
    expect(opened).toEqual([0, null, 2]);
  });

  it("closes the card at once when the pointer moves away from it", () => {
    intent.move(0, { x: 300, y: 110 });
    vi.advanceTimersByTime(OPEN_DELAY);
    expect(intent.move(1, { x: 250, y: 140 })).toBe(true);
    expect(opened).toEqual([0, null]);
  });

  it("a card waiting to open doesn't once the pointer leaves the menu", () => {
    intent.move(0, { x: 200, y: 110 });
    intent.leave();
    vi.advanceTimersByTime(OPEN_DELAY * 2);
    expect(opened).toEqual([]);
  });

  it("opens straight away from the keyboard", () => {
    intent.openNow(2);
    expect(opened).toEqual([2]);
  });
});
