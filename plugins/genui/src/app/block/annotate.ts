/**
 * Offers a full-screen view's picture to the image annotator, kitchen-sink's
 * while it is enabled. The annotator adds its own Annotate button and `A`
 * shortcut to the view, the same ones it adds to bb's lightbox, so there is one
 * button to know. Without an annotator the event goes unheard and there is none.
 *
 * kitchen-sink answers this event under the same name and shape in
 * `plugins/kitchen-sink/src/app/image-annotator/bridge.ts`; change both together.
 */
export const ANNOTATE_VIEWER_EVENT = "bb-plugins:annotate-viewer";

/** The whole picture as pixels (not SVG), read when the user asks to annotate; null when it can't be read. */
export type AnnotatePicture = () => Promise<{
  readonly src: string;
  readonly alt: string;
  readonly size: { readonly width: number; readonly height: number };
  /** Where the whole picture is on screen, so the editor can grow from there. */
  readonly from: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
} | null>;

export interface AnnotatableViewer {
  readonly dialog: HTMLElement;
  /** Its close button: Annotate goes before it, in its style, and presses it once the picture is read. */
  readonly close: HTMLButtonElement;
  /** Aborted when the view closes. */
  readonly signal: AbortSignal;
  readonly picture: AnnotatePicture;
}

export function announceViewer(viewer: AnnotatableViewer): void {
  window.dispatchEvent(
    new CustomEvent<AnnotatableViewer>(ANNOTATE_VIEWER_EVENT, { detail: viewer }),
  );
}
