import type { Size } from "./model.ts";
import type { Rect } from "./travel.ts";

/**
 * The window event by which a plugin's own full-screen view (genui's diagram
 * viewer) offers its picture, so it gets the same Annotate button and `A`
 * shortcut as bb's lightbox without importing kitchen-sink. genui sends it
 * from `plugins/genui/src/app/block/annotate.ts`; change both together.
 */
export const ANNOTATE_VIEWER_EVENT = "bb-plugins:annotate-viewer";

export interface AnnotatableViewer {
  readonly dialog: HTMLElement;
  /** Its close button: Annotate goes before it, in its style, and presses it once the picture is read. */
  readonly close: HTMLButtonElement;
  /** Aborted when the view closes. */
  readonly signal: AbortSignal;
  /** The whole picture as pixels (not SVG); null when it can't be read, which the view reports itself. */
  readonly picture: () => Promise<{
    readonly src: string;
    readonly alt: string;
    readonly size: Size;
    /** Where the whole picture is on screen, so the editor grows from there. */
    readonly from: Rect;
  } | null>;
}

/** Hand each view announced on `window` to `decorate`, until `signal` aborts. */
export function listenForViewers(
  view: Window,
  signal: AbortSignal,
  decorate: (viewer: AnnotatableViewer) => void,
): void {
  view.addEventListener(
    ANNOTATE_VIEWER_EVENT,
    (event) => {
      const viewer = (event as CustomEvent<Partial<AnnotatableViewer> | null>).detail;
      if (!viewer?.dialog || !viewer.close || !viewer.signal || !viewer.picture) return;
      decorate(viewer as AnnotatableViewer);
    },
    { signal },
  );
}
