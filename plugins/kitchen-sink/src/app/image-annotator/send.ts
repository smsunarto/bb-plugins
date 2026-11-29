/**
 * Send an annotated image to a thread's composer: burn the PNG, upload it to
 * the thread's project, describe the pins for the agent, and add both to the
 * draft. Never submits; the user reviews the draft and sends it.
 */

import type {
  ComposerAttachment,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
} from "@get-bb/plugin-sdk/app";
import type { ImageAnnotationPromptInput } from "../../shared/image-annotation.ts";
import { pinsOf, type Shape, type Size } from "./model.ts";
import { burnPng, outputScale, type Palette } from "./render-png.ts";

/** The draft operations the composer handle offers. */
export interface DraftTarget {
  replace(next: (current: ComposerDraftSnapshot) => ComposerDraftReplacement): void;
}

export interface SendAnnotationArgs {
  readonly source: Blob;
  readonly image: Size;
  readonly name: string;
  readonly shapes: readonly Shape[];
  readonly palette: Palette;
  /** The user's own prompt, placed after the description. */
  readonly prompt: string;
  readonly composer: DraftTarget;
  upload(png: Blob, filename: string): Promise<ComposerAttachment>;
  describe(input: ImageAnnotationPromptInput): Promise<string>;
  /** Injected for tests, which have no canvas. */
  readonly burn?: typeof burnPng;
}

/** `screenshot.jpg` → `screenshot-annotated.png`. */
export function annotatedFilename(name: string): string {
  const stem =
    name
      .replace(/\.[a-z0-9]{1,5}$/i, "")
      .replace(/[\\/:*?"<>|]+/g, "-")
      .trim() || "image";
  return `${stem}-annotated.png`;
}

/** The pin list for the agent, in the burned PNG's pixels. */
export function describeInput(
  name: string,
  image: Size,
  shapes: readonly Shape[],
): ImageAnnotationPromptInput {
  const scale = outputScale(image);
  return {
    name,
    width: Math.round(image.width * scale),
    height: Math.round(image.height * scale),
    comments: pinsOf(shapes).map((pin, index) => ({
      number: index + 1,
      x: Math.max(0, Math.round(pin.x * scale)),
      y: Math.max(0, Math.round(pin.y * scale)),
      comment: pin.comment,
    })),
  };
}

/** The draft with the description, the user's prompt and the image added after what is already there. */
export function appendToDraft(
  current: ComposerDraftSnapshot,
  block: string,
  attachment: ComposerAttachment,
): ComposerDraftReplacement {
  const existing = current.text.trimEnd();
  return {
    text: existing ? `${existing}\n\n${block}` : block,
    mentions: current.mentions,
    attachments: [...current.attachments, attachment],
  };
}

export async function sendAnnotation(args: SendAnnotationArgs): Promise<void> {
  const burn = args.burn ?? burnPng;
  const filename = annotatedFilename(args.name);
  const png = await burn(args.source, args.shapes, args.palette);
  const [attachment, description] = await Promise.all([
    args.upload(png, filename),
    args.describe(describeInput(filename, args.image, args.shapes)),
  ]);
  const prompt = args.prompt.trim();
  const block = prompt ? `${description}\n\n${prompt}` : description;
  args.composer.replace((current) => appendToDraft(current, block, attachment));
}
