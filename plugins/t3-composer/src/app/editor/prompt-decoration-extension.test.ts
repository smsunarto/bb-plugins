// @vitest-environment jsdom

import { Editor } from "@tiptap/core";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  PROMPT_DECORATION_LARGE_DOC_REBUILD_DELAY_MS,
  PROMPT_DECORATION_LARGE_DOC_SIZE,
  getPromptDecorationSet,
  refreshPromptDecorations,
  type PromptDecorationExtensionOptions,
} from "./prompt-decoration-extension";
import { promptEditorExtensions } from "./prompt-editor-extensions";
import { promptEditorSerializationFromDoc } from "./prompt-editor-serialization";

const HIGHLIGHT_CLASS = "test-highlight";

const highlightSource = {
  id: "host:highlight",
  generation: 0,
  effects: [
    {
      id: "highlight",
      className: HIGHLIGHT_CLASS,
      match: (text: string) =>
        Array.from(text.matchAll(/\bhighlight\b/gu), (match) => ({
          from: match.index,
          to: match.index + match[0].length,
        })),
    },
  ],
};

function createEditor(content: object, options: PromptDecorationExtensionOptions = {}): Editor {
  return new Editor({
    extensions: promptEditorExtensions({
      getPlaceholder: () => "",
      ...options,
    }),
    content,
  });
}

function paragraphContent(text: string): object {
  return {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

function decorationClasses(editor: Editor): string[] {
  return (
    getPromptDecorationSet(editor.state)
      ?.find()
      .map((decoration) => decoration.spec.className)
      .filter((className): className is string => typeof className === "string") ?? []
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("PromptDecorationExtension", () => {
  it("maps serialized offsets across an atomic mention", () => {
    const editor = createEditor(
      {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "pre " },
              {
                type: "mention",
                attrs: {
                  mention: {
                    kind: "plugin",
                    pluginId: "sample",
                    provider: "people",
                    id: "alice",
                    label: "@alice",
                  },
                  serializedText: "@alice",
                },
              },
              { type: "text", text: " post" },
            ],
          },
        ],
      },
      {
        getDecorationSources: () => [
          {
            id: "plugin:mentions",
            generation: 1,
            effects: [
              {
                id: "mention-through-suffix",
                className: "mention-range",
                match(text) {
                  const from = text.indexOf("@alice");
                  return [{ from, to: text.length }];
                },
              },
            ],
          },
        ],
      },
    );
    const serialization = promptEditorSerializationFromDoc(editor.state.doc);

    expect(serialization.text).toBe("pre @alice post");
    expect(serialization.offsetMapping).toEqual([
      { textFrom: 0, textTo: 4, docFrom: 1, docTo: 5, kind: "text" },
      { textFrom: 4, textTo: 10, docFrom: 5, docTo: 6, kind: "mention" },
      { textFrom: 10, textTo: 15, docFrom: 6, docTo: 11, kind: "text" },
    ]);
    const mentionDecorations = getPromptDecorationSet(editor.state)
      ?.find(5, 6, (spec) => spec.className === "mention-range")
      .filter((decoration) => decoration.from === 5 && decoration.to === 6);
    expect(mentionDecorations).toHaveLength(1);
    expect(decorationClasses(editor).filter((name) => name === "mention-range")).toHaveLength(2);
    editor.destroy();
  });

  it("disables a throwing rule until its source generation changes", () => {
    let generation = 1;
    const match = vi.fn((text: string) => {
      if (generation === 1) throw new Error("bad matcher");
      return [{ from: 0, to: text.length }];
    });
    const onRuleError = vi.fn();
    const editor = createEditor(paragraphContent("paint me"), {
      getDecorationSources: () => [
        {
          id: "plugin:thrower",
          generation,
          effects: [{ id: "throws", className: "eventual", match }],
        },
      ],
      onRuleError,
    });

    expect(decorationClasses(editor)).not.toContain("eventual");
    refreshPromptDecorations(editor);
    expect(decorationClasses(editor)).not.toContain("eventual");
    expect(match).toHaveBeenCalledTimes(1);
    expect(onRuleError).toHaveBeenCalledTimes(1);

    generation = 2;
    refreshPromptDecorations(editor);
    expect(decorationClasses(editor)).toContain("eventual");
    expect(match).toHaveBeenCalledTimes(2);
    editor.destroy();
  });

  it("defers rebuilds on large docs while mapping existing decorations", () => {
    vi.useFakeTimers();
    const bulk = "x".repeat(PROMPT_DECORATION_LARGE_DOC_SIZE + 100);
    const editor = createEditor(paragraphContent(`highlight ${bulk}`), {
      getDecorationSources: () => [highlightSource],
    });
    const highlightDecorations = () =>
      (getPromptDecorationSet(editor.state)?.find() ?? []).filter(
        (decoration) => decoration.spec.className === HIGHLIGHT_CLASS,
      );

    expect(highlightDecorations()).toHaveLength(1);
    const initialFrom = highlightDecorations()[0]!.from;

    editor.commands.insertContentAt(1, "pre ");
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, " highlight");
    expect(highlightDecorations()).toHaveLength(1);
    expect(highlightDecorations()[0]!.from).toBe(initialFrom + "pre ".length);

    vi.advanceTimersByTime(PROMPT_DECORATION_LARGE_DOC_REBUILD_DELAY_MS);
    expect(highlightDecorations()).toHaveLength(2);

    editor.commands.insertContentAt({ from: 10, to: 11 }, "x");
    expect(highlightDecorations()).toHaveLength(2);
    vi.advanceTimersByTime(PROMPT_DECORATION_LARGE_DOC_REBUILD_DELAY_MS);
    expect(highlightDecorations()).toHaveLength(1);
    editor.destroy();
  });
});
