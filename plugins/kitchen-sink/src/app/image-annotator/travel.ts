/**
 * The image's travel: opening grows it out of the picture the user clicked, and Add to composer
 * shrinks the marked-up image into the composer's new attachment. A copy of the image flies on
 * top while the editor fades in or out beneath it, so the editor's own layout never moves.
 * Pure geometry plus the Web Animations API; no state, so the editor only starts and awaits it.
 */

import type { Size } from "./model.ts";

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Strong ease-out: both trips start fast, so the image answers the click at once. */
const EASE_OUT = "cubic-bezier(0.23, 1, 0.32, 1)";
/** UI motion stays under 300 ms; leaving is a little faster than arriving, as exits are. */
const ARRIVE_MS = 250;
const DEPART_MS = 220;
const FADE_MS = 160;
/** The editor's chrome starts fading in a third of the way into the arrival. */
const ARRIVE_FADE_DELAY_MS = ARRIVE_MS / 3;
/** Share of the departure the flight takes; the copy then fades out on the attachment. */
const DEPART_FLIGHT = 0.75;

/** The picture inside a box that shows it whole (`object-fit: contain`), centred. */
export function containRect(box: Rect, picture: Size): Rect {
  if (picture.width <= 0 || picture.height <= 0)
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  const scale = Math.min(box.width / picture.width, box.height / picture.height);
  const width = picture.width * scale;
  const height = picture.height * scale;
  return {
    x: box.x + (box.width - width) / 2,
    y: box.y + (box.height - height) / 2,
    width,
    height,
  };
}

/** The transform that draws an element laid out at `at` over `over` instead (origin top left). */
export function transformOnto(at: Rect, over: Rect): string {
  const scaleX = over.width / at.width;
  const scaleY = over.height / at.height;
  return `translate(${over.x - at.x}px, ${over.y - at.y}px) scale(${scaleX}, ${scaleY})`;
}

const rectOf = (element: Element): Rect => {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
};

export function prefersReducedMotion(view: Window | null): boolean {
  return view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/** A copy of the image, fixed over `at`, that the travel moves; hidden from assistive tech. */
function ghost(host: HTMLElement, src: string, at: Rect): HTMLImageElement {
  const image = host.ownerDocument.createElement("img");
  image.src = src;
  image.alt = "";
  image.setAttribute("aria-hidden", "true");
  image.setAttribute("data-annotator-ghost", "");
  Object.assign(image.style, {
    position: "fixed",
    left: `${at.x}px`,
    top: `${at.y}px`,
    width: `${at.width}px`,
    height: `${at.height}px`,
    transformOrigin: "0 0",
    pointerEvents: "none",
    zIndex: "1",
  });
  host.append(image);
  return image;
}

/**
 * Removes `copy` on the first frame the stage's own picture can paint, or when the stage shows an
 * error instead. The stage is a lazy component, so its `<img>` may not exist yet when the flight
 * lands, however long its load takes: watch the editor until the stage settles. A picture that
 * fails to decode also releases the copy, and so does the stage leaving the page, as when the
 * editor switches between its floating and stacked layouts: the copy covers the old stage's place.
 * Returns a stop that removes the copy at once, for the editor's cleanup.
 */
function removeOnceShown(copy: HTMLImageElement, stage: Element): () => void {
  const view = copy.ownerDocument.defaultView;
  let observer: MutationObserver | null = null;
  const stop = () => {
    observer?.disconnect();
    copy.remove();
  };
  if (!view) {
    stop();
    return stop;
  }
  const settle = (): boolean => {
    if (!stage.isConnected || stage.querySelector('[role="alert"]')) {
      stop();
      return true;
    }
    const picture = stage.querySelector("img");
    if (!picture) return false;
    observer?.disconnect();
    if (typeof picture.decode !== "function") stop();
    else picture.decode().then(() => view.requestAnimationFrame(stop), stop);
    return true;
  };
  if (!settle()) {
    observer = new view.MutationObserver(() => void settle());
    // The copy's host holds the whole editor, so this also sees the stage itself being replaced.
    observer.observe(copy.parentNode ?? stage, { childList: true, subtree: true });
  }
  return stop;
}

/**
 * Grows the image from `from` (the picture the user clicked) onto `stage`, the editor's image,
 * while `editor` fades in under it. Returns a cancel that ends it at once.
 */
export function arrive({
  host,
  src,
  from,
  stage,
  editor,
}: {
  host: HTMLElement;
  src: string;
  from: Rect;
  stage: Element;
  editor: HTMLElement;
}): () => void {
  const to = rectOf(stage);
  if (to.width <= 0 || to.height <= 0 || typeof editor.animate !== "function") return () => {};
  const copy = ghost(host, src, to);
  const flight = copy.animate([{ transform: transformOnto(to, from) }, { transform: "none" }], {
    duration: ARRIVE_MS,
    easing: EASE_OUT,
  });
  // The editor's chrome follows the image in, once the image is under way, and is fully in by
  // the time the copy lands and is removed, so the editor's own image never shows half faded.
  const fade = editor.animate([{ opacity: 0 }, { opacity: 1 }], {
    duration: ARRIVE_MS - ARRIVE_FADE_DELAY_MS,
    delay: ARRIVE_FADE_DELAY_MS,
    easing: EASE_OUT,
    fill: "backwards",
  });
  // The copy lands exactly over the editor's own picture and stays until that picture can paint;
  // removing it sooner would flash the empty stage.
  let stopWaiting = () => copy.remove();
  flight.onfinish = () => {
    stopWaiting = removeOnceShown(copy, stage);
  };
  return () => {
    flight.cancel();
    fade.cancel();
    stopWaiting();
  };
}

/** The composer's thumbnail for `filename`: the newest attachment named so, outside the editor. */
function findAttachment(document: Document, filename: string, editor: Element): Element | null {
  // Quoted in an attribute selector; a file name holds no newlines.
  const name = filename.replace(/["\\]/g, "\\$&");
  const matches = [
    ...document.querySelectorAll(`[aria-label="${name}"], img[alt="${name}"]`),
  ].filter((element) => !editor.contains(element));
  const found = matches.at(-1);
  if (!found) return null;
  const { width, height } = found.getBoundingClientRect();
  return width > 0 && height > 0 ? found : null;
}

/** Polls `find` every frame or so, up to `tries` times, until it returns something. */
async function poll<T>(view: Window, tries: number, find: () => T | null): Promise<T | null> {
  for (let attempt = 0; attempt < tries; attempt++) {
    await new Promise((resolve) => view.setTimeout(resolve, 16));
    const found = find();
    if (found) return found;
  }
  return null;
}

/**
 * Shrinks the marked-up `png` from `stage` into the composer's attachment for `filename`, while
 * the editor and `overlay` fade away. Resolves when it lands, or at once when there is nowhere
 * visible to land, the user prefers less motion, or the image can't be shown.
 */
export async function depart({
  host,
  png,
  filename,
  stage,
  editor,
  overlay,
}: {
  host: HTMLElement;
  png: Blob;
  filename: string;
  stage: Element;
  editor: HTMLElement;
  overlay: HTMLElement | null;
}): Promise<void> {
  const document = host.ownerDocument;
  const view = document.defaultView;
  if (!view || prefersReducedMotion(view) || typeof editor.animate !== "function") return;
  // The composer shows the attachment a render or two after its draft changes.
  const target = await poll(view, 6, () => findAttachment(document, filename, host));
  if (!target || !host.isConnected) return;
  const from = rectOf(stage);
  const url = URL.createObjectURL(png);
  try {
    const copy = ghost(host, url, from);
    try {
      await copy.decode();
    } catch {
      copy.remove();
      return;
    }
    const to = containRect(rectOf(target), from);
    editor.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: FADE_MS,
      easing: EASE_OUT,
      fill: "forwards",
    });
    overlay?.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: DEPART_MS,
      easing: EASE_OUT,
      fill: "forwards",
    });
    // The easing sits on each segment, not the whole effect, so the flight eases out over its own
    // share of the time instead of landing in the first fifth and leaving the rest to the fade.
    const flight = copy.animate(
      [
        { transform: "none", opacity: 1, easing: EASE_OUT },
        { transform: transformOnto(from, to), opacity: 1, offset: DEPART_FLIGHT, easing: "linear" },
        { transform: transformOnto(from, to), opacity: 0 },
      ],
      { duration: DEPART_MS, fill: "forwards" },
    );
    await flight.finished.catch(() => undefined);
  } finally {
    URL.revokeObjectURL(url);
  }
}
