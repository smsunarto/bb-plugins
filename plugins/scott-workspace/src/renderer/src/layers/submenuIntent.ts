// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/renderer/src/layers/submenuIntent.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Unchanged apart from this header and formatting.
// Hover submenus for context menus: a value item (Tag, Move, Status…) opens a card beside the
// menu after a short rest, a safe triangle keeps that card open while the pointer heads for it, and the card flips to
// the left when the right edge has no room. Pure, so the timing and geometry are testable without a DOM.

export interface Pt {
  x: number;
  y: number;
}
export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}
export type Side = "right" | "left";
export type Tri = [Pt, Pt, Pt];

/** A pointer resting this long on a value item opens its card; a sweep across the menu opens nothing. */
export const OPEN_DELAY = 100;
/** While the pointer is in the safe triangle, an item it crosses takes over only after it rests there this long. */
export const GRACE = 300;
/** Space between the menu and its card. */
export const GAP = 4;
/** The card never comes closer than this to the window's edge. */
export const MARGIN = 8;

/** Where the card goes: beside the menu, its top level with the item, flipped left when it would cross the right edge. */
export function placeSubmenu(
  trigger: Box,
  menu: Box,
  size: { width: number; height: number },
  view: { width: number; height: number },
): { left: number; top: number; side: Side } {
  const right = menu.right + GAP,
    left = menu.left - GAP - size.width;
  const fitsRight = right + size.width <= view.width - MARGIN,
    fitsLeft = left >= MARGIN;
  const side: Side =
    fitsRight || (!fitsLeft && view.width - menu.right >= menu.left) ? "right" : "left";
  const x = side === "right" ? right : left;
  const top = Math.max(MARGIN, Math.min(trigger.top - GAP, view.height - size.height - MARGIN));
  return { left: Math.max(MARGIN, Math.min(x, view.width - size.width - MARGIN)), top, side };
}

/** The safe area: from the pointer to the card's near edge, top to bottom. */
export function safeTriangle(from: Pt, card: Box, side: Side): Tri {
  const x = side === "right" ? card.left : card.right;
  return [from, { x, y: card.top }, { x, y: card.bottom }];
}

export function inTriangle(p: Pt, [a, b, c]: Tri): boolean {
  const cross = (u: Pt, v: Pt, w: Pt) => (v.x - u.x) * (w.y - u.y) - (v.y - u.y) * (w.x - u.x);
  const d1 = cross(p, a, b),
    d2 = cross(p, b, c),
    d3 = cross(p, c, a);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

export interface IntentHost {
  /** The card that shows, or null. */
  open(index: number | null): void;
  /** The item the pointer now highlights. */
  highlight(index: number): void;
  /** Where the open card is, to aim the safe triangle at. */
  card(): { box: Box; side: Side } | null;
}

/**
 * The pointer side of a menu with submenus. `move` runs on every pointer move over an item: resting on a value item opens
 * its card after OPEN_DELAY; while a card is open, a move that heads into the triangle from the last point toward the
 * card keeps it open and the items it crosses dark, and only resting GRACE on one of them hands over.
 */
export class SubmenuIntent {
  shown: number | null = null;
  private last: Pt | null = null;
  private wait: ReturnType<typeof setTimeout> | undefined;
  private waitFor: number | null = null;
  private grace: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private host: IntentHost,
    private hasSub: (index: number) => boolean,
    private delay = OPEN_DELAY,
    private graceMs = GRACE,
  ) {}

  /** The pointer moved to `p` over item `index`. Returns whether that item takes the highlight. */
  move(index: number, p: Pt): boolean {
    const prev = this.last;
    this.last = p;
    if (this.shown === index) {
      this.settle();
      return true;
    }
    const card = this.shown !== null ? this.host.card() : null;
    if (
      card &&
      prev &&
      (prev.x !== p.x || prev.y !== p.y) &&
      inTriangle(p, safeTriangle(prev, card.box, card.side))
    ) {
      this.settle();
      this.grace = setTimeout(() => this.take(index), this.graceMs);
      return false;
    }
    this.take(index, false);
    return true;
  }

  /** The pointer is in the card: it stays, and nothing hands over. */
  enterCard(): void {
    this.settle();
    this.cancel();
  }

  /** The pointer left the menu for somewhere other than the card: a card still waiting to open doesn't. */
  leave(): void {
    this.settle();
    this.cancel();
    this.last = null;
  }

  /** Keyboard: open now. */
  openNow(index: number): void {
    this.settle();
    this.cancel();
    this.set(index);
  }

  close(): void {
    this.settle();
    this.cancel();
    this.set(null);
  }

  dispose(): void {
    this.settle();
    this.cancel();
  }

  /** `index` takes over: the card that showed closes, and a value item's opens after OPEN_DELAY, or now when `rested` already. */
  private take(index: number, rested = true): void {
    this.settle();
    if (rested) this.host.highlight(index);
    if (this.shown !== null && this.shown !== index) this.set(null);
    if (!this.hasSub(index)) return this.cancel();
    if (rested) return this.openNow(index);
    if (this.waitFor === index) return;
    this.cancel();
    this.waitFor = index;
    this.wait = setTimeout(() => {
      this.waitFor = null;
      this.set(index);
    }, this.delay);
  }

  private set(index: number | null): void {
    if (this.shown === index) return;
    this.shown = index;
    this.host.open(index);
  }

  private settle(): void {
    clearTimeout(this.grace);
    this.grace = undefined;
  }

  private cancel(): void {
    clearTimeout(this.wait);
    this.wait = undefined;
    this.waitFor = null;
  }
}
