/**
 * The window events other plugins use to open the annotator, so genui's own
 * image viewer can offer Annotate without importing kitchen-sink. genui keeps
 * a copy of these two names in `plugins/genui/ui/components/viewer.tsx`;
 * change both together.
 *
 * - `ANNOTATE_EVENT` (`CustomEvent<{ src: string; alt?: string }>`) opens the
 *   annotator on that image. The listener calls `preventDefault()` to accept it.
 * - `ANNOTATE_PROBE_EVENT` (cancelable `Event`) asks whether an annotator is
 *   listening and has a thread to send to: `dispatchEvent` returns false when so.
 */
export const ANNOTATE_EVENT = "bb-plugins:annotate-image";
export const ANNOTATE_PROBE_EVENT = "bb-plugins:annotate-image:probe";

/**
 * Answer genui's probe and open requests on `window` until `signal` aborts,
 * while `available()` says there is a thread to send to.
 */
export function listenForAnnotateRequests(
  view: Window,
  signal: AbortSignal,
  available: () => boolean,
  open: (image: { src: string; alt: string }) => void,
): void {
  view.addEventListener(
    ANNOTATE_PROBE_EVENT,
    (event) => {
      if (available()) event.preventDefault();
    },
    { signal },
  );
  view.addEventListener(
    ANNOTATE_EVENT,
    (event) => {
      const detail = (event as CustomEvent<unknown>).detail as {
        src?: unknown;
        alt?: unknown;
      } | null;
      if (typeof detail?.src !== "string" || detail.src.length === 0 || !available()) return;
      event.preventDefault();
      open({ src: detail.src, alt: typeof detail.alt === "string" ? detail.alt : "" });
    },
    { signal },
  );
}
