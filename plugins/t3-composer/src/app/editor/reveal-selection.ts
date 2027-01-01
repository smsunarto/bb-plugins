import type { Editor } from "@tiptap/react";

const MARGIN = 12;

/** Scrolls the caret into `scroller`, the box the editor scrolls in. */
export function revealSelection(editor: Editor, scroller: HTMLElement): void {
  const box = scroller.getBoundingClientRect();
  if (box.height <= 0) return;

  let caret: ReturnType<Editor["view"]["coordsAtPos"]>;
  try {
    caret = editor.view.coordsAtPos(editor.state.selection.head);
  } catch {
    return;
  }

  const above = caret.top - box.top - MARGIN;
  if (above < 0) {
    scroller.scrollTop = Math.max(0, scroller.scrollTop + above);
    return;
  }
  const below = caret.bottom - box.bottom + MARGIN;
  if (below > 0) scroller.scrollTop += below;
}
