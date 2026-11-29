/**
 * Burn the annotations into a new PNG. The editor's SVG draws the same
 * shapes with the same `metrics`, so what the user saw is what the agent gets.
 * The source blob is only read.
 */

import {
  COLOR_VARIABLE,
  COLORS,
  metrics,
  pinNumber,
  type ColorId,
  type Shape,
  type Size,
} from "./model.ts";

export type Palette = Readonly<Record<ColorId, string>>;

/** Used only when a theme variable is missing, so a mark is never drawn invisible. */
const FALLBACK: Palette = {
  red: "red",
  orange: "orange",
  green: "green",
  blue: "royalblue",
  ink: "black",
};

/**
 * The theme's colour for each swatch, read from `element`'s computed style.
 * Each value passes through a canvas, which keeps the fallback for a colour
 * syntax it can't draw (an older WebKit and `oklch`, say).
 */
export function resolvePalette(element: Element): Palette {
  const style = element.ownerDocument.defaultView?.getComputedStyle(element);
  const probe = element.ownerDocument.createElement("canvas").getContext("2d");
  const entries = COLORS.map((id) => {
    const value = style?.getPropertyValue(COLOR_VARIABLE[id]).trim() || FALLBACK[id];
    if (!probe) return [id, value];
    probe.fillStyle = FALLBACK[id];
    probe.fillStyle = value;
    return [id, probe.fillStyle];
  });
  return Object.fromEntries(entries) as Palette;
}

/** iOS Safari refuses canvases above about 16.7 MP; larger images are burned at a smaller scale. */
const MAX_PIXELS = 16_000_000;

export function outputScale({ width, height }: Size): number {
  return Math.min(1, Math.sqrt(MAX_PIXELS / (width * height)));
}

export const TEXT_LINE_HEIGHT = 1.25;
export const FONT_FAMILY = "ui-sans-serif, system-ui, sans-serif";
/** A thin dark halo keeps text legible on light and dark images alike. */
export const HALO_OPACITY = 0.45;
export const haloWidth = (fontSize: number) => Math.max(2, fontSize / 9);

/** Draw every shape onto a context whose units are the image's natural pixels. */
export function drawAnnotations(
  context: CanvasRenderingContext2D,
  shapes: readonly Shape[],
  image: Size,
  palette: Palette,
): void {
  const { stroke, fontSize, pinRadius } = metrics(image);
  context.lineJoin = "round";
  for (const shape of shapes) {
    const color = palette[shape.color];
    if (shape.kind === "rect") {
      context.lineWidth = stroke;
      context.strokeStyle = color;
      context.strokeRect(shape.x, shape.y, shape.width, shape.height);
    } else if (shape.kind === "text") {
      context.font = `600 ${fontSize}px ${FONT_FAMILY}`;
      context.textBaseline = "top";
      context.textAlign = "left";
      shape.text.split("\n").forEach((line, index) => {
        const y = shape.y + index * fontSize * TEXT_LINE_HEIGHT;
        context.lineWidth = haloWidth(fontSize);
        context.strokeStyle = "black";
        context.globalAlpha = HALO_OPACITY;
        context.strokeText(line, shape.x, y);
        context.globalAlpha = 1;
        context.fillStyle = color;
        context.fillText(line, shape.x, y);
      });
    } else {
      context.beginPath();
      context.arc(shape.x, shape.y, pinRadius, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
      context.lineWidth = Math.max(2, pinRadius / 6);
      context.strokeStyle = "white";
      context.stroke();
      context.font = `700 ${Math.round(pinRadius * 1.1)}px ${FONT_FAMILY}`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillStyle = "white";
      context.fillText(String(pinNumber(shapes, shape.id)), shape.x, shape.y + pinRadius * 0.05);
    }
  }
}

/** A new PNG of `source` with `shapes` drawn on it, and the size of the image they were drawn in. */
export async function burnPng(
  source: Blob,
  shapes: readonly Shape[],
  palette: Palette,
): Promise<Blob> {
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
    drawAnnotations(context, shapes, image, palette);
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
