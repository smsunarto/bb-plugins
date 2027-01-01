// Compare's pixel work, kept free of the DOM so it can be tested: which
// pixels differ beyond a tolerance, the boxes around changed regions, and the
// view that frames one (the zoom and pan itself is zoomMath.ts).
import type { Size } from "../../../core/components/evidence/compare";
import { clampView, fitScale, type Placement, type Point, type View } from "../media/zoomMath";

/** The changed-pixel tint: a fixed red-magenta, the convention of pixel-diff tools, readable on light and dark pages. */
export const CHANGED_RGB = [255, 0, 80] as const;
export const CHANGED_COLOR = `rgb(${CHANGED_RGB.join(" ")})`;

/** Pick the nearest region in pane coordinates. Tiny regions can be closer
 * than a fingertip, so painted order must not decide which one receives a tap. */
export function regionAtPoint(
  regions: readonly Region[],
  placed: Placement,
  point: Point,
  touch: boolean,
): number | null {
  let best: number | null = null;
  let distance = Infinity;
  for (const [index, region] of regions.entries()) {
    const w = region.width * placed.scale;
    const h = region.height * placed.scale;
    const dx = Math.abs(point.x - placed.x - region.x * placed.scale - w / 2);
    const dy = Math.abs(point.y - placed.y - region.y * placed.scale - h / 2);
    const radius = touch ? 22 : 6;
    if (dx > Math.max(radius, w / 2 + 3) || dy > Math.max(radius, h / 2 + 3)) continue;
    const d = Math.hypot(Math.max(0, dx - w / 2), Math.max(0, dy - h / 2));
    if (d < distance) {
      best = index;
      distance = d;
    }
  }
  return best;
}

/** Per-channel tolerance (0-255) a fresh Compare starts with: anti-aliasing and JPEG noise stay quiet, a recoloured or moved element does not. */
export const DEFAULT_TOLERANCE = 8;
export const MAX_TOLERANCE = 64;

/**
 * One byte per pixel, shared across tolerance changes. The threshold is an
 * integer, so rounding a fractional premultiplied difference up preserves
 * the strict comparison. Most screenshots are completely opaque.
 */
export function pixelDeltas(
  a: ArrayLike<number>,
  b: ArrayLike<number>,
  width: number,
  height: number,
): Uint8Array {
  const deltas = new Uint8Array(width * height);
  for (let pixel = 0, offset = 0; pixel < deltas.length; pixel++, offset += 4) {
    const alphaA = a[offset + 3]!;
    const alphaB = b[offset + 3]!;
    if (alphaA === 255 && alphaB === 255) {
      deltas[pixel] = Math.max(
        Math.abs(a[offset]! - b[offset]!),
        Math.abs(a[offset + 1]! - b[offset + 1]!),
        Math.abs(a[offset + 2]! - b[offset + 2]!),
      );
    } else {
      const largest = Math.max(
        Math.abs(alphaA - alphaB) * 255,
        Math.abs(a[offset]! * alphaA - b[offset]! * alphaB),
        Math.abs(a[offset + 1]! * alphaA - b[offset + 1]! * alphaB),
        Math.abs(a[offset + 2]! * alphaA - b[offset + 2]! * alphaB),
      );
      deltas[pixel] = Math.ceil(largest / 255);
    }
  }
  return deltas;
}

export interface Region {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** Changed pixels inside. */
  readonly pixels: number;
}

/**
 * Boxes around the pixels with a difference above the tolerance: pixels are binned into `cell`-px
 * cells, touching cells and cells with up to `gap` empty cells between them join one region (so a changed
 * word is one box, not one per letter), each box is fitted tightly to its
 * pixels, and boxes that overlap merge. Largest first; past `max`, `more`
 * counts the regions left out.
 */
export function changedRegions(
  deltas: Uint8Array,
  width: number,
  height: number,
  {
    cell = 8,
    gap = 2,
    max = 40,
    tolerance = 0,
  }: { cell?: number; gap?: number; max?: number; tolerance?: number } = {},
): { regions: Region[]; more: number; changed: number } {
  const columns = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const cells = columns * rows;
  if (cells === 0) return { regions: [], more: 0, changed: 0 };
  let changed = 0;
  // Per cell: changed count and the tight bounds of its changed pixels.
  const count = new Uint32Array(cells);
  const bounds = new Int32Array(cells * 4);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    const cellRow = Math.floor(y / cell) * columns;
    for (let x = 0; x < width; x++) {
      if (deltas[row + x]! <= tolerance) continue;
      changed++;
      const index = cellRow + Math.floor(x / cell);
      const at = index * 4;
      if (count[index] === 0) {
        bounds[at] = x;
        bounds[at + 1] = y;
        bounds[at + 2] = x;
        bounds[at + 3] = y;
      } else {
        if (x < bounds[at]!) bounds[at] = x;
        if (x > bounds[at + 2]!) bounds[at + 2] = x;
        bounds[at + 3] = y;
      }
      count[index]!++;
    }
  }

  let boxes: { x0: number; y0: number; x1: number; y1: number; pixels: number }[] = [];
  const seen = new Uint8Array(cells);
  const queue: number[] = [];
  for (let start = 0; start < cells; start++) {
    if (count[start] === 0 || seen[start] === 1) continue;
    seen[start] = 1;
    queue.length = 0;
    queue.push(start);
    const box = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, pixels: 0 };
    for (let head = 0; head < queue.length; head++) {
      const index = queue[head]!;
      const at = index * 4;
      box.x0 = Math.min(box.x0, bounds[at]!);
      box.y0 = Math.min(box.y0, bounds[at + 1]!);
      box.x1 = Math.max(box.x1, bounds[at + 2]!);
      box.y1 = Math.max(box.y1, bounds[at + 3]!);
      box.pixels += count[index]!;
      const cx = index % columns;
      const cy = (index - cx) / columns;
      // Neighbours touch at distance 1; `gap` empty cells may sit between two that still join.
      const reach = gap + 1;
      for (let ny = Math.max(0, cy - reach); ny <= Math.min(rows - 1, cy + reach); ny++) {
        for (let nx = Math.max(0, cx - reach); nx <= Math.min(columns - 1, cx + reach); nx++) {
          const next = ny * columns + nx;
          if (count[next] === 0 || seen[next] === 1) continue;
          seen[next] = 1;
          queue.push(next);
        }
      }
    }
    boxes.push(box);
  }

  // Tight boxes of neighbouring components can still overlap: merge until none do.
  for (let merged = true; merged;) {
    merged = false;
    const next: typeof boxes = [];
    for (const box of boxes) {
      const hit = next.find(
        (other) =>
          box.x0 <= other.x1 && other.x0 <= box.x1 && box.y0 <= other.y1 && other.y0 <= box.y1,
      );
      if (hit === undefined) {
        next.push({ ...box });
        continue;
      }
      hit.x0 = Math.min(hit.x0, box.x0);
      hit.y0 = Math.min(hit.y0, box.y0);
      hit.x1 = Math.max(hit.x1, box.x1);
      hit.y1 = Math.max(hit.y1, box.y1);
      hit.pixels += box.pixels;
      merged = true;
    }
    boxes = next;
  }

  boxes.sort((a, b) => b.pixels - a.pixels || a.y0 - b.y0 || a.x0 - b.x0);
  return {
    regions: boxes.slice(0, max).map((box) => ({
      x: box.x0,
      y: box.y0,
      width: box.x1 - box.x0 + 1,
      height: box.y1 - box.y0 + 1,
      pixels: box.pixels,
    })),
    more: Math.max(0, boxes.length - max),
    changed,
  };
}

/** A share of pixels as people read it: whole from 10%, one decimal from 1%, two significant digits below; never "0%" for a change. */
export function formatPixelShare(changed: number, total: number): string {
  if (!(total > 0) || changed <= 0) return "0%";
  const percent = (changed / total) * 100;
  if (percent >= 10) return `${Math.round(percent)}%`;
  if (percent >= 1) return `${Number(percent.toFixed(1))}%`;
  return `${Number(percent.toPrecision(2))}%`;
}

// ---------------------------------------------------------------------------
// The view of a changed region

/**
 * The view that shows `region` (image pixels) as large as it fits with a
 * margin of half its size around it, and never less than 96×64 image pixels,
 * so a changed letter keeps the words around it.
 */
export function viewOfRegion(region: Region, pane: Size, image: Size): View {
  const fit = fitScale(pane, image);
  const width = Math.max(region.width * 2, 96);
  const height = Math.max(region.height * 2, 64);
  const zoom = Math.min(pane.width / width, pane.height / height) / fit;
  return clampView(
    {
      zoom,
      cx: (region.x + region.width / 2) / image.width,
      cy: (region.y + region.height / 2) / image.height,
    },
    pane,
    image,
  );
}

/** The largest pixel count the difference is computed at; a bigger reference is compared scaled down, and says so. */
export const MAX_DIFF_PIXELS = 8_000_000;

/** The grid the difference is computed on: the reference's own size, or scaled down to MAX_DIFF_PIXELS. */
export function diffGrid(reference: Size): Size & { readonly scale: number } {
  const pixels = reference.width * reference.height;
  const scale = pixels > MAX_DIFF_PIXELS ? Math.sqrt(MAX_DIFF_PIXELS / pixels) : 1;
  return {
    width: Math.max(1, Math.round(reference.width * scale)),
    height: Math.max(1, Math.round(reference.height * scale)),
    scale,
  };
}
