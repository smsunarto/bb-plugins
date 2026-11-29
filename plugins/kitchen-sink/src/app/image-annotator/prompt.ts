/**
 * The text the annotator puts in the composer above the user's own prompt:
 * the image's name and size, then one line per numbered pin.
 *
 * It is built here rather than in `instructions/`: it describes the user's
 * own attachment in their draft, which they read and edit before sending, so
 * it is part of their message, not an instruction to the agent.
 */

import { outputScale } from "./render-png.ts";
import { pinsOf, type Shape, type Size } from "./model.ts";

const MAX_NAME_LENGTH = 60;

/**
 * `raw` (alt text or a URL segment, both page-controlled) reduced to a plain
 * one-line name: no control, bidi or markdown characters, at most 60 long.
 */
export function sanitizeName(raw: string): string {
  const plain = raw
    .normalize("NFC")
    // Control characters, line breaks and bidi overrides.
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ")
    // Markdown and path punctuation.
    .replace(/[`*_~[\]()<>#|\\/:"?{}!^$]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...plain].slice(0, MAX_NAME_LENGTH).join("").trim();
}

/** The name to show and send for an image, from its alt text or its URL. */
export function imageName(src: string, alt: string, base: string): string {
  const fromAlt = sanitizeName(alt);
  if (fromAlt) return fromAlt;
  try {
    const url = new URL(src, base);
    if (url.protocol === "http:" || url.protocol === "https:") {
      const segments = (url.searchParams.get("path") ?? url.pathname).split("/");
      const last = segments.reverse().find(Boolean);
      const name = last ? sanitizeName(safeDecode(last)) : "";
      if (name) return name;
    }
  } catch {
    // Not a URL: fall through to the generic name.
  }
  return "image";
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** `screenshot.jpg` → `screenshot-annotated.png`. */
export function annotatedFilename(name: string): string {
  const stem = sanitizeName(name.replace(/\.[a-z0-9]{1,5}$/i, "")).replace(/\s+/g, "-") || "image";
  return `${stem}-annotated.png`;
}

/** A comment as one line, so the agent reads the list by number. */
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The description of the burned PNG `filename`: its size and each pin's place and comment, in its pixels. */
export function describeAnnotation(
  filename: string,
  image: Size,
  shapes: readonly Shape[],
): string {
  const scale = outputScale(image);
  const width = Math.round(image.width * scale);
  const height = Math.round(image.height * scale);
  const intro = `I annotated the attached image \`${filename}\` (${width}×${height} px) with rectangles, text and numbered pins.`;
  const pins = pinsOf(shapes);
  if (pins.length === 0) return intro;
  const list = pins.map(
    (pin, index) =>
      `${index + 1}. at (${Math.round(pin.x * scale)}, ${Math.round(pin.y * scale)}) — ${oneLine(pin.comment) || "(no comment)"}`,
  );
  return `${intro}\n\nEach numbered pin on the image matches a comment below; positions are in the image's pixels, from its top-left corner:\n\n${list.join("\n")}`;
}
