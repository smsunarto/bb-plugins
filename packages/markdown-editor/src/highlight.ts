import type { Editor } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

/** Gives every match of `pattern` (a global regex) `className` in the rich editor, text unchanged. */
export function highlightMatches(editor: Editor, pattern: RegExp, className: string): void {
  editor.registerPlugin(
    new Plugin({
      props: {
        decorations({ doc }) {
          const marks: Decoration[] = [];
          doc.descendants((node, position) => {
            for (const match of node.text?.matchAll(pattern) ?? []) {
              const from = position + match.index;
              marks.push(Decoration.inline(from, from + match[0].length, { class: className }));
            }
          });
          return DecorationSet.create(doc, marks);
        },
      },
    }),
  );
}
