import { mergeAttributes, Node } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, TextSelection, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { ReactNodeViewRenderer } from "@tiptap/react";
import { PromptMentionPillNodeView } from "./PromptMentionPillNodeView";
import { parsePromptEditorMentionAttrs } from "./prompt-editor-serialization";
import { isContextMention } from "../../core/context-mentions";
import {
  experimental_describePromptMention as describePromptMention,
  experimental_promptMentionClipboardAttributes as promptMentionClipboardAttributes,
} from "@get-bb/plugin-sdk/app";

interface MentionRenderArgs {
  node: Pick<ProseMirrorNode, "attrs">;
}

function renderMentionText({ node }: MentionRenderArgs): string {
  const attrs = parsePromptEditorMentionAttrs(node.attrs);
  return attrs?.serializedText ?? "";
}

function isHiddenContextMention(node: ProseMirrorNode | null | undefined, mentionName: string) {
  if (node?.type.name !== mentionName) return false;
  const attrs = parsePromptEditorMentionAttrs(node.attrs);
  return attrs !== null && isContextMention(attrs.mention);
}

/**
 * Where a collapsed cursor lands after stepping over the hidden context
 * mentions beside it, or null when none are there. Annotations and comments are
 * removed through their chip, so Backspace and Delete edit the text past them.
 */
export function positionPastContextMentions(
  state: EditorState,
  direction: "backward" | "forward",
  mentionName: string,
): number | null {
  const { selection } = state;
  if (!selection.empty) return null;
  let pos = selection.from;
  for (;;) {
    const $pos = state.doc.resolve(pos);
    const node = direction === "backward" ? $pos.nodeBefore : $pos.nodeAfter;
    if (!node || !isHiddenContextMention(node, mentionName)) break;
    pos += direction === "backward" ? -node.nodeSize : node.nodeSize;
  }
  return pos === selection.from ? null : pos;
}

// Preserve the data attributes Tiptap wrote on earlier clipboard pills.
function dataAttribute(key: string, name: string, fallback: string | null = null) {
  return {
    default: fallback,
    parseHTML: (element: HTMLElement) => element.getAttribute(name),
    renderHTML: (attrs: Record<string, unknown>) => (attrs[key] ? { [name]: attrs[key] } : {}),
  };
}

// The composer owns typeahead. A pill only needs an inline atom, its
// clipboard representation and the selection/deletion behavior below.
export const PromptMentionExtension = Node.create({
  name: "mention",
  priority: 101,
  group: "inline",
  inline: true,
  atom: true,
  selectable: false,
  addAttributes() {
    return {
      id: dataAttribute("id", "data-id"),
      label: dataAttribute("label", "data-label"),
      mentionSuggestionChar: dataAttribute(
        "mentionSuggestionChar",
        "data-mention-suggestion-char",
        "@",
      ),
      mention: { default: null },
      serializedText: { default: null },
    };
  },
  parseHTML() {
    return [{ tag: 'span[data-type="mention"]' }];
  },
  addNodeView() {
    return ReactNodeViewRenderer(PromptMentionPillNodeView);
  },
  addKeyboardShortcuts() {
    const { editor, name } = this;
    const stepOver = (direction: "backward" | "forward") => {
      const { state, view } = editor;
      const pos = positionPastContextMentions(state, direction, name);
      if (pos !== null) {
        view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, pos)));
      }
    };
    return {
      Backspace: () => {
        stepOver("backward");
        const { empty, $from } = editor.state.selection;
        const before = $from.nodeBefore;
        if (!empty || before?.type.name !== name) return false;
        return editor.commands.deleteRange({ from: $from.pos - before.nodeSize, to: $from.pos });
      },
      Delete: () => {
        stepOver("forward");
        return false;
      },
    };
  },
  addProseMirrorPlugins() {
    const mentionName = this.name;
    return [
      new Plugin({
        props: {
          decorations(state) {
            const { selection } = state;
            const decorations: Decoration[] = [];
            if (!selection.empty) {
              state.doc.nodesBetween(selection.from, selection.to, (node, pos) => {
                if (
                  node.type.name === mentionName &&
                  pos >= selection.from &&
                  pos + node.nodeSize <= selection.to
                ) {
                  decorations.push(
                    Decoration.node(pos, pos + node.nodeSize, {}, { mentionSelected: true }),
                  );
                }
              });
            }

            return decorations.length > 0 ? DecorationSet.create(state.doc, decorations) : null;
          },
        },
      }),
    ];
  },
  renderText: renderMentionText,
  renderHTML({ node, HTMLAttributes }) {
    const base = mergeAttributes({ "data-type": this.name }, HTMLAttributes);
    const attrs = parsePromptEditorMentionAttrs(node.attrs);
    if (!attrs) {
      return [
        "span",
        mergeAttributes(base, {
          "data-prompt-mention": "true",
          title: "@mention",
        }),
        "@mention",
      ];
    }
    const presentation = describePromptMention(attrs.mention);
    return [
      "span",
      mergeAttributes(base, {
        class: presentation.className,
        ...promptMentionClipboardAttributes(attrs.mention, attrs.serializedText),
        title: presentation.title,
      }),
      presentation.text,
    ];
  },
});
