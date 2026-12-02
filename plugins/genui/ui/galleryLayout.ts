// How big each gallery example is before it renders, so the gallery page is
// laid out at its final size on its first frame, a first visit included.
//
// galleryLayout.generated.ts is measured in a browser by
// scripts/measure-gallery.mjs: for every example and each column width in
// `widths`, the height of its whole entry and of its rendered UI alone, once
// everything it loads has arrived. `hash` is the spec's source it was
// measured from; gallery.test.ts fails when a spec changes without a new
// measurement. A height this browser measured itself (the user's fonts and
// settings) wins over the shipped one.
import { GALLERY_LAYOUT } from "./galleryLayout.generated";
import { forgetHeights, persistedStore } from "./reservedHeight";

export type GalleryLayout = {
  /** Column widths measured, in CSS px, ascending. */
  readonly widths: readonly number[];
  /** Per spec file: `sizes` holds [entry, block] heights for each width, flattened. */
  readonly entries: Readonly<
    Record<string, { readonly hash: string; readonly sizes: readonly number[] }>
  >;
};

/** Every example file the bundle was measured with, sorted: the gallery's names until the server lists them. */
export const GALLERY_FILES: readonly string[] = Object.keys(GALLERY_LAYOUT.entries).sort((a, b) =>
  a.localeCompare(b),
);

/** Height an example takes when neither this browser nor the manifest knows it. */
export const UNMEASURED_HEIGHT = 160;

/** The `[entry, block]` heights of `file` in a column `width` wide, interpolated between measured widths. */
export function shippedSize(
  file: string,
  width: number,
  layout: GalleryLayout = GALLERY_LAYOUT,
): { entry: number; block: number } | null {
  const sizes = layout.entries[file]?.sizes;
  const { widths } = layout;
  if (sizes === undefined || widths.length === 0 || sizes.length !== widths.length * 2) return null;
  const at = (index: number) => ({ entry: sizes[index * 2], block: sizes[index * 2 + 1] });
  if (width <= widths[0]) return at(0);
  const last = widths.length - 1;
  if (width >= widths[last]) return at(last);
  const upper = widths.findIndex((measured) => measured >= width);
  const low = at(upper - 1);
  const high = at(upper);
  const t = (width - widths[upper - 1]) / (widths[upper] - widths[upper - 1]);
  return {
    entry: Math.round(low.entry + (high.entry - low.entry) * t),
    block: Math.round(low.block + (high.block - low.block) * t),
  };
}

/** Where each example's entry height is kept as it last settled in this browser, at the column width it was laid out at. */
export const GALLERY_HEIGHTS_KEY = "bb.genui.gallery-heights.v2";
/** Each example's block key (its state in localStorage and its height in reservedHeight.ts) starts with this. */
export const GALLERY_BLOCK_PREFIX = "bb.genui.gallery-v2:";
/**
 * Earlier keys and block prefixes, dropped on first use: builds before v2
 * saved heights with Source or a Details open, which would hold a closed
 * example too tall.
 */
const RETIRED_KEYS = ["bb.genui.gallery-heights"];
const RETIRED_BLOCK_PREFIX = "bb.genui.gallery:";
const persisted = persistedStore(GALLERY_HEIGHTS_KEY, 400);
let retired = false;
const entryHeights = {
  store() {
    if (!retired) {
      retired = true;
      try {
        for (const key of RETIRED_KEYS) localStorage.removeItem(key);
        for (const key of Object.keys(localStorage))
          if (key.startsWith(RETIRED_BLOCK_PREFIX)) localStorage.removeItem(key);
      } catch {
        // Storage unavailable: nothing was kept under them either.
      }
      forgetHeights(RETIRED_BLOCK_PREFIX);
    }
    return persisted.store();
  },
  save: persisted.save,
};
/** Widths this close lay an example out alike (as in reservedHeight.ts). */
const WIDTH_TOLERANCE = 4;

/** The height to hold for `file` before it mounts in a column `width` wide: measured here, else shipped, else UNMEASURED_HEIGHT. */
export function reservedEntryHeight(file: string, width: number | null): number {
  if (width === null) return UNMEASURED_HEIGHT;
  const local = entryHeights.store().entry(file);
  if (local !== null && Math.abs(local[0] - width) <= WIDTH_TOLERANCE) return local[1];
  return shippedSize(file, width)?.entry ?? UNMEASURED_HEIGHT;
}

export function rememberEntryHeight(file: string, width: number, height: number): void {
  const store = entryHeights.store();
  const entry = store.entry(file);
  if (entry !== null && entry[0] === Math.round(width) && entry[1] === Math.round(height)) return;
  store.set(file, width, height);
  entryHeights.save();
}

/** Examples waiting to mount: on screen first, then those coming near, each in the order they arrived. */
const onScreen: (() => void)[] = [];
const comingNear: (() => void)[] = [];
let pumping = false;

/** Mounts the next queued example in a task of its own after the next frame, until none wait. */
function pump(): void {
  pumping = true;
  requestAnimationFrame(() =>
    setTimeout(() => {
      (onScreen.shift() ?? comingNear.shift())?.();
      if (onScreen.length + comingNear.length > 0) pump();
      else pumping = false;
    }, 0),
  );
}

/**
 * Queues `mount` for an example: one runs per task, after a frame, so the
 * page paints and answers input between them, and a jump that lands on
 * several examples never renders them all in one frame. `visible` ones go
 * before every example only coming near. Returns a function that takes
 * `mount` out of the queue.
 */
export function queueMount(mount: () => void, visible = false): () => void {
  const queue = visible ? onScreen : comingNear;
  queue.push(mount);
  if (!pumping) pump();
  return () => {
    const at = queue.indexOf(mount);
    if (at !== -1) queue.splice(at, 1);
  };
}
