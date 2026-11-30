/**
 * The marks as Konva nodes. The editor and the PNG burn draw with these same
 * nodes, so what the user saw is what the agent gets. Every node's units are
 * the image's natural pixels; the editor scales its layer to fit the screen.
 *
 * Imports Konva's core and only the shapes used, to keep the bundle small;
 * the editor loads this module on first open (see `Stage.tsx`).
 */

import { Konva } from "konva/lib/Core";
import type { Group } from "konva/lib/Group";
import type { Shape as KonvaShape } from "konva/lib/Shape";
import { Circle } from "konva/lib/shapes/Circle";
import { Image as ImageNode } from "konva/lib/shapes/Image";
import { Rect } from "konva/lib/shapes/Rect";
import { Text } from "konva/lib/shapes/Text";
import {
  COLOR_HEX,
  FONT_FAMILY,
  HALO,
  haloWidth,
  labelInk,
  layered,
  metrics,
  pinNumbers,
  PIN_RING,
  TEXT_LINE_HEIGHT,
  textLayoutOf,
  type Point,
  type Shape,
  type Size,
} from "./model.ts";
import { canvasMeasure, outputScale } from "./raster.ts";

export interface MarkOptions {
  /** The selection outline's colour, or null when the mark is not selected. */
  readonly outline: string | null;
  /** The least width of a grab area, in image pixels; 0 unless a finger is selecting. */
  readonly touchTarget: number;
}

const PLAIN: MarkOptions = { outline: null, touchTarget: 0 };

/** The pin's ring and number sizes. */
function pinGeometry(pinRadius: number) {
  return {
    ring: Math.max(2, pinRadius / 6),
    halo: Math.max(1.5, pinRadius / 8),
    label: Math.round(pinRadius * 1.1),
  };
}

/** One mark's nodes, relative to the shape's `x`/`y`. */
interface MarkNodes {
  /** What is drawn. A press on a visible part (outline, badge, text) always takes this mark. */
  readonly visible: KonvaShape[];
  /**
   * The wider, invisible area a press also takes it by, kept beneath every visible mark: a
   * rectangle's edge band (its middle stays free, so a press there can draw a new one) and a
   * ring around a pin.
   */
  readonly grab: KonvaShape | null;
}

function markNodes(
  shape: Shape,
  number: number,
  image: Size,
  { outline, touchTarget }: MarkOptions,
): MarkNodes {
  const m = metrics(image);
  const color = COLOR_HEX[shape.color];
  const dashed = outline && {
    stroke: outline,
    strokeWidth: Math.max(1, m.stroke / 2),
    dash: [m.stroke * 2, m.stroke],
    listening: false,
  };
  switch (shape.kind) {
    case "rect": {
      // Konva hit-tests an unfilled shape's inside unless its fill is disabled.
      const box = { width: shape.width, height: shape.height, fillEnabled: false };
      const pad = m.stroke * 2;
      return {
        visible: [
          new Rect({
            ...box,
            stroke: HALO,
            strokeWidth: m.stroke + 2 * Math.max(1, m.stroke / 2),
            lineJoin: "round",
            listening: false,
          }),
          new Rect({ ...box, stroke: color, strokeWidth: m.stroke, lineJoin: "round" }),
          ...(dashed
            ? [
                new Rect({
                  x: -pad,
                  y: -pad,
                  width: shape.width + pad * 2,
                  height: shape.height + pad * 2,
                  ...dashed,
                }),
              ]
            : []),
        ],
        grab: new Rect({
          ...box,
          stroke: "transparent",
          hitStrokeWidth: Math.max(m.stroke * 6, 16, touchTarget),
        }),
      };
    }
    case "text": {
      const layout = textLayoutOf(shape, image, canvasMeasure);
      return {
        visible: [
          // The whole box takes a press, not only the glyphs.
          new Rect({
            x: -4,
            y: -4,
            width: layout.width + 8,
            height: layout.height + 8,
            fill: "transparent",
          }),
          // Lines broken by `layoutText`, not Konva, so the box and the reported positions match.
          new Text({
            text: layout.lines.join("\n"),
            wrap: "none",
            fontFamily: FONT_FAMILY,
            fontStyle: "600",
            fontSize: m.fontSize,
            lineHeight: TEXT_LINE_HEIGHT,
            fill: color,
            stroke: HALO,
            strokeWidth: haloWidth(m.fontSize),
            fillAfterStrokeEnabled: true,
            lineJoin: "round",
            listening: false,
          }),
          ...(dashed
            ? [
                new Rect({
                  x: -6,
                  y: -6,
                  width: layout.width + 12,
                  height: layout.height + 12,
                  ...dashed,
                }),
              ]
            : []),
        ],
        grab: null,
      };
    }
    case "pin": {
      const radius = m.pinRadius;
      const pin = pinGeometry(radius);
      return {
        visible: [
          new Circle({
            radius: radius + pin.ring / 2 + pin.halo / 2,
            stroke: HALO,
            strokeWidth: pin.halo,
            listening: false,
          }),
          new Circle({ radius, fill: color, stroke: PIN_RING, strokeWidth: pin.ring }),
          new Text({
            x: -radius,
            y: -radius,
            width: radius * 2,
            height: radius * 2,
            align: "center",
            verticalAlign: "middle",
            text: String(number),
            fontFamily: FONT_FAMILY,
            fontStyle: "700",
            fontSize: pin.label,
            fill: labelInk(shape.color),
            listening: false,
          }),
          ...(dashed ? [new Circle({ radius: radius + m.stroke * 2, ...dashed })] : []),
        ],
        grab: new Circle({
          radius: Math.max(radius * 1.6, touchTarget / 2),
          fill: "transparent",
        }),
      };
    }
  }
}

/**
 * Redraw `shape`'s mark into `mark`, and its grab area into `grab` when given:
 * each group placed at the shape, its children replaced.
 */
export function drawMark(
  mark: Group,
  grab: Group | null,
  shape: Shape,
  number: number,
  image: Size,
  options: MarkOptions = PLAIN,
): void {
  const nodes = markNodes(shape, number, image, options);
  mark.destroyChildren();
  mark.position({ x: shape.x, y: shape.y });
  mark.add(...nodes.visible);
  if (!grab) return;
  grab.destroyChildren();
  grab.position({ x: shape.x, y: shape.y });
  if (nodes.grab) grab.add(nodes.grab);
}

/**
 * `source` with `shapes` drawn on it, on a new canvas `scale` times the
 * image's natural size: by default as large as every browser can encode.
 */
export function renderAnnotated(
  source: CanvasImageSource,
  image: Size,
  shapes: readonly Shape[],
  scale = outputScale(image),
): HTMLCanvasElement {
  return renderRegion(source, image, shapes, { x: 0, y: 0, ...image }, scale);
}

/** `region` of the image (in image pixels) with `shapes` drawn on it, `scale` times its size. */
export function renderRegion(
  source: CanvasImageSource,
  image: Size,
  shapes: readonly Shape[],
  region: Point & Size,
  scale: number,
): HTMLCanvasElement {
  const scene = new Konva.Group({ listening: false });
  scene.add(new ImageNode({ image: source, width: image.width, height: image.height }));
  const numbers = pinNumbers(shapes);
  for (const shape of layered(shapes)) {
    const group = new Konva.Group();
    drawMark(group, null, shape, numbers.get(shape.id) ?? 0, image);
    scene.add(group);
  }
  try {
    return scene.toCanvas({ ...region, pixelRatio: scale });
  } finally {
    scene.destroy();
  }
}

/** A new PNG of `source` with `shapes` drawn on it. The source blob is only read. */
export async function burnPng(source: Blob, shapes: readonly Shape[]): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  try {
    const canvas = renderAnnotated(bitmap, { width: bitmap.width, height: bitmap.height }, shapes);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob(
        (blob) => (blob ? resolve(blob) : reject(new Error("Couldn't encode the PNG"))),
        "image/png",
      ),
    );
  } finally {
    bitmap.close();
  }
}
