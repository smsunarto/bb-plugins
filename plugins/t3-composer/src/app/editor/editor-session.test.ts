// @vitest-environment jsdom
import type { ComposerDraftSnapshot, PluginComposerApi } from "@get-bb/plugin-sdk/app";
import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { EditorSession } from "./editor-session";
import { promptEditorExtensions } from "./prompt-editor-extensions";

type Prompt = Pick<ComposerDraftSnapshot, "text" | "mentions">;

const editors: Editor[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

/** A session for bb's draft `text`. `open` gives it an editor that reports as the composer's does. */
function start(text = "", { isTouch = false } = {}) {
  const bb = { key: "draft", draft: { text, mentions: [] } as Prompt, writes: 0 };
  const composer = {
    get key() {
      return bb.key;
    },
    get draft() {
      return bb.draft;
    },
    replace(next: Prompt) {
      bb.draft = next;
      bb.writes += 1;
    },
  } as unknown as PluginComposerApi;
  const session = new EditorSession(composer, isTouch);
  function open() {
    const editor = new Editor({
      extensions: promptEditorExtensions({ getPlaceholder: () => "" }),
      onUpdate: () => session.report(null),
    });
    editors.push(editor);
    session.attach(editor, { text: "", mentions: [] });
    session.pull(bb.draft);
    return editor;
  }
  return { bb, session, open };
}

describe("EditorSession", () => {
  it("tells bb of an edit, and does not pull that edit back", () => {
    const { bb, session, open } = start("one");
    const editor = open();
    expect(editor.getText()).toBe("one");
    editor.commands.setTextSelection(4);
    editor.commands.insertContent(" two");
    expect(bb.draft.text).toBe("one two");
    expect(session.pull(bb.draft)).toBe(false);
    // A draft bb changed itself reaches the editor, and is not reported back.
    const { writes } = bb;
    expect(session.pull({ text: "three", mentions: [] })).toBe(true);
    expect(session.prompt.text).toBe("three");
    expect(bb.writes).toBe(writes);
  });

  it("has its follower forget and look again when another draft comes in", () => {
    const { session, open } = start("one");
    open();
    const heard: string[] = [];
    session.follow({
      reset: () => heard.push("reset"),
      caretMoved: ({ state }) => heard.push(state.doc.textContent),
    });
    session.pull({ text: "two", mentions: [] });
    expect(heard).toEqual(["reset", "two"]);
  });

  it("writes to bb's draft while there is no editor", () => {
    const { bb, session } = start("say");
    session.insertWords("  hello\nthere ");
    expect(bb.draft.text).toBe("say hello there");
    session.insertPasted("KEY", { ownLine: true });
    expect(bb.draft.text).toBe("say hello there\nKEY");
    expect(session.insert({ text: "x", mentions: [] })).toBe(false);
  });

  it("sets spoken words apart from the words beside them, and takes them as they are", () => {
    const { bb, session, open } = start("ab");
    const editor = open();
    editor.commands.setTextSelection(2);
    session.insertWords("use <b>bold</b>");
    expect(bb.draft.text).toBe("a use <b>bold</b> b");
    session.insertWords("   ");
    expect(bb.draft.text).toBe("a use <b>bold</b> b");
  });

  it("asks for focus on a touch screen only when an insert says so", () => {
    const { session, open } = start("", { isTouch: true });
    const focus = vi.spyOn(open().commands, "focus");
    session.requestFocus();
    session.insert({ text: "a", mentions: [] });
    expect(document.activeElement).toBe(document.body);
    expect(focus).not.toHaveBeenCalled();
  });

  it("keeps a request for focus until there is an editor", () => {
    const { session, open } = start("one");
    session.requestFocus();
    const editor = open();
    // The caret went to the end of what the editor opened on.
    expect(editor.state.selection.from).toBe(editor.state.doc.content.size - 1);
  });
});
