/**
 * Canvas facts the editor needs before the renderer loads: how wide text sets
 * and how large the burned PNG may be.
 */

import { textFont, type Measure, type Size } from "./model.ts";

/** A rough width for when no canvas can measure (a canvas-less browser). */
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
