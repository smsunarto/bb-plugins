/**
 * The annotation document: shapes drawn over one image, and the undo history.
 *
 * Every coordinate is in the image's natural pixels, so the editor (a canvas
 * scaled to fit) and the PNG burn draw the same thing, and the positions
 * listed for the agent are exact. Pin numbers are not stored:
 * a pin's number is its place among the pins, so deleting one renumbers the
 * rest. The original image is never part of this state.
 */

/**
 * Annotation ink: four fixed, saturated colours rather than theme tokens,
 * because they are burned into the PNG the agent reads and must stand out on
 * light and dark screenshots alike, whatever theme drew the editor. Every
 * mark also gets a dark halo (see `HALO`), and pin numbers take the ink of
 * `labelInk`, so each colour stays legible on any background.
 */
export const COLORS = ["red", "yellow", "green", "blue"] as const;
export type ColorId = (typeof COLORS)[number];

export const COLOR_HEX: Readonly<Record<ColorId, string>> = {
  red: "#e5222b",
  yellow: "#ffc21a",
  green: "#1f9d48",
  blue: "#1f6fe5",
};

export const COLOR_LABEL: Readonly<Record<ColorId, string>> = {
  red: "Red",
  yellow: "Yellow",
  green: "Green",
  blue: "Blue",
};

/** The ring around every pin, so a pin stands off its own colour. */
export const PIN_RING = "#ffffff";

/** The dark halo under every mark, in the editor and the PNG. */
export const HALO = "rgba(0, 0, 0, 0.5)";

const DARK_INK = "#111111";
const LIGHT_INK = "#ffffff";

/** WCAG relative luminance of a `#rrggbb` colour. */
export function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
}

export function contrast(a: string, b: string): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (light + 0.05) / (dark + 0.05);
}

/** The number's ink on a pin of `color`: whichever of near-black and white contrasts more. */
export function labelInk(color: ColorId): string {
  const fill = COLOR_HEX[color];
  return contrast(fill, DARK_INK) >= contrast(fill, LIGHT_INK) ? DARK_INK : LIGHT_INK;
}

/** Limits the UI enforces, so a long draft never fails after the upload. */
export const MAX_PINS = 50;
export const MAX_COMMENT_LENGTH = 500;
export const MAX_TEXT_LENGTH = 200;

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Size {
  readonly width: number;
  readonly height: number;
}

interface ShapeBase {
  readonly id: string;
  readonly color: ColorId;
}
export interface RectShape extends ShapeBase {
  readonly kind: "rect";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}
export interface TextShape extends ShapeBase {
  readonly kind: "text";
  readonly x: number;
  readonly y: number;
  readonly text: string;
}
export interface PinShape extends ShapeBase {
  readonly kind: "pin";
  readonly x: number;
  readonly y: number;
  readonly comment: string;
}
export type Shape = RectShape | TextShape | PinShape;

/** Stroke, type and pin sizes for an image, so marks read the same on a phone shot and a 4K one. */
export function metrics({ width, height }: Size) {
  const unit = Math.max(1, Math.min(width, height) / 400);
  return {
    stroke: Math.max(2, Math.round(unit * 3)),
    fontSize: Math.max(14, Math.round(unit * 20)),
    pinRadius: Math.max(11, Math.round(unit * 14)),
    /** A drag shorter than this, in image pixels, is a tap, not a rectangle. */
    minDrag: Math.max(4, Math.round(unit * 6)),
  };
}

export const TEXT_LINE_HEIGHT = 1.25;
export const FONT_FAMILY = "ui-sans-serif, system-ui, sans-serif";
export const textFont = (fontSize: number) => `600 ${fontSize}px ${FONT_FAMILY}`;
export const haloWidth = (fontSize: number) => Math.max(2, fontSize / 8);

/** Width of `text` set in `textFont(fontSize)`; the editor and the burn pass the same canvas measure. */
export type Measure = (text: string, fontSize: number) => number;

export interface TextLayout {
  readonly lines: readonly string[];
  readonly width: number;
  readonly height: number;
}

/** Break one paragraph into lines no wider than `maxWidth`: at spaces, else between characters (CJK, long words). */
function wrapParagraph(
  paragraph: string,
  fontSize: number,
  maxWidth: number,
  measure: Measure,
): string[] {
  const lines: string[] = [];
  let line = "";
  for (const token of paragraph.match(/\S+\s*|\s+/g) ?? [""]) {
    if (measure(line + token.trimEnd(), fontSize) <= maxWidth) {
      line += token;
      continue;
    }
    if (line.trim()) lines.push(line.trimEnd());
    line = "";
    for (const char of token) {
      if (line && measure(line + char, fontSize) > maxWidth) {
        lines.push(line.trimEnd());
        line = "";
      }
      line += char;
    }
  }
  lines.push(line.trimEnd());
  return lines;
}

/** How a text mark sets: wrapped to `maxWidth`, with its box. */
export function layoutText(
  text: string,
  fontSize: number,
  maxWidth: number,
  measure: Measure,
): TextLayout {
  const lines = text
    .split("\n")
    .flatMap((paragraph) => wrapParagraph(paragraph, fontSize, maxWidth, measure));
  const width = Math.max(fontSize / 2, ...lines.map((line) => measure(line, fontSize)));
  return { lines, width, height: lines.length * fontSize * TEXT_LINE_HEIGHT };
}

/** A text mark wraps at the image's right edge, but never narrower than a few words. */
export function textWrapWidth(x: number, image: Size): number {
  const { fontSize } = metrics(image);
  return Math.min(image.width, Math.max(fontSize * 6, image.width - x));
}

export function textLayoutOf(shape: TextShape, image: Size, measure: Measure): TextLayout {
  return layoutText(shape.text, metrics(image).fontSize, textWrapWidth(shape.x, image), measure);
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

/** `shape` moved as little as needed to lie inside the image. */
export function clampShape(shape: Shape, image: Size, measure: Measure): Shape {
  switch (shape.kind) {
    case "rect":
      return {
        ...shape,
        x: clamp(shape.x, 0, image.width - shape.width),
        y: clamp(shape.y, 0, image.height - shape.height),
      };
    case "pin": {
      // The whole badge stays on the image, so its number can be read.
      const inset = metrics(image).pinRadius;
      return {
        ...shape,
        x: clamp(shape.x, inset, image.width - inset),
        y: clamp(shape.y, inset, image.height - inset),
      };
    }
    case "text": {
      const x = clamp(shape.x, 0, image.width - textWrapWidth(shape.x, image));
      const { height } = textLayoutOf({ ...shape, x }, image, measure);
      return { ...shape, x, y: clamp(shape.y, 0, image.height - height) };
    }
  }
}

const LAYER: Readonly<Record<Shape["kind"], number>> = { rect: 0, text: 1, pin: 2 };

/** Shapes in drawing order: rectangles, then text, then pins on top, each in creation order. */
export function layered(shapes: readonly Shape[]): readonly Shape[] {
  return [...shapes].sort((a, b) => LAYER[a.kind] - LAYER[b.kind]);
}

/** Pins in number order: the first pin is 1. */
export function pinsOf(shapes: readonly Shape[]): PinShape[] {
  return shapes.filter((shape): shape is PinShape => shape.kind === "pin");
}

/** Each pin's number by id, worked out once per document. */
export function pinNumbers(shapes: readonly Shape[]): ReadonlyMap<string, number> {
  return new Map(pinsOf(shapes).map((pin, index) => [pin.id, index + 1]));
}

const KIND_NAME: Readonly<Record<Shape["kind"], string>> = {
  rect: "Rectangle",
  text: "Text",
  pin: "Comment",
};

/**
 * Each mark's name for lists and announcements, numbered within its kind: "Rectangle 1",
 * "Text 2", "Comment 3". A comment's number is its pin's.
 */
export function markLabels(shapes: readonly Shape[]): ReadonlyMap<string, string> {
  const counts = { rect: 0, text: 0, pin: 0 };
  return new Map(
    shapes.map((shape) => [shape.id, `${KIND_NAME[shape.kind]} ${++counts[shape.kind]}`]),
  );
}

/** A rectangle from two corners in any order, clamped to the image. */
export function rectBetween(
  a: Point,
  b: Point,
  image: Size,
): Omit<RectShape, "id" | "color" | "kind"> {
  const x1 = clamp(Math.min(a.x, b.x), 0, image.width);
  const y1 = clamp(Math.min(a.y, b.y), 0, image.height);
  const x2 = clamp(Math.max(a.x, b.x), 0, image.width);
  const y2 = clamp(Math.max(a.y, b.y), 0, image.height);
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

/** A rectangle given a new box by its handles, kept inside the image; other shapes keep theirs. */
export function resizeShape(shape: Shape, box: Point & Size, image: Size): Shape {
  if (shape.kind !== "rect") return shape;
  const far = { x: box.x + box.width, y: box.y + box.height };
  return { ...shape, ...rectBetween(box, far, image) };
}

/** `shape` moved by `by`, kept inside the image. */
export function moveShape(shape: Shape, by: Point, image: Size, measure: Measure): Shape {
  return clampShape({ ...shape, x: shape.x + by.x, y: shape.y + by.y }, image, measure);
}

/**
 * `change` maps the shape as it is when the edit applies, not as a caller
 * last saw it, so edits queued in one event (commit a field, then recolour)
 * build on each other.
 */
export type Edit =
  | { readonly type: "add"; readonly shape: Shape }
  | {
      readonly type: "change";
      readonly id: string;
      readonly change: (shape: Shape) => Shape;
      /**
       * Changes in a row with the same `merge` key make one undo step, as a held arrow key
       * nudging one mark does.
       */
      readonly merge?: string;
    }
  | { readonly type: "delete"; readonly id: string };

export type HistoryAction = Edit | { readonly type: "undo" } | { readonly type: "redo" };

export interface History {
  readonly past: readonly (readonly Shape[])[];
  readonly present: readonly Shape[];
  readonly future: readonly (readonly Shape[])[];
  /** The `merge` key of the edit that made `present`, which the next edit with that key joins. */
  readonly merge?: string;
}

export const EMPTY_HISTORY: History = { past: [], present: [], future: [] };

function sameShape(a: Shape, b: Shape): boolean {
  const keys = Object.keys(a) as (keyof Shape)[];
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

function apply(shapes: readonly Shape[], edit: Edit): readonly Shape[] {
  switch (edit.type) {
    case "add":
      return [...shapes, edit.shape];
    case "change":
      return shapes.map((shape) => {
        if (shape.id !== edit.id) return shape;
        const next = edit.change(shape);
        return sameShape(shape, next) ? shape : next;
      });
    case "delete":
      return shapes.filter((shape) => shape.id !== edit.id);
  }
}

/**
 * One undo step per edit. An edit that changes nothing (deleting a missing
 * shape, an update to the same values) adds no step, so undo never appears
 * to do nothing.
 */
export function historyReducer(history: History, action: HistoryAction): History {
  if (action.type === "undo") {
    const previous = history.past.at(-1);
    if (previous === undefined) return history;
    return {
      past: history.past.slice(0, -1),
      present: previous,
      future: [history.present, ...history.future],
    };
  }
  if (action.type === "redo") {
    const [next, ...rest] = history.future;
    if (next === undefined) return history;
    return { past: [...history.past, history.present], present: next, future: rest };
  }
  const present = apply(history.present, action);
  if (
    present.length === history.present.length &&
    present.every((shape, index) => shape === history.present[index])
  ) {
    return history;
  }
  const merge = action.type === "change" ? action.merge : undefined;
  if (merge !== undefined && merge === history.merge) {
    // Opposing nudges can cancel the whole group. Drop its snapshot and
    // end the group so a later nudge starts a fresh undo step.
    const origin = history.past.at(-1);
    if (
      origin &&
      present.length === origin.length &&
      present.every((shape, index) => shape === origin[index] || sameShape(shape, origin[index]!))
    ) {
      return { past: history.past.slice(0, -1), present: origin, future: [] };
    }
    return { ...history, present, future: [] };
  }
  return { past: [...history.past, history.present], present, future: [], merge };
}
