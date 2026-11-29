import { listenForAnnotateRequests } from "./bridge.ts";
import { mountLightboxAnnotate } from "./lightbox-hook.ts";
import { annotateTarget, openAnnotator, subscribeAnnotateTarget } from "./request.ts";

/**
 * The image annotator's content script: the Annotate button in bb's
 * lightbox and the genui bridge, both offered only while the overlay has a
 * thread to send to. Everything stops when `signal` aborts or the disposer runs.
 */
export function mountImageAnnotator(document: Document, signal: AbortSignal): () => void {
  const view = document.defaultView;
  if (!view || signal.aborted) return () => {};
  // The window's own AbortController: DOM listeners take only a signal from their realm.
  const scope = new view.AbortController();
  const stop = () => scope.abort();
  signal.addEventListener("abort", stop, { once: true });
  const availability = { get: () => annotateTarget() !== null, subscribe: subscribeAnnotateTarget };
  listenForAnnotateRequests(view, scope.signal, availability.get, openAnnotator);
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
