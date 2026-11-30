/**
 * Send an annotated image to a thread's composer: burn the PNG, upload it to
 * the thread's project, and add it with its description to the draft. Never
 * submits; the user reviews the draft and sends it.
 */

import type {
  ComposerAttachment,
  ComposerDraftReplacement,
  ComposerDraftSnapshot,
} from "@get-bb/plugin-sdk/app";
import type { burnPng } from "./marks.ts";
import type { Shape, Size } from "./model.ts";
import { annotatedFilename, describeAnnotation } from "./prompt.ts";

/** The draft operations the composer handle offers. */
export interface DraftTarget {
  replace(next: (current: ComposerDraftSnapshot) => ComposerDraftReplacement): void;
}

export interface SendAnnotationArgs {
  readonly source: Blob;
  readonly image: Size;
  readonly name: string;
  readonly shapes: readonly Shape[];
  /** The user's own prompt, placed after the description. */
  readonly prompt: string;
  readonly composer: DraftTarget;
  /** The target thread's project. */
  projectId(): Promise<string>;
  upload(projectId: string, png: Blob, filename: string): Promise<ComposerAttachment>;
  /**
   * Aborted when the user cancels or opens another image. The draft is then
   * left as it was; an upload already under way may still finish, unused.
   */
  readonly signal: AbortSignal;
  /** Injected for tests, which have no canvas. */
  readonly burn?: typeof burnPng;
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

/** What the draft received: the image as sent, and its file name. */
export interface Sent {
  readonly png: Blob;
  readonly filename: string;
}

/** Resolves with what was sent once the draft holds the image, null when `signal` aborted first. */
export async function sendAnnotation(args: SendAnnotationArgs): Promise<Sent | null> {
  const { signal } = args;
  // The renderer loads with the editor; this only waits if Add comes first.
  const burn = args.burn ?? (await import("./marks.ts")).burnPng;
  const filename = annotatedFilename(args.name);
  const [png, projectId] = await Promise.all([burn(args.source, args.shapes), args.projectId()]);
  if (signal.aborted) return null;
  const attachment = await args.upload(projectId, png, filename);
  if (signal.aborted) return null;
  const description = describeAnnotation(filename, args.image, args.shapes);
  const prompt = args.prompt.trim();
  const block = prompt ? `${description}\n\n${prompt}` : description;
  args.composer.replace((current) => appendToDraft(current, block, attachment));
  return { png, filename };
}
