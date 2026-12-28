import { mountLightboxAnnotate } from "./lightbox-hook.ts";
import { annotateTarget, openAnnotator, subscribeAnnotateTarget } from "./request.ts";

/**
 * The image annotator's content script: the Annotate button in bb's lightbox
 * and in the full-screen views other plugins announce, offered only while the overlay has
 * a thread to send to. Everything stops when `signal` aborts or the disposer runs.
 */
export function mountImageAnnotator(document: Document, signal: AbortSignal): () => void {
  const view = document.defaultView;
  if (!view || signal.aborted) return () => {};
  // The window's own AbortController: DOM listeners take only a signal from their realm.
  const scope = new view.AbortController();
  const stop = () => scope.abort();
  signal.addEventListener("abort", stop, { once: true });
  const availability = { get: () => annotateTarget() !== null, subscribe: subscribeAnnotateTarget };
  const disposeLightbox = mountLightboxAnnotate(
    document,
    scope.signal,
    availability,
    openAnnotator,
  );
  return () => {
    signal.removeEventListener("abort", stop);
    scope.abort();
    disposeLightbox();
  };
}
