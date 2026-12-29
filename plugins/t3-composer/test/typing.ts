/** Test support for typing into the composer's editor the way a keyboard does. */
import { act } from "@testing-library/react";
import type { Editor } from "@tiptap/core";

export function editorIn(container: Element): Editor {
  const dom = container.querySelector<HTMLElement & { editor: Editor }>(".ProseMirror");
  if (!dom) throw new Error("editor not mounted");
  return dom.editor;
}

/** One text input, which ProseMirror offers to `handleTextInput` before it edits the document. */
export function input({ view }: Editor, text: string) {
  const { from, to } = view.state.selection;
  const edit = () => view.state.tr.insertText(text, from, to);
  if (!view.someProp("handleTextInput", (handle) => handle(view, from, to, text, edit))) {
    view.dispatch(edit());
  }
}

/** Edits the draft to `text` by typing what differs, leaving the caret after it. */
export async function typeDraft(container: Element, text: string) {
  const editor = editorIn(container);
  const current = editor.state.doc.textBetween(0, editor.state.doc.content.size, "\n", "\n");
  let start = 0;
  while (start < Math.min(current.length, text.length) && current[start] === text[start]) start++;
  let tail = 0;
  while (
    tail < Math.min(current.length, text.length) - start &&
    current.at(-1 - tail) === text.at(-1 - tail)
  ) {
    tail++;
  }
  await act(async () => {
    const range = { from: start + 1, to: current.length - tail + 1 };
    const typed = text.slice(start, text.length - tail);
    editor.commands.setTextSelection(range);
    if (typed) input(editor, typed);
    else editor.commands.deleteSelection();
  });
}
