/**
 * The annotation document: shapes drawn over one image, and the undo history.
 *
 * Every coordinate is in the image's natural pixels, so the editor (an SVG
 * whose viewBox is the image size) and the PNG burn draw the same thing, and
 * the positions listed for the agent are exact. Pin numbers are not stored:
 * a pin's number is its place among the pins, so deleting one renumbers the
 * rest. The original image is never part of this state.
 */

export const COLORS = ["red", "orange", "green", "blue", "ink"] as const;
export type ColorId = (typeof COLORS)[number];

/** The theme variable each colour draws with, in the editor and in the burned PNG. */
export const COLOR_VARIABLE: Readonly<Record<ColorId, string>> = {
  red: "--destructive",
  orange: "--warning",
  green: "--success",
  blue: "--info",
  ink: "--foreground",
};

export const COLOR_LABEL: Readonly<Record<ColorId, string>> = {
  red: "Red",
  orange: "Orange",
  green: "Green",
  blue: "Blue",
  ink: "Ink",
};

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
export type ShapeKind = Shape["kind"];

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

/** Pins in number order: the first pin is 1. */
export function pinsOf(shapes: readonly Shape[]): PinShape[] {
  return shapes.filter((shape): shape is PinShape => shape.kind === "pin");
}

export function pinNumber(shapes: readonly Shape[], id: string): number {
  return pinsOf(shapes).findIndex((pin) => pin.id === id) + 1;
}

/** A rectangle from two corners in any order, clamped to the image. */
export function rectBetween(
  a: Point,
  b: Point,
  image: Size,
): Omit<RectShape, "id" | "color" | "kind"> {
  const clampX = (value: number) => Math.min(Math.max(value, 0), image.width);
  const clampY = (value: number) => Math.min(Math.max(value, 0), image.height);
  const x1 = clampX(Math.min(a.x, b.x));
  const y1 = clampY(Math.min(a.y, b.y));
  const x2 = clampX(Math.max(a.x, b.x));
  const y2 = clampY(Math.max(a.y, b.y));
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

export function moveShape(shape: Shape, by: Point): Shape {
  return { ...shape, x: shape.x + by.x, y: shape.y + by.y };
}

export type Edit =
  | { readonly type: "add"; readonly shape: Shape }
  | { readonly type: "update"; readonly shape: Shape }
  | { readonly type: "move"; readonly id: string; readonly by: Point }
  | { readonly type: "delete"; readonly id: string };

export type HistoryAction = Edit | { readonly type: "undo" } | { readonly type: "redo" };

export interface History {
  readonly past: readonly (readonly Shape[])[];
  readonly present: readonly Shape[];
  readonly future: readonly (readonly Shape[])[];
}

export const EMPTY_HISTORY: History = { past: [], present: [], future: [] };

function apply(shapes: readonly Shape[], edit: Edit): readonly Shape[] {
  switch (edit.type) {
    case "add":
      return [...shapes, edit.shape];
    case "update":
      return shapes.map((shape) => (shape.id === edit.shape.id ? edit.shape : shape));
    case "move":
      return shapes.map((shape) => (shape.id === edit.id ? moveShape(shape, edit.by) : shape));
    case "delete":
      return shapes.filter((shape) => shape.id !== edit.id);
  }
}

/**
 * One undo step per edit. An edit that changes nothing (deleting a missing
 * shape, a zero move) adds no step, so undo never appears to do nothing.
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
  if (action.type === "move" && action.by.x === 0 && action.by.y === 0) return history;
  const present = apply(history.present, action);
  if (
    present.length === history.present.length &&
    present.every((shape, index) => shape === history.present[index])
  ) {
    return history;
  }
  return { past: [...history.past, history.present], present, future: [] };
}
