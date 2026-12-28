/**
 * Shared state between the annotator's content script and its overlay.
 *
 * - The request: the image the user asked to annotate, handed from whatever
 *   opened it (bb's lightbox, genui's diagram viewer) to the overlay. One at a time:
 *   a new one replaces the open annotator.
 * - The target: the thread a finished annotation goes to, which the overlay
 *   works out from bb's state and the content script reads to offer Annotate
 *   only where there is somewhere to send it.
 */

export interface AnnotateRequest {
  /** Distinct per request, so opening the same image again starts a fresh annotator. */
  readonly id: number;
  /** The image as the page shows it: an API URL, `data:`, `blob:` or a web URL. */
  readonly src: string;
  readonly alt: string;
  /** Where the picture was on screen when a click opened it, so the editor grows from there. */
  readonly from?: Rect;
  /** The picture's own size, when the opener knows it: the editor holds its exact room while it loads. */
  readonly size?: Size;
}

import type { Size } from "./model.ts";
import type { Rect } from "./travel.ts";

type Listener = () => void;

function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<Listener>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

const request = createStore<AnnotateRequest | null>(null);
let nextId = 1;

export function openAnnotator(image: Omit<AnnotateRequest, "id">): void {
  request.set({ ...image, id: nextId++ });
}

/** Close the annotator; with `id`, only if that request is still the open one. */
export function closeAnnotator(id?: number): void {
  if (id === undefined || request.get()?.id === id) request.set(null);
}

export const annotateRequest = request.get;
export const subscribeAnnotateRequest = request.subscribe;

/** The thread an annotation would go to now, or null when no thread composer is on screen. */
const target = createStore<string | null>(null);

export const annotateTarget = target.get;
export const setAnnotateTarget = target.set;
export const subscribeAnnotateTarget = target.subscribe;
