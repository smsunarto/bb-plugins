// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import { experimental_readPromptMentionClipboard as readPill } from "@get-bb/plugin-sdk/app";
import { TextSelection } from "@tiptap/pm/state";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { promptEditorExtensions } from "./prompt-editor-extensions";
import { findActiveTrigger } from "../mentions/find-active-trigger";
import {
  promptEditorContentFromValue,
  promptEditorValueFromDoc,
} from "./prompt-editor-serialization";

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function editorWith(text: string, mention: { from: number; to: number }) {
  const editor = new Editor({
    extensions: promptEditorExtensions({ getPlaceholder: () => "" }),
    content: promptEditorContentFromValue({
      text,
      mentions: [
        {
          kind: "plugin",
          pluginId: "agentation",
          provider: "annotation",
          id: "a1",
          label: "Annotation 1",
          ...mention,
        },
      ],
    }),
  });
  editors.push(editor);
  return editor;
}

function press(editor: Editor, key: string) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  editor.view.someProp("handleKeyDown", (handle) => handle(editor.view, event));
}

it("uses the bounded composer trigger without an extra suggestion decoration on long drafts", () => {
  const text = "@p ".repeat(4095) + "@p";
  const editor = new Editor({
    extensions: promptEditorExtensions({ getPlaceholder: () => "" }),
    content: promptEditorContentFromValue({ text, mentions: [] }),
  });
  editors.push(editor);
  editor.commands.setTextSelection(text.length + 1);
  for (let i = 0; i < 10; i++) {
    editor.view.dispatch(editor.state.tr.setMeta("tick", i));
    editor.commands.insertContent("a");
  }
  expect(findActiveTrigger(editor, [{ char: "@", kind: "mention" }])).toMatchObject({
    query: "p" + "a".repeat(10),
    to: text.length + 11,
  });
  expect(editor.view.dom.querySelector(".suggestion")).toBeNull();
});

it("preserves mention HTML, clipboard metadata, literal text, and undo after deleting a pill", () => {
  const target = { kind: "project" as const, projectId: "p", label: "a & b" };
  const value = { text: "see @bb", mentions: [{ ...target, from: 4, to: 7 }] };
  const editor = new Editor({
    extensions: promptEditorExtensions({ getPlaceholder: () => "" }),
    content: promptEditorContentFromValue(value),
  });
  editors.push(editor);
  const parsed = new DOMParser().parseFromString(editor.getHTML(), "text/html");
  const pill = parsed.querySelector('span[data-type="mention"]')!;
  expect(pill.getAttribute("data-mention-suggestion-char")).toBe("@");
  expect(pill.getAttribute("title")).toBe("a & b");
  expect(readPill(pill)).toEqual({ mention: target, text: "@bb" });
  expect(editor.getText()).toBe(value.text);
  expect(editor.state.doc.firstChild?.lastChild?.isAtom).toBe(true);
  editor.commands.setTextSelection(editor.state.doc.content.size - 1);
  press(editor, "Backspace");
  expect(editor.getText()).toBe("see ");
  editor.commands.undo();
  expect(promptEditorValueFromDoc(editor.state.doc)).toEqual(value);
  editor.commands.redo();
  expect(editor.getText()).toBe("see ");
});

// ProseMirror leaves plain character deletion to the browser, so these check
// that the cursor steps past the annotation and the annotation survives.
describe("hidden context mentions", () => {
  it("Backspace steps the cursor before an annotation instead of deleting it", () => {
    const editor = editorWith("fix it @a", { from: 7, to: 9 });
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));
    const mention = editor.state.selection.$from.nodeBefore!;
    press(editor, "Backspace");
    expect(editor.state.selection.from).toBe(end - mention.nodeSize);
    expect(promptEditorValueFromDoc(editor.state.doc).mentions).toHaveLength(1);
  });

  it("Delete steps the cursor after an annotation instead of deleting it", () => {
    const editor = editorWith("@a ok", { from: 0, to: 2 });
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 1)));
    const mention = editor.state.selection.$from.nodeAfter!;
    press(editor, "Delete");
    expect(editor.state.selection.from).toBe(1 + mention.nodeSize);
    expect(promptEditorValueFromDoc(editor.state.doc).mentions).toHaveLength(1);
  });

  it("still deletes an ordinary mention with Backspace", () => {
    const editor = new Editor({
      extensions: promptEditorExtensions({ getPlaceholder: () => "" }),
      content: promptEditorContentFromValue({
        text: "see @bb",
        mentions: [{ kind: "project", projectId: "p", label: "bb", from: 4, to: 7 }],
      }),
    });
    editors.push(editor);
    const end = editor.state.doc.content.size - 1;
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, end)));
    press(editor, "Backspace");
    expect(promptEditorValueFromDoc(editor.state.doc).mentions).toHaveLength(0);
  });
});
