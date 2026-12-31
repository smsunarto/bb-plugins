// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { Slice } from "@tiptap/pm/model";
import { expect, it, vi } from "vite-plus/test";
import { promptEditorExtensions } from "../editor/prompt-editor-extensions";
import {
  handlePromptEditorPaste,
  PASTED_TEXT_ATTACHMENT_MIN_LENGTH,
  type PromptPasteContext,
} from "./prompt-clipboard";

it("skips the rich HTML walk for a copied message or text that becomes an attachment", () => {
  const editor = new Editor({ extensions: promptEditorExtensions({ getPlaceholder: () => "" }) });
  const parse = vi.spyOn(DOMParser.prototype, "parseFromString");
  const attached: File[] = [];
  const ctx: PromptPasteContext = {
    editorRef: { current: editor },
    pasteWithoutFormattingRef: { current: false },
    onAttachFilesRef: { current: undefined },
    attachFilesWithHistoryRef: {
      current: (files) => {
        attached.push(...files);
      },
    },
    lastSyncedEditorValueRef: { current: null },
    onChangeRef: { current: () => {} },
    promptActions: undefined,
    parseLink: () => null,
    readCopiedMessage: () => ({ text: "A copied message", imageUrl: "" }),
    readCopiedMessageImage: async () => {
      throw new Error("no image expected");
    },
    showError: (message) => {
      throw new Error(message);
    },
  };
  const paste = (text: string) => {
    const event = new Event("paste", { cancelable: true });
    Object.assign(event, {
      clipboardData: {
        items: [],
        getData: (kind: string) => (kind === "text/html" ? "<p>HTML fallback</p>" : text),
      },
    });
    expect(handlePromptEditorPaste(ctx, editor.view, event as ClipboardEvent, Slice.empty)).toBe(
      true,
    );
    expect(event.defaultPrevented).toBe(true);
  };
  try {
    paste("ignored");
    expect(editor.getText()).toBe("A copied message");
    expect(parse).not.toHaveBeenCalled();
    ctx.onAttachFilesRef.current = () => {};
    ctx.readCopiedMessage = () => null;
    paste("a".repeat(PASTED_TEXT_ATTACHMENT_MIN_LENGTH));
    expect(attached).toHaveLength(1);
    expect(attached[0]?.size).toBe(PASTED_TEXT_ATTACHMENT_MIN_LENGTH);
    expect(parse).not.toHaveBeenCalled();
    paste("");
    expect(parse).toHaveBeenCalledTimes(1);
    expect(editor.getText()).toContain("HTML fallback");
  } finally {
    parse.mockRestore();
    editor.destroy();
  }
});
