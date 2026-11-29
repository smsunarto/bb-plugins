/**
 * The image the user asked to annotate, handed from whatever opened it (bb's
 * lightbox, genui's viewer) to the annotator overlay. One request at a time:
 * a new one replaces the open annotator.
 */

export interface AnnotateRequest {
  /** Distinct per request, so opening the same image again starts a fresh annotator. */
  readonly id: number;
  /** The image as the page shows it: an API URL, `data:`, `blob:` or a web URL. */
  readonly src: string;
  readonly alt: string;
  /**
   * The split pane the image was opened from, or null outside a split. The
   * overlay maps it to a thread; null means the thread in the route.
   */
  readonly paneId: string | null;
}

type Listener = () => void;

let current: AnnotateRequest | null = null;
let nextId = 1;
const listeners = new Set<Listener>();

export function openAnnotator(request: Omit<AnnotateRequest, "id">): void {
  current = { ...request, id: nextId++ };
  for (const listener of listeners) listener();
}

export function closeAnnotator(): void {
  if (current === null) return;
  current = null;
  for (const listener of listeners) listener();
}

export function annotateRequest(): AnnotateRequest | null {
  return current;
}

export function subscribeAnnotateRequest(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * The split pane of the last press outside an overlay, so an image opened in
 * a portaled viewer still knows which thread it came from. Presses inside
 * overlays (the lightbox, genui's viewer) keep the pane of the press that
 * opened them.
 */
export function trackOpenerPane(document: Document, signal: AbortSignal): () => string | null {
  let paneId: string | null = null;
  const onPointerDown = (event: Event) => {
    const target = event.target as Element | null;
    if (!target?.closest || target.closest("[data-bb-portaled-overlay], [role=dialog]")) return;
    paneId = target.closest("[data-split-pane-id]")?.getAttribute("data-split-pane-id") ?? null;
  };
  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true, signal });
  return () => paneId;
}
