import { listenForAnnotateRequests } from "./bridge.ts";
import { mountLightboxAnnotate } from "./lightbox-hook.ts";
import { openAnnotator, trackOpenerPane } from "./request.ts";

/**
 * The image annotator's content script: the Annotate button in bb's
 * lightbox, the genui bridge, and the pane tracker both use to name the
 * thread. Everything stops when `signal` aborts or the disposer runs.
 */
export function mountImageAnnotator(document: Document, signal: AbortSignal): () => void {
  const view = document.defaultView;
  if (!view || signal.aborted) return () => {};
  // The window's own AbortController: DOM listeners take only a signal from their realm.
  const scope = new view.AbortController();
  const stop = () => scope.abort();
  signal.addEventListener("abort", stop, { once: true });
  const openerPane = trackOpenerPane(document, scope.signal);
  const open = (image: { src: string; alt: string }) =>
    openAnnotator({ ...image, paneId: openerPane() });
  listenForAnnotateRequests(view, scope.signal, open);
  const disposeLightbox = mountLightboxAnnotate(document, scope.signal, open);
  return () => {
    signal.removeEventListener("abort", stop);
    scope.abort();
    disposeLightbox();
  };
}
