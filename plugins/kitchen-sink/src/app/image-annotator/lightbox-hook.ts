/**
 * The Annotate button, on bb's image lightbox and on the full-screen views
 * other plugins announce (`bridge.ts`): one button, look and `A` shortcut.
 *
 * DOM hack: the lightbox's half.
 *
 * bb has no slot in its lightbox (`apps/app/src/components/ui/image-lightbox.tsx`),
 * which every core image surface opens: timeline attachments, markdown images,
 * image work rows, side-panel image tabs and composer thumbnails. The lightbox
 * is a `div[role=dialog][aria-modal=true]` portalled straight into `<body>`,
 * holding one `<img>` (or a `<video>`) and a close button labelled
 * `Close image preview` (or `Close video preview`). Gallery navigation keeps
 * the dialog and its close button, swapping the media and the label. This
 * script puts an Annotate button beside that close button, shown while the
 * lightbox holds an image and the annotator has a thread to send to, and
 * binds `A` under the same conditions while the lightbox has focus.
 *
 * Cost: one `<body>` child-list observer (no subtree; the lightbox is a direct
 * child of body), one document query at mount, no geometry reads.
 */

import { listenForViewers, type AnnotatableViewer } from "./bridge.ts";
import type { AnnotateRequest } from "./request.ts";
import { containRect } from "./travel.ts";
import { isTyping } from "./typing.ts";

/** bb's lightbox close button, for an image or a video. */
const CLOSE = 'button[aria-label="Close image preview"], button[aria-label="Close video preview"]';
const MARK = "data-ks-annotate";
/** On the button while there is no thread to send to. */
const OFF = "data-ks-annotate-off";
/** On the button in an announced view, whose close button is in a row rather than placed. */
const INLINE = "data-ks-annotate-inline";
const STYLE_MARK = "data-ks-annotate-style";
const SVG = "http://www.w3.org/2000/svg";

/**
 * The button takes bb's close-button classes for colour, radius and hover,
 * so it follows bb's lightbox chrome. These rules only widen it to fit its
 * label and set it left of the close button (44px wide, 8px gap). An
 * announced view lays it out there itself. The name is doubled to outrank the
 * one-class rules of whichever plugin the close button came from.
 */
const CSS = `
[${MARK}][${MARK}] {
  width: auto;
  height: 2.75rem;
  min-width: 2.75rem;
  padding-inline: 0.875rem 1rem;
  gap: 0.5rem;
  border: 0;
  right: calc(max(0.5rem, env(safe-area-inset-right)) + 3.25rem);
  font-size: 0.875rem;
  font-weight: 500;
}
[${MARK}][${INLINE}] {
  right: auto;
}
[${MARK}][${MARK}] > svg {
  width: 18px;
  height: 18px;
}
[${MARK}][${MARK}][${OFF}],
[role="dialog"]:has(video) [${MARK}][${MARK}] {
  display: none;
}
`;

/** Lucide's square-pen. */
const SHAPES: [string, Record<string, string>][] = [
  ["path", { d: "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" }],
  [
    "path",
    {
      d: "M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z",
    },
  ],
];

function penIcon(document: Document): SVGElement {
  const svg = document.createElementNS(SVG, "svg");
  const attributes = {
    "aria-hidden": "true",
    viewBox: "0 0 24 24",
    width: "18",
    height: "18",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  };
  for (const [name, value] of Object.entries(attributes)) svg.setAttribute(name, value);
  for (const [tag, shape] of SHAPES) {
    const node = document.createElementNS(SVG, tag);
    for (const [name, value] of Object.entries(shape)) node.setAttribute(name, value);
    svg.append(node);
  }
  return svg;
}

/** Whether there is a thread to send to, and a way to hear when that changes. */
export interface Availability {
  get(): boolean;
  subscribe(listener: () => void): () => void;
}

/**
 * Keep the Annotate button on every open lightbox and announced view until
 * `signal` aborts. `open` receives the shown image after the view has closed.
 * Returns the disposer, which removes the button, the style and every listener.
 */
export function mountLightboxAnnotate(
  document: Document,
  signal: AbortSignal,
  availability: Availability,
  open: (image: Pick<AnnotateRequest, "src" | "alt" | "from" | "size">) => void,
): () => void {
  const owner = document.defaultView;
  if (!owner || signal.aborted) return () => {};
  // Narrowed once here, so the closures below see a window too.
  const view = owner;
  /** Each decorated view and the controller that removes its listeners. */
  const decorated = new Map<Element, AbortController>();

  /** `clicked`: the image grows from the lightbox; a shortcut opens the editor at once. */
  function annotateLightbox(dialog: Element, clicked: boolean): void {
    if (dialog.querySelector("video")) return;
    const image = dialog.querySelector("img");
    const close = dialog.querySelector<HTMLButtonElement>(CLOSE);
    if (!image || !close) return;
    const src = image.currentSrc || image.src;
    if (!src) return;
    const alt = image.alt;
    // One read, on the click, before the lightbox goes: where the picture shows inside its box.
    const natural = { width: image.naturalWidth, height: image.naturalHeight };
    const size = natural.width > 0 && natural.height > 0 ? natural : undefined;
    const box = clicked ? image.getBoundingClientRect() : null;
    const from = box && box.width > 0 && box.height > 0 ? containRect(box, natural) : undefined;
    // Close bb's lightbox first: it traps Tab and Escape, so the two dialogs never stack.
    close.click();
    open({ src, alt, from, size });
  }

  /** As `annotateLightbox`, for an announced view, which stays open until its picture is read. */
  async function annotateViewer(viewer: AnnotatableViewer, clicked: boolean): Promise<void> {
    const picture = await viewer.picture();
    if (!picture || viewer.signal.aborted || signal.aborted) return;
    viewer.close.click();
    open({ ...picture, from: clicked ? picture.from : undefined });
  }

  function decorateLightbox(dialog: Element): void {
    const close = dialog.querySelector<HTMLButtonElement>(CLOSE);
    if (close) decorate(dialog, close, (clicked) => annotateLightbox(dialog, clicked));
  }

  function decorateViewer(viewer: AnnotatableViewer): void {
    if (viewer.signal.aborted) return;
    let reading: Promise<void> | null = null;
    const annotate = (clicked: boolean) => {
      reading ??= annotateViewer(viewer, clicked).finally(() => (reading = null));
    };
    const button = decorate(viewer.dialog, viewer.close, annotate);
    // Announced again: decorated already, and released by the first announcement's listener.
    if (button === null) return;
    button.setAttribute(INLINE, "");
    viewer.signal.addEventListener("abort", () => release(viewer.dialog), {
      once: true,
      signal: decorated.get(viewer.dialog)?.signal,
    });
  }

  /** Put the button before `close` and bind `A` on `dialog`; null when it has them already. */
  function decorate(
    dialog: Element,
    close: HTMLButtonElement,
    annotate: (clicked: boolean) => void,
  ): HTMLButtonElement | null {
    if (decorated.has(dialog)) return null;
    const controller = new view.AbortController();
    decorated.set(dialog, controller);
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute(MARK, "");
    button.toggleAttribute(OFF, !availability.get());
    button.className = close.className;
    button.setAttribute("aria-keyshortcuts", "A");
    button.title = "Annotate (A)";
    button.append(penIcon(document), document.createTextNode("Annotate"));
    button.addEventListener(
      "click",
      (event) => {
        event.stopPropagation();
        if (availability.get()) annotate(true);
      },
      { signal: controller.signal },
    );
    dialog.addEventListener(
      "keydown",
      (event) => {
        const key = event as KeyboardEvent;
        if (key.defaultPrevented || key.altKey || key.ctrlKey || key.metaKey || key.shiftKey)
          return;
        if (key.key.toLowerCase() !== "a" || isTyping(key.target)) return;
        if (!availability.get() || dialog.querySelector("video")) return;
        key.preventDefault();
        annotate(false);
      },
      { signal: controller.signal },
    );
    close.before(button);
    return button;
  }

  /** Undo `decorate`; a lightbox React moves is released and decorated again, so it keeps one button. */
  function release(dialog: Element): void {
    decorated.get(dialog)?.abort();
    decorated.delete(dialog);
    dialog.querySelector(`[${MARK}]`)?.remove();
  }

  function isLightbox(node: Node): node is Element {
    return node.nodeType === 1 && (node as Element).matches('[role="dialog"][aria-modal="true"]');
  }

  const observer = new view.MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) if (isLightbox(node)) release(node);
      for (const node of record.addedNodes) if (isLightbox(node)) decorateLightbox(node);
    }
  });

  const style = document.createElement("style");
  style.setAttribute(STYLE_MARK, "");
  style.textContent = CSS;
  document.head.append(style);

  const unsubscribe = availability.subscribe(() => {
    const off = !availability.get();
    for (const dialog of decorated.keys()) {
      dialog.querySelector(`[${MARK}]`)?.toggleAttribute(OFF, off);
    }
  });

  let disposed = false;
  function dispose(): void {
    if (disposed) return;
    disposed = true;
    unsubscribe();
    observer.disconnect();
    signal.removeEventListener("abort", dispose);
    listening.abort();
    for (const dialog of decorated.keys()) release(dialog);
    for (const button of document.querySelectorAll(`[${MARK}]`)) button.remove();
    style.remove();
  }
  signal.addEventListener("abort", dispose);
  observer.observe(document.body, { childList: true });
  for (const child of document.body.children) if (isLightbox(child)) decorateLightbox(child);
  const listening = new view.AbortController();
  listenForViewers(view, listening.signal, decorateViewer);
  return dispose;
}

/** The attribute on the injected button. */
export const LIGHTBOX_MARK = MARK;
