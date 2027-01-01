import { describe, expect, it } from "vite-plus/test";
import { getSchema } from "@tiptap/core";
import { promptEditorExtensions } from "./prompt-editor-extensions";
import { Node } from "@tiptap/pm/model";
import { TextSelection } from "@tiptap/pm/state";
import type { ComposerMention } from "@get-bb/plugin-sdk/app";
import {
  promptEditorClipboardTextFromSlice,
  promptEditorContentFromValue,
  promptEditorCopiedSlice,
  promptEditorSerializationFromDoc,
  promptEditorValueFromDoc,
  type PromptEditorValue,
} from "./prompt-editor-serialization";

const schema = getSchema(promptEditorExtensions({ getPlaceholder: () => "" }));

function roundTrip(value: PromptEditorValue): PromptEditorValue {
  const node = Node.fromJSON(schema, promptEditorContentFromValue(value));
  return promptEditorValueFromDoc(node);
}

describe("promptEditorCopiedSlice", () => {
  function copiedText(markdown: string, from: string, to: string): string {
    const doc = Node.fromJSON(
      schema,
      promptEditorContentFromValue({ text: markdown, mentions: [] }),
    );
    const positionOf = (needle: string): number => {
      let position: number | null = null;
      doc.descendants((node, nodePosition) => {
        const index = node.isText ? (node.text ?? "").indexOf(needle) : -1;
        if (position === null && index >= 0) {
          position = nodePosition + index;
        }
      });
      if (position === null) {
        throw new Error(`Missing ${needle}`);
      }
      return position;
    };
    const selection = TextSelection.create(doc, positionOf(from), positionOf(to) + to.length);
    return promptEditorClipboardTextFromSlice(
      promptEditorCopiedSlice(selection.content(), selection),
      schema,
    );
  }

  it("keeps the quote around one whole line of a multi-line quote", () => {
    expect(copiedText("> first\n> second", "second", "second")).toBe("> second");
    expect(copiedText("> first\n> second", "econ", "econ")).toBe("econ");
  });

  it("keeps a quote the selection only partly covers", () => {
    expect(copiedText("> quoted\n\nafter", "uoted", "af")).toBe("> uoted\n\naf");
  });
});

describe("prompt editor mention word boundaries", () => {
  function skill(from: number, name: string): ComposerMention {
    return {
      from,
      to: from + 1 + name.length,
      kind: "command",
      trigger: "/",
      name,
      source: "skill",
      origin: "user",
      label: name,
      argumentHint: null,
    };
  }

  function thread(from: number, threadId: string): ComposerMention {
    return {
      from,
      to: from + "@thread:".length + threadId.length,
      kind: "thread",
      threadId,
      label: threadId,
    };
  }

  it.each([
    {
      name: "a word typed right after a pill",
      input: {
        text: "I am lost. /poteto-modeAlso testing",
        mentions: [skill(11, "poteto-mode")],
      },
      expected: {
        text: "I am lost. /poteto-mode Also testing",
        mentions: [skill(11, "poteto-mode")],
      },
    },
    {
      name: "a word typed right before a pill",
      input: { text: "hello/review", mentions: [skill(5, "review")] },
      expected: { text: "hello /review", mentions: [skill(6, "review")] },
    },
    {
      name: "two adjacent pills",
      input: {
        text: "@thread:thr_a@thread:thr_b",
        mentions: [thread(0, "thr_a"), thread(13, "thr_b")],
      },
      expected: {
        text: "@thread:thr_a @thread:thr_b",
        mentions: [thread(0, "thr_a"), thread(14, "thr_b")],
      },
    },
    {
      name: "a pill inside a quote",
      input: { text: "> /reviewAlso", mentions: [skill(2, "review")] },
      expected: { text: "> /review Also", mentions: [skill(2, "review")] },
    },
  ])("separates $name", ({ input, expected }) => {
    const separated = roundTrip(input);
    expect(separated).toEqual(expected);
    expect(roundTrip(separated)).toEqual(expected);
  });
});

describe("prompt editor blockquote offset mapping", () => {
  const threadTarget = {
    kind: "thread",
    threadId: "thr_123",
    projectId: "proj_1",
    label: "@a",
  } as const;

  function threadMentionNode(serializedText: string) {
    return {
      type: "mention",
      attrs: { mention: threadTarget, serializedText },
    };
  }

  it("maps text and mentions in nested quotes with empty lines", () => {
    const doc = Node.fromJSON(schema, {
      type: "doc",
      content: [
        {
          type: "blockquote",
          content: [
            {
              type: "paragraph",
              content: [
                { type: "text", text: "hi" },
                threadMentionNode("@a"),
                { type: "hardBreak" },
                { type: "hardBreak" },
                { type: "text", text: "x" },
              ],
            },
            {
              type: "blockquote",
              content: [{ type: "paragraph", content: [{ type: "text", text: "y" }] }],
            },
          ],
        },
        { type: "paragraph", content: [{ type: "text", text: "r" }] },
      ],
    });

    expect(promptEditorSerializationFromDoc(doc)).toEqual({
      text: "> hi @a\n>\n> x\n> > y\n\nr",
      mentions: [{ ...threadTarget, from: 5, to: 7 }],
      offsetMapping: [
        { textFrom: 2, textTo: 4, docFrom: 2, docTo: 4, kind: "text" },
        { textFrom: 5, textTo: 7, docFrom: 4, docTo: 5, kind: "mention" },
        { textFrom: 12, textTo: 13, docFrom: 7, docTo: 8, kind: "text" },
        { textFrom: 18, textTo: 19, docFrom: 11, docTo: 12, kind: "text" },
        { textFrom: 21, textTo: 22, docFrom: 16, docTo: 17, kind: "text" },
      ],
    });
  });
});
