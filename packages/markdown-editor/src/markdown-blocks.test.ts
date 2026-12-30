// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { describe, expect, it } from "vite-plus/test";
import { markdownExtensions } from "./engine";
import { loadMarkdownBlocks, saveMarkdownBlocks } from "./markdown-blocks";

const VIDEO = `<div style="margin-block: 1rem;">
  <video src="/a.mp4" autoplay loop muted playsinline></video>
</div>`;

const DOCUMENT = `${[
  "# Release notes",
  "Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to open the <strong>command menu</strong>.",
  VIDEO,
  '> <div>\n> <video src="/q.mp4"></video>\n> </div>',
  "- [x] Done\n- [ ] Todo",
  "**Note**\nthis line stays wrapped.",
  "| a | b |\n|---|:-:|\n| one<br>two | <kbd>k</kbd> |",
  "<p>Intro</p><style",
  "## After unclosed HTML",
  "See [the docs][ref] and _underscores_.",
  "<!-- a comment -->",
  "1. one\n1. two",
  "Original body.",
  '[ref]: https://example.com "Title"',
].join("\n\n")}\n`;

function open(markdown: string) {
  const editor = new Editor({
    extensions: markdownExtensions(),
    content: "",
  });
  const blocks = loadMarkdownBlocks(editor, markdown, (source) => source, false);
  const save = () =>
    saveMarkdownBlocks(editor, blocks, (nodes) =>
      editor.storage.markdown.serializer.serialize(editor.schema.topNodeType.create(null, nodes)),
    );
  return { editor, save, blocks };
}

function textPosition(editor: Editor, text: string) {
  let position = -1;
  editor.state.doc.descendants((node, pos) => {
    if (position < 0 && node.isText && node.text?.includes(text))
      position = pos + node.text.indexOf(text);
  });
  return position;
}

function topLevelRange(editor: Editor, text: string) {
  let range = { from: 0, to: 0 };
  editor.state.doc.forEach((node, offset) => {
    if (!range.to && node.textContent.includes(text))
      range = { from: offset, to: offset + node.nodeSize };
  });
  return range;
}

describe("markdown blocks", () => {
  it("checks a bounded number of original blocks when pasting many paragraphs", () => {
    const { editor } = open("");
    try {
      const paragraph = (source: string) =>
        editor.schema.nodes.paragraph!.create(null, editor.schema.text(source));
      const blocks = Array.from({ length: 1024 }, (_, index) => ({
        source: String(index),
        after: "\n\n",
        nodes: [paragraph(String(index))],
      }));
      const pasted = Array.from({ length: 256 }, (_, index) => paragraph("New " + index));
      const nodes = [...pasted, ...blocks.flatMap((block) => block.nodes)];
      const doc = editor.schema.topNodeType.create(null, nodes);
      let reads = 0;
      const observed = new Proxy(blocks, {
        get(target, key, receiver) {
          if (typeof key === "string" && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      const result = saveMarkdownBlocks(
        { state: { doc } },
        { blocks: observed, leading: "", newline: true },
        (edited) => edited.map((node) => node.textContent).join("\n\n"),
      );
      expect(result).toBe(nodes.map((node) => node.textContent).join("\n\n") + "\n\n");
      expect(reads).toBeLessThan(10 * nodes.length);
    } finally {
      editor.destroy();
    }
  });

  it("keeps a live original's spelling and hidden references when a copy precedes it", () => {
    const original = "_x_\n\n[ref]: https://example.com\n\n*x*\n";
    const { editor, save } = open(original);
    try {
      const clone = editor.schema.nodeFromJSON(editor.state.doc.firstChild!.toJSON());
      editor.view.dispatch(editor.state.tr.insert(0, clone));
      expect(save()).toBe("*x*\n\n" + original);
      editor.commands.undo();
      expect(save()).toBe(original);
      editor.commands.redo();
      expect(save()).toBe("*x*\n\n" + original);
    } finally {
      editor.destroy();
    }
  });

  it("compares the whole node run before restoring source after a replacement", () => {
    const { editor, blocks, save } = open("_a_\n\nb\n");
    try {
      const first = blocks.blocks[0]!;
      first.source = "_a_\n\nb";
      first.nodes.push(...blocks.blocks.pop()!.nodes);
      first.after = "\n";
      const copy = editor.schema.nodeFromJSON(editor.state.doc.toJSON());
      editor.view.dispatch(
        editor.state.tr.replaceWith(0, editor.state.doc.content.size, copy.content),
      );
      expect(save()).toBe("_a_\n\nb\n");
      editor.commands.insertContentAt(textPosition(editor, "b"), "new ");
      expect(save()).toBe("*a*\n\nnew b\n");
    } finally {
      editor.destroy();
    }
  });

  it("saves an unedited document byte for byte", () => {
    const { editor, save } = open(DOCUMENT);
    try {
      expect(save()).toBe(DOCUMENT);
    } finally {
      editor.destroy();
    }
  });

  it.each([
    [
      "the last paragraph",
      (editor: Editor) =>
        editor.commands.insertContentAt(textPosition(editor, "Original body."), "Edited "),
      DOCUMENT.replace("Original body.", "Edited Original body."),
    ],
    [
      "the heading",
      (editor: Editor) => editor.commands.insertContentAt(textPosition(editor, "Release"), "New "),
      DOCUMENT.replace("# Release notes", "# New Release notes"),
    ],
    [
      "around a deleted task list",
      (editor: Editor) => {
        const { from, to } = topLevelRange(editor, "Done");
        editor.view.dispatch(editor.state.tr.delete(from, to));
      },
      DOCUMENT.replace("- [x] Done\n- [ ] Todo\n\n", ""),
    ],
    [
      "an inserted paragraph",
      (editor: Editor) =>
        editor.view.dispatch(
          editor.state.tr.insert(
            topLevelRange(editor, "Release notes").to,
            editor.schema.nodes.paragraph!.create(null, editor.schema.text("Inserted.")),
          ),
        ),
      DOCUMENT.replace("# Release notes\n\n", "# Release notes\n\nInserted.\n\n"),
    ],
  ])("rewrites only %s", (_name, edit, expected) => {
    const { editor, save } = open(DOCUMENT);
    try {
      edit(editor);
      expect(save()).toBe(expected);
    } finally {
      editor.destroy();
    }
  });

  it("parses each block on its own", () => {
    const { editor } = open(DOCUMENT);
    try {
      const headings: string[] = [];
      editor.state.doc.forEach((node) => {
        if (node.type.name === "heading") headings.push(node.textContent);
      });
      expect(headings).toEqual(["Release notes", "After unclosed HTML"]);
    } finally {
      editor.destroy();
    }
  });

  it.each([
    [
      "only reference definitions",
      "[ref]: https://example.com\n",
      "Z\n\n[ref]: https://example.com\n",
    ],
    [
      "old Mac line endings",
      "Line one\rstill\r\rSecond <div>x</div>\r",
      "ZLine one still\n\nSecond <div>x</div>\r",
    ],
    [
      "a reference title ending in a backslash",
      'See [x][r].\n\n[r]: https://e.com "a\\\\"\n',
      'ZSee [x](https://e.com).\n\n[r]: https://e.com "a\\\\"\n',
    ],
    [
      "an unclosed fence after a reference",
      "Text [l][r].\n\n[r]: https://e.com\n\n```js\nconst a = 1;\n",
      "ZText [l](https://e.com).\n\n[r]: https://e.com\n\n```js\nconst a = 1;\n",
    ],
  ])("keeps a document with %s intact", (_name, markdown, edited) => {
    const { editor, save } = open(markdown);
    try {
      expect(save()).toBe(markdown);
      editor.commands.setTextSelection(1);
      editor.commands.insertContent("Z");
      expect(save()).toBe(edited);
    } finally {
      editor.destroy();
    }
  });

  it.each([
    ["a multi-line directive", ":::note\nBe careful here.\n:::", "Be careful", "Be careful now"],
    ["display math", "$$\na*b\n$$", "a*b", "a*b*c"],
    ["a directive in a list item", "- item\n  :::tip\n  hi\n  :::", "hi", "hi there"],
  ])("edits %s as raw source", (_name, block, from, to) => {
    const markdown = `Intro.\n\n${block}\n\nOutro.\n`;
    const { editor, save } = open(markdown);
    try {
      const raw: string[] = [];
      editor.state.doc.forEach((node) => {
        if (node.type.name === "htmlBlock") raw.push(node.textContent);
      });
      expect(raw).toEqual([block]);
      const at = textPosition(editor, from) + from.length;
      editor.commands.insertContentAt(at, to.slice(from.length));
      expect(save()).toBe(markdown.replace(from, to));
    } finally {
      editor.destroy();
    }
  });

  it("keeps directive-like text inside code as code", () => {
    const { editor } = open("`::x` and\n\n```\n:::note\n```\n");
    try {
      const types: string[] = [];
      editor.state.doc.forEach((node) => types.push(node.type.name));
      expect(types).toEqual(["paragraph", "codeBlock"]);
    } finally {
      editor.destroy();
    }
  });

  it.each([
    ["an HTML comment", "<!-- gitbutler-agent-setup:start -->", "setup"],
    ["a placeholder tag", "Name a skill <kebab-name> today.", "today"],
    ["an HTML-like block", "<DIGEST IF FILE PATH UNAVAILABLE>", "DIGEST"],
    ["a list item opening with a comment", "- <!-- note --> item\n- two", "two"],
  ])("edits inside %s byte for byte", (_name, block, after) => {
    const markdown = `Intro.\n\n${block}\n\nOutro.\n`;
    const { editor, save } = open(markdown);
    try {
      editor.commands.insertContentAt(textPosition(editor, after) + after.length, "X");
      expect(save()).toBe(markdown.replace(after, `${after}X`));
    } finally {
      editor.destroy();
    }
  });
});

describe("Markdown editing round trips", () => {
  it.each([
    ["- all ~1,300 records\n", "- New all ~1,300 records\n"],
    ["Visit https://example.com/docs\n", "New Visit https://example.com/docs\n"],
    ["Visit https://example.com/docs.\n", "New Visit https://example.com/docs.\n"],
    [
      "- Visit https://example.com/a_b?q=one&n=2\n",
      "- New Visit https://example.com/a_b?q=one&n=2\n",
    ],
    ["Visit https://example.com/~user\n", "New Visit https://example.com/~user\n"],
  ])("does not add syntax when editing %s", (source, expected) => {
    const { editor, save } = open(source);
    try {
      editor.view.dispatch(
        editor.state.tr.insertText(
          "New ",
          textPosition(editor, source.includes("Visit") ? "Visit" : "all"),
        ),
      );
      expect(save()).toBe(expected);
      const reopened = open(save());
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });

  it("uses paragraphs for ordinary Enter after leaving a list", () => {
    const { editor, save } = open("- Item\n");
    try {
      editor.commands.setTextSelection(textPosition(editor, "Item") + 4);
      editor.commands.keyboardShortcut("Enter");
      editor.commands.keyboardShortcut("Enter");
      editor.view.dispatch(editor.state.tr.insertText("Let me know."));
      editor.commands.keyboardShortcut("Enter");
      editor.view.dispatch(editor.state.tr.insertText("Thanks."));
      expect(save()).toBe("- Item\n\nLet me know.\n\nThanks.\n");
      expect(editor.getHTML()).not.toContain("<br");
    } finally {
      editor.destroy();
    }
  });

  it("preserves intentional hard breaks without backslash syntax", () => {
    const { editor, save } = open("- Item\n\nThanks.\n");
    try {
      editor.commands.setTextSelection(textPosition(editor, "Thanks.") + 7);
      editor.commands.setHardBreak();
      editor.commands.setHardBreak();
      editor.view.dispatch(editor.state.tr.insertText("Goodbye."));
      expect(save()).toBe("- Item\n\nThanks.<br><br>Goodbye.\n");
      const reopened = open(save());
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });

  it.each(["Text\n", "- Text\n", "> Text\n"])(
    "preserves Shift+Enter at the start of %s",
    (source) => {
      const { editor, save } = open(source);
      try {
        editor.commands.setTextSelection(textPosition(editor, "Text"));
        editor.commands.keyboardShortcut("Shift-Enter");
        expect(editor.getHTML()).toContain("<br>Text");
        const reopened = open(save());
        try {
          expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
        } finally {
          reopened.editor.destroy();
        }
      } finally {
        editor.destroy();
      }
    },
  );

  it.each([
    ["Text\n", "<br>\n"],
    ["- Text\n", "- <br>\n"],
    ["> Text\n", "> <br>\n"],
    ["- [ ] Text\n", "- [ ] <br>\n"],
    ["1. Text\n", "1. <br>\n"],
    ["- First\n\n  Text\n", "- First\n\n  <br>\n"],
    ["- Text\n\n  Next\n", "- <br>\n\n  Next\n"],
    ["> First\n>\n> Text\n", "> First\n>\n> <br>\n"],
    ["> Text\n>\n> Next\n", "> <br>\n>\n> Next\n"],
  ])("preserves a paragraph containing only a hard break in %j", (source, expectedSaved) => {
    const { editor, save } = open(source);
    try {
      const start = textPosition(editor, "Text");
      editor.commands.setTextSelection({ from: start, to: start + 4 });
      editor.commands.setHardBreak();
      const saved = save();
      expect(saved).toBe(expectedSaved);
      const reopened = open(saved);
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
        expect(reopened.editor.getHTML()).not.toContain("data-html-block");
        expect(reopened.editor.getHTML()).not.toContain("data-html-source");
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });

  it.each([
    "\\~~~deleted~~",
    "Prefix \\~~~deleted~~",
    "~~deleted~~\\~",
    "~~\\~deleted~~",
    "~~deleted\\~~~",
  ])("preserves a literal tilde beside strike delimiters in %s", (line) => {
    const { editor, save } = open(
      `${line}\n\nKeep this paragraph.\n\n## Keep this heading\n\n- Keep this list item\n`,
    );
    try {
      editor.view.dispatch(editor.state.tr.insertText("x", textPosition(editor, "deleted") + 1));
      const reopened = open(save());
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });

  it.each([
    "*literal*",
    "_literal_",
    "~~literal~~",
    "[label](target)",
    "# heading",
    "- item",
    "1. item",
    "\\~literal",
    "&copy;",
    "&lt;kbd&gt;",
    "<script>alert(1)</script>",
  ])("keeps typed %s literal after reopening", (text) => {
    const { editor, save } = open("");
    try {
      editor.view.dispatch(editor.state.tr.insertText(text, 1));
      const reopened = open(save());
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });

  it("keeps unedited legacy backslash lines intact when editing another paragraph", () => {
    const source = "- First item\n\nLet me know what you think.\\\n\\\n\nKeep this paragraph.\n";
    const { editor, save } = open(source);
    try {
      editor.view.dispatch(editor.state.tr.insertText("New ", textPosition(editor, "Keep")));
      expect(save()).toBe(
        "- First item\n\nLet me know what you think.\\\n\\\n\nNew Keep this paragraph.\n",
      );
    } finally {
      editor.destroy();
    }
  });
});

describe("Markdown serializer safeguards", () => {
  it.each([
    "- all ~1,300 and ~~removed~~ records\n",
    "Visit [https://example.com](https://example.com)**.** now.\n",
    "Visit [https://example.com](https://example.com)*.* now.\n",
    "Visit [https://example.com](https://example.com)~~.~~ now.\n",
    "Visit [https://example.com](https://example.com)**!** now.\n",
    "Visit **(**[https://example.com](https://example.com) now.\n",
    "Visit *(*[https://example.com](https://example.com) now.\n",
    "Visit ~~(~~[https://example.com](https://example.com) now.\n",
    "Visit [the docs](https://example.com) now.\n",
    'Visit [https://example.com](https://example.com "A title") now.\n',
    "Visit **https://example.com** now.\n",
    "Visit [https://example.com**!**](https://example.com) now.\n",
    "Visit [Label<br>https://example.com](https://example.com) now.\n",
    "Visit [https://example.com<br>Label](https://example.com) now.\n",
    "Visit [https://example.com/a*](https://example.com/a*) now.\n",
    "Visit <https://example.com/?q=&copy;> now.\n",
    "[https://example.com](https://example.com)Suffix\n",
    "Prefix[https://example.com](https://example.com)\n",
    "Visit [https://example.com](https://example.com)~more\n",
    "First  \nsecond\n",
    "First<br><br>second\n",
    "| a | b |\n| --- | --- |\n| First<br>second | ~3 |\n",
  ])("preserves semantics after editing %s", (source) => {
    const { editor, save } = open(source);
    try {
      let first = -1;
      editor.state.doc.descendants((node, pos) => {
        if (first < 0 && node.isText) first = pos;
      });
      editor.view.dispatch(editor.state.tr.insertText("New ", first));
      const reopened = open(save());
      try {
        expect(reopened.editor.state.doc.toJSON()).toEqual(editor.state.doc.toJSON());
      } finally {
        reopened.editor.destroy();
      }
    } finally {
      editor.destroy();
    }
  });
});

describe("Markdown table, task list and link round trips", () => {
  it.each([
    [
      "a table with a piped code span and an image-only cell",
      "| Project | Code | Image |\n| --- | --- | --- |\n| Docs | `a\\|b` | ![icon](https://example.com/icon.png) |\n",
    ],
    ["a tight task list", "- [ ] Docs\n- [x] Ready\n"],
    ["a loose task list", "- [ ] Docs\n\n- [x] Ready\n"],
    ["a link into a folder", "Docs: [Setup](docs/setup.md) and [Repo](github.com/get-bb/bb).\n"],
  ])("keeps %s when its block is edited", (_name, source) => {
    const { editor, save } = open(source);
    try {
      editor.view.dispatch(editor.state.tr.insertText("New ", textPosition(editor, "Docs")));
      expect(save()).toBe(source.replace("Docs", "New Docs"));
    } finally {
      editor.destroy();
    }
  });

  it.each(["javascript:alert(1)", " javascript:alert(1)", "java\nscript:alert(1)"])(
    "still refuses the script link %j",
    (href) => {
      const { editor } = open("Docs\n");
      try {
        editor.commands.setContent({
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "text", text: "x", marks: [{ type: "link", attrs: { href } }] }],
            },
          ],
        });
        expect(editor.getHTML()).not.toContain("script:");
      } finally {
        editor.destroy();
      }
    },
  );
});
