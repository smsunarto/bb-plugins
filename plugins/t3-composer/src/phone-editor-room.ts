import { observeSharedResize } from "@/lib/shared-resize-observer";

/**
 * The height a phone's thread composer may give its editor: BB's page scroll viewport
 * less everything in the composer's sticky footer except the editor (BB's branch and
 * environment trays, the action row, padding). app.css subtracts the thread header and
 * room for the last message from it, so a long draft never pushes the timeline away.
 */
export const PHONE_EDITOR_ROOM_PROPERTY = "--t3-composer-editor-room";

export function phoneEditorRoom(
  viewport: number | undefined,
  chrome: number | undefined,
): number | null {
  if (viewport === undefined || chrome === undefined) return null;
  return Math.max(0, Math.round(viewport - chrome));
}

/**
 * Keeps `PHONE_EDITOR_ROOM_PROPERTY` on `form` in step with the viewport and the
 * footer's chrome. Sizes are read only when ResizeObserver reports a change, and the
 * footer and editor are read together so the chrome never pairs sizes from different
 * layouts. The property is applied in the next frame: applying it inside the observer
 * would resize the editor and footer again in the same frame, which ResizeObserver
 * reports as a loop error. Without BB's scroll viewport it sets nothing and app.css
 * keeps its plain share-of-screen cap.
 */
export function observePhoneEditorRoom(form: HTMLElement, editor: HTMLElement): () => void {
  const viewport = form.closest("[data-page-scroll-viewport]");
  if (viewport === null) return () => {};
  const footer =
    form.closest<HTMLElement>("[data-scroll-footer]") ??
    form.closest<HTMLElement>("[data-app-composer]") ??
    form;
  let viewportHeight: number | undefined;
  let chrome: number | undefined;
  let frame: number | null = null;
  const apply = () => {
    frame = null;
    const room = phoneEditorRoom(viewportHeight, chrome);
    if (room === null) form.style.removeProperty(PHONE_EDITOR_ROOM_PROPERTY);
    else form.style.setProperty(PHONE_EDITOR_ROOM_PROPERTY, `${room}px`);
  };
  const schedule = () => {
    frame ??= requestAnimationFrame(apply);
  };
  const stops = [
    observeSharedResize(viewport, {
      read: (entry) => {
        if (entry) viewportHeight = entry.contentRect.height;
      },
      write: schedule,
    }),
    observeSharedResize([footer, editor], {
      read: () => {
        chrome = footer.offsetHeight - editor.offsetHeight;
      },
      write: schedule,
    }),
  ];
  return () => {
    for (const stop of stops) stop();
    if (frame !== null) cancelAnimationFrame(frame);
    form.style.removeProperty(PHONE_EDITOR_ROOM_PROPERTY);
  };
}
