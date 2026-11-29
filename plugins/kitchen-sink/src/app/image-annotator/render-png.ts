/**
 * Burn the annotations into a new PNG. The editor's SVG draws the same
 * shapes with the same `metrics`, palette and text layout, so what the user
 * saw is what the agent gets. The source blob is only read.
 */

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
  TEXT_ASCENT,
  TEXT_LINE_HEIGHT,
  textFont,
  textLayoutOf,
  type Measure,
  type Shape,
  type Size,
} from "./model.ts";

/** A rough width for when no canvas can measure (tests, a canvas-less browser). */
const estimate: Measure = (text, fontSize) => [...text].length * fontSize * 0.6;

let measuring: CanvasRenderingContext2D | null | undefined;

/** Text widths from one shared canvas, for the editor and the burn alike. */
export const canvasMeasure: Measure = (text, fontSize) => {
  if (measuring === undefined) {
    measuring =
      typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  }
  if (!measuring) return estimate(text, fontSize);
  measuring.font = textFont(fontSize);
  const width = measuring.measureText(text)?.width;
  return typeof width === "number" && Number.isFinite(width) ? width : estimate(text, fontSize);
};

/** iOS Safari refuses canvases above about 16.7 MP; larger images are burned at a smaller scale. */
const MAX_PIXELS = 16_000_000;

export function outputScale({ width, height }: Size): number {
  return Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)));
}

/** The pin's ring and number sizes, shared with the editor. */
export function pinGeometry(pinRadius: number) {
  return {
    ring: Math.max(2, pinRadius / 6),
    halo: Math.max(1.5, pinRadius / 8),
    label: Math.round(pinRadius * 1.1),
  };
}

function withHalo(context: CanvasRenderingContext2D, draw: () => void): void {
  context.save();
  context.globalAlpha = HALO.opacity;
  context.strokeStyle = HALO.color;
  draw();
  context.restore();
}

/** Draw every shape onto a context whose units are the image's natural pixels. */
export function drawAnnotations(
  context: CanvasRenderingContext2D,
  shapes: readonly Shape[],
  image: Size,
  measure: Measure = canvasMeasure,
): void {
  const { stroke, fontSize, pinRadius } = metrics(image);
  const numbers = pinNumbers(shapes);
  context.lineJoin = "round";
  for (const shape of layered(shapes)) {
    const color = COLOR_HEX[shape.color];
    if (shape.kind === "rect") {
      withHalo(context, () => {
        context.lineWidth = stroke + 2 * Math.max(1, stroke / 2);
        context.strokeRect(shape.x, shape.y, shape.width, shape.height);
      });
      context.lineWidth = stroke;
      context.strokeStyle = color;
      context.strokeRect(shape.x, shape.y, shape.width, shape.height);
    } else if (shape.kind === "text") {
      context.font = textFont(fontSize);
      context.textBaseline = "alphabetic";
      context.textAlign = "left";
      textLayoutOf(shape, image, measure).lines.forEach((line, index) => {
        const y = shape.y + index * fontSize * TEXT_LINE_HEIGHT + fontSize * TEXT_ASCENT;
        withHalo(context, () => {
          context.lineWidth = haloWidth(fontSize);
          context.strokeText(line, shape.x, y);
        });
        context.fillStyle = color;
        context.fillText(line, shape.x, y);
      });
    } else {
      const { ring, halo, label } = pinGeometry(pinRadius);
      withHalo(context, () => {
        context.beginPath();
        context.arc(shape.x, shape.y, pinRadius + ring / 2 + halo / 2, 0, Math.PI * 2);
        context.lineWidth = halo;
        context.stroke();
      });
      context.beginPath();
      context.arc(shape.x, shape.y, pinRadius, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      context.lineWidth = ring;
      context.strokeStyle = PIN_RING;
      context.stroke();
      context.font = `700 ${label}px ${FONT_FAMILY}`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = labelInk(shape.color);
      context.fillText(String(numbers.get(shape.id) ?? ""), shape.x, shape.y + pinRadius * 0.05);
    }
  }
}

/** A new PNG of `source` with `shapes` drawn on it, at most `MAX_PIXELS` large. */
export async function burnPng(source: Blob, shapes: readonly Shape[]): Promise<Blob> {
  const bitmap = await createImageBitmap(source);
  try {
    const image = { width: bitmap.width, height: bitmap.height };
    const scale = outputScale(image);
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(image.width * scale);
    canvas.height = Math.round(image.height * scale);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser can't draw the annotated image");
    context.scale(scale, scale);
    context.drawImage(bitmap, 0, 0);
    drawAnnotations(context, shapes, image);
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
