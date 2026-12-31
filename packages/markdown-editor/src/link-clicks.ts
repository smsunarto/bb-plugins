import type { EditorProps } from "@tiptap/pm/view";

const URL_SCHEME = /^[^/?#]*:/;

/** A relative link names a file beside the document; any other is a web or app address. */
export const isRelativeLink = (href: string): boolean => !URL_SCHEME.test(href);

/** A press that travels this far is a drag, as ProseMirror counts it. */
const DRAG_PX = 4;

/**
 * A plain click on a link opens it with `opener()`, in editable and read-only text (get-bb/bb
 * #7867). The text stays editable: a Shift-click puts the caret in it, a drag selects it, and the
 * arrow keys move into it. The browser never follows a link itself, unless `opener()` has nothing to offer.
 */
export function linkClicks(
  opener: () => ((href: string) => void) | undefined,
): NonNullable<EditorProps["handleDOMEvents"]> {
  let press: MouseEvent | null = null;
  let dragged = false;
  const moved = (event: MouseEvent) =>
    press === null ? 0 : Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY);
  /** A drag can end without a click, and the next click may be a key's. */
  const forget = () => {
    press = null;
    dragged = false;
    return false;
  };
  return {
    mousedown(_view, event) {
      press = event;
      dragged = false;
      return false;
    },
    // Watched on the way, since a drag can come back to where it began.
    mousemove(_view, event) {
      if (event.buttons === 1 && moved(event) >= DRAG_PX) dragged = true;
      return false;
    },
    dragend: forget,
    // The key that clicks a focused link. A Shift pressed during a drag must not end it.
    keydown: (_view, event) => event.key === "Enter" && forget(),
    click(view, event) {
      // A key's click follows no press. Its `detail` is 0 in Chromium but 1 in Firefox.
      const pointer = press !== null && event.detail > 0;
      const drag =
        dragged || (moved(event) > 0 && view.dom.ownerDocument.getSelection()?.toString() !== "");
      forget();
      const open = opener();
      if (event.button !== 0 || !open || !(event.target instanceof Element)) return false;
      const href = event.target.closest("a[href]")?.getAttribute("href");
      if (!href) return false;
      event.preventDefault();
      // The second click of a double click has opened it already.
      if (!pointer || !(drag || event.shiftKey || event.detail > 1)) open(href);
      return true;
    },
  };
}
