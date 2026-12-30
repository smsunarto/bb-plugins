import type { Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/** Gives every match of `pattern` (a global regex) `className` in the rich editor, text unchanged. */
export function highlightMatches(editor: Editor, pattern: RegExp, className: string): void {
  const scan = (doc: Node) => {
    const marks: Decoration[] = [];
    doc.descendants((node, position) => {
      for (const match of node.text?.matchAll(pattern) ?? []) {
        const from = position + match.index;
        marks.push(Decoration.inline(from, from + match[0].length, { class: className }));
      }
    });
    return DecorationSet.create(doc, marks);
  };
  editor.registerPlugin(
    new Plugin<DecorationSet>({
      state: {
        init: (_, state) => scan(state.doc),
        apply: (transaction, previous) =>
          transaction.docChanged ? scan(transaction.doc) : previous,
      },
      props: {
        decorations(state) {
          return this.getState(state);
        },
      },
    }),
  );
}
