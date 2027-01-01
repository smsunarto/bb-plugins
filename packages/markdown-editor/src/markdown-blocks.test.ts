// @vitest-environment jsdom
import { Editor } from "@tiptap/core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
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

let sharedEditor: Editor;
beforeAll(() => {
  sharedEditor = new Editor({
    extensions: markdownExtensions(),
    content: "",
  });
});
afterAll(() => {
  sharedEditor?.destroy();
});

function open(markdown: string, editor: Editor = sharedEditor) {
  if (editor === sharedEditor) editor.commands.clearContent(false);
  const blocks = loadMarkdownBlocks(editor, markdown, (source) => source, false);
  const save = () =>
    saveMarkdownBlocks(editor, blocks, (nodes) =>
      editor.storage.markdown.serializer.serialize(editor.schema.topNodeType.create(null, nodes)),
    );
  return { editor, save, blocks };
}

function expectRoundTrip(editor: Editor, saved: string) {
  const expected = editor.state.doc.toJSON();
  loadMarkdownBlocks(editor, saved, (source) => source, false);
  expect(editor.state.doc.toJSON()).toEqual(expected);
}

function textPosition(editor: Editor, text: string) {
  let position = -1;
  editor.state.doc.descendants((node, pos) => {
    if (position < 0 && node.isText && node.text?.includes(text))
      position = pos + node.text.indexOf(text);
  });
  return position;
}

describe("markdown blocks", () => {
  it("saves an unedited document byte for byte and parses each block on its own", () => {
    const { editor, save } = open(DOCUMENT);
    expect(save()).toBe(DOCUMENT);
    const headings: string[] = [];
    editor.state.doc.forEach((node) => {
      if (node.type.name === "heading") headings.push(node.textContent);
    });
    expect(headings).toEqual(["Release notes", "After unclosed HTML"]);
  });
});

describe("Markdown editing round trips", () => {
  it.each([
    ["Text\n", "<br>\n"],
    ["- Text\n", "- <br>\n"],
    ["> Text\n", "> <br>\n"],
    ["- [ ] Text\n", "- [ ] <br>\n"],
    ["1. Text\n", "1. <br>\n"],
    ["- First\n\n  Text\n", "- First\n\n  <br>\n"],
    ["> Text\n>\n> Next\n", "> <br>\n>\n> Next\n"],
  ])("preserves a paragraph containing only a hard break in %j", (source, expectedSaved) => {
    const { editor, save } = open(source);
    const start = textPosition(editor, "Text");
    editor.commands.setTextSelection({ from: start, to: start + 4 });
    editor.commands.setHardBreak();
    const saved = save();
    expect(saved).toBe(expectedSaved);
    expectRoundTrip(editor, saved);
    expect(editor.getHTML()).not.toContain("data-html-block");
    expect(editor.getHTML()).not.toContain("data-html-source");
  });
});

describe("Markdown serializer safeguards", () => {
  it.each([
    "- all ~1,300 and ~~removed~~ records\n",
    "Visit [https://example.com](https://example.com)**.** now.\n",
    "Visit **(**[https://example.com](https://example.com) now.\n",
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
    "| a | b |\n| --- | --- |\n| First<br>second | ~3 |\n",
  ])("preserves semantics after editing %s", (source) => {
    const { editor, save } = open(source);
    let first = -1;
    editor.state.doc.descendants((node, pos) => {
      if (first < 0 && node.isText) first = pos;
    });
    editor.view.dispatch(editor.state.tr.insertText("New ", first));
    expectRoundTrip(editor, save());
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
    editor.view.dispatch(editor.state.tr.insertText("New ", textPosition(editor, "Docs")));
    expect(save()).toBe(source.replace("Docs", "New Docs"));
  });
});
