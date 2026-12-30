import { afterEach, describe, expect, it } from "vite-plus/test";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { Editor } from "@tiptap/core";
import { MarkdownEditor, type MarkdownEditorProps } from "./editor";
import { createMarkdownEditor, sourceModeReason } from "./engine";
import { highlightMatches } from "./highlight";

afterEach(cleanup);

it("only rescans highlights when the document changes", () => {
  const { editor } = createMarkdownEditor({ value: "One {{name}}.\n\nTwo {{name}}." });
  let scans = 0;
  class CountingPattern extends RegExp {
    override [Symbol.matchAll](text: string) {
      scans++;
      return super[Symbol.matchAll](text);
    }
  }
  const marks = () => editor.view.dom.querySelectorAll(".placeholder-match");
  try {
    highlightMatches(editor, new CountingPattern("{{name}}", "g"), "placeholder-match");
    expect(marks()).toHaveLength(2);
    const initial = scans;
    expect(initial).toBeGreaterThan(0);
    for (const position of [2, 4, 7, 10]) editor.commands.setTextSelection(position);
    editor.view.dispatch(editor.state.tr.setMeta("unrelated", true));
    expect(scans).toBe(initial);
    editor.commands.insertContent("X");
    expect(marks()).toHaveLength(1);
    expect(scans).toBeGreaterThan(initial);
    editor.commands.undo();
    expect(marks()).toHaveLength(2);
  } finally {
    editor.destroy();
  }
});

function Controlled(
  props: Omit<MarkdownEditorProps, "onChange"> & { onChange?(text: string): void },
) {
  const [value, setValue] = useState(props.value);
  return (
    <MarkdownEditor
      {...props}
      value={value}
      onChange={(text) => {
        setValue(text);
        props.onChange?.(text);
      }}
    />
  );
}

it("restores original noncanonical Markdown after rich edit and undo", () => {
  const original = "---\ntitle: Test\n---\n\n__Keep me__\n\n* untouched\n";
  const { editor, session } = createMarkdownEditor({ value: original });
  editor.commands.insertContentAt(3, "x");
  expect(session.getMarkdown()).not.toBe(original);
  expect(session.getMarkdown()).toContain("* untouched\n");
  editor.commands.undo();
  expect(session.getMarkdown()).toBe(original);
  editor.destroy();
});

it("serializes a length-checked edit once across validation, update and parent echo", () => {
  const changes: string[] = [];
  let serializations = 0;
  let editor: Editor | null = null;
  render(
    <Controlled
      aria-label="Instructions"
      value="Title"
      maxLength={40}
      onChange={(value) => changes.push(value)}
      onEditor={(value) => {
        editor = value;
        if (!value) return;
        const serializer = value.storage.markdown.serializer;
        const serialize = serializer.serialize.bind(serializer);
        serializer.serialize = (...args: unknown[]) => {
          serializations++;
          return serialize(...args);
        };
      }}
    />,
  );
  act(() => {
    editor!.commands.insertContentAt(6, "!");
  });
  expect(changes).toEqual(["Title!"]);
  expect(serializations).toBe(1);
});

it("invalidates saved text on external loads and keeps output transforms live", () => {
  const { editor, session } = createMarkdownEditor({ value: "_a_" });
  try {
    expect(session.getMarkdown()).toBe("_a_");
    session.load("*a*");
    expect(session.getMarkdown()).toBe("*a*");
    session.load("_a_");
    expect(session.getMarkdown()).toBe("_a_");
  } finally {
    editor.destroy();
  }
  let suffix = "1";
  const custom = createMarkdownEditor({ value: "a", transformOut: (text) => text + suffix });
  try {
    custom.editor.commands.insertContentAt(2, "b");
    expect(custom.session.getMarkdown()).toBe("ab1");
    suffix = "2";
    expect(custom.session.getMarkdown()).toBe("ab2");
  } finally {
    custom.editor.destroy();
  }
});

it("mode switches emit no change or save; external blur saves latest draft once", async () => {
  const changes: string[] = [];
  const blurs: string[] = [];
  render(
    <>
      <Controlled
        aria-label="Instructions"
        value="Original\n"
        onChange={(text) => changes.push(text)}
        onBlur={(text) => blurs.push(text)}
      />
      <button>Outside</button>
    </>,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
  const source = screen.getByRole("textbox");
  source.focus();
  fireEvent.change(source, { target: { value: "Latest\n" } });
  const rich = screen.getByRole("radio", { name: "Rich text" });
  rich.focus();
  fireEvent.click(rich);
  await act(async () => {});
  expect(changes).toEqual(["Latest\n"]);
  expect(blurs).toEqual([]);
  const toggle = screen.getByRole("radio", { name: "Markdown source" });
  toggle.focus();
  fireEvent.click(toggle);
  await act(async () => {});
  expect(changes).toEqual(["Latest\n"]);
  screen.getByRole("textbox").focus();
  screen.getByRole("button", { name: "Outside" }).focus();
  await act(async () => {});
  expect(blurs).toEqual(["Latest\n"]);
});

it("preserves CRLF and suggestion fences in source mode without an initial change", () => {
  const original = "```suggestion\r\nreplacement\r\n```\r\n";
  const changes: string[] = [];
  render(
    <Controlled aria-label="Summary" value={original} onChange={(text) => changes.push(text)} />,
  );
  expect(screen.getByRole("radio", { name: "Rich text" })).toHaveProperty("disabled", true);
  expect(changes).toEqual([]);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "```suggestion\nnew\n```\n" } });
  expect(changes).toEqual(["```suggestion\r\nnew\r\n```\r\n"]);
});

it("installs external Markdown even when reserializing its table would exceed the edit limit", () => {
  const changes: string[] = [];
  const docs: Editor[] = [];
  const value = "|x|y|\n|-|-|\n|A|B|\n\n" + "x".repeat(32741);
  const field = (text: string) => (
    <MarkdownEditor
      aria-label="Rule"
      value={text}
      maxLength={32768}
      onChange={(next) => changes.push(next)}
      onEditor={(e) => {
        if (e) docs.push(e);
      }}
    />
  );
  const view = render(field("Old"));
  const editor = docs[0];
  if (!editor) throw new Error("Missing editor");
  view.rerender(field(value));
  expect(editor.getText()).toContain("x".repeat(50));
  expect(changes).toEqual([]);
  act(() => {
    editor.commands.insertContentAt(editor.state.doc.content.size - 1, "z");
  });
  expect(changes).toEqual([value + "z"]);
});

it("rejects rich transactions exceeding the serialized Markdown limit", () => {
  let editor: Editor | null = null;
  const changes: string[] = [];
  render(
    <Controlled
      aria-label="Rule"
      value="ok"
      maxLength={4}
      onChange={(text) => changes.push(text)}
      onEditor={(value) => {
        editor = value;
      }}
    />,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Rich text" }));
  if (!editor) throw new Error("Rich editor did not mount");
  const active: Editor = editor;
  act(() => {
    active.commands.selectAll();
    active.commands.setBold();
  });
  expect(screen.getByRole("alert").textContent).toContain("4 character");
  expect(changes).toEqual([]);
  expect(active.getText()).toBe("ok");
});

it("does not carry a rejected edit's warning to an externally loaded document", () => {
  const field = (value: string) => (
    <MarkdownEditor aria-label="Rule" value={value} maxLength={4} onChange={() => {}} />
  );
  const view = render(field("ok"));
  fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "longer" } });
  expect(screen.getByRole("alert").textContent).toContain("4 character");
  view.rerender(field("new"));
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps read-only source content and forwards submission shortcuts", () => {
  let submitted = 0;
  render(
    <MarkdownEditor
      aria-label="Review"
      id="review"
      aria-describedby="hint"
      value="saved"
      readOnly
      onChange={() => {
        throw new Error("read-only edit");
      }}
      onKeyDown={(event) => {
        if (event.ctrlKey && event.key === "Enter") submitted++;
      }}
    />,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
  expect(screen.getByRole("textbox")).toHaveProperty("readOnly", true);
  fireEvent.keyDown(screen.getByRole("textbox"), { ctrlKey: true, key: "Enter" });
  expect(submitted).toBe(1);
});

describe("source fidelity gate", () => {
  const embedded = ["before\n\n<!-- hidden -->", "$$\nx\n$$", '::html{src="x"}', "Use <id> here."];
  for (const source of ["[ref]: https://example.com\n", ...embedded]) {
    it(`keeps syntax visible by default: ${source.slice(0, 15)}`, () =>
      expect(sourceModeReason(source)).not.toBeNull());
  }
  for (const source of embedded) {
    it(`lets a raw-syntax editor show: ${source.slice(0, 15)}`, () =>
      expect(sourceModeReason(source, { rawSyntax: true })).toBeNull());
  }
  it("still blocks reference definitions and CRLF in a raw-syntax editor", () => {
    expect(sourceModeReason("[ref]: https://example.com\n", { rawSyntax: true })).not.toBeNull();
    expect(sourceModeReason("a\r\nb", { rawSyntax: true })).not.toBeNull();
  });
});

describe("agent instruction syntax opens in rich text", () => {
  const AGENTS =
    [
      "# Rules",
      "<!-- gitbutler-agent-setup:start -->",
      "Name it `<kebab-name>` or <kebab-name>.",
      "<DIGEST IF FILE PATH UNAVAILABLE>",
      ":::note\nBe careful here.\n:::",
      "<!-- gitbutler-agent-setup:end -->",
    ].join("\n\n") + "\n";

  it("mounts rich without emitting a change", () => {
    const changes: string[] = [];
    render(
      <Controlled
        aria-label="Instructions"
        value={AGENTS}
        onChange={(text) => changes.push(text)}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Instructions" }).tagName).toBe("DIV");
    expect(screen.getByRole("radio", { name: "Rich text" })).toHaveProperty("disabled", false);
    expect(screen.queryByText(/Source mode preserves/)).toBeNull();
    expect(changes).toEqual([]);
  });

  it("keeps every raw block byte-exact when a heading is edited", () => {
    let editor: Editor | null = null;
    const changes: string[] = [];
    render(
      <Controlled
        aria-label="Instructions"
        value={AGENTS}
        onChange={(text) => changes.push(text)}
        onEditor={(value) => {
          editor = value;
        }}
      />,
    );
    act(() => {
      editor!.commands.insertContentAt(1, "Agent ");
    });
    expect(changes.at(-1)).toBe(AGENTS.replace("# Rules", "# Agent Rules"));
  });
});

it("keeps an untouched equal paragraph's source when another paragraph becomes equal", () => {
  const { editor, session } = createMarkdownEditor({ value: "first\n\n__same__\n" });
  editor.commands.insertContentAt({ from: 1, to: 6 }, "same");
  expect(session.getMarkdown()).toBe("same\n\n__same__\n");
  editor.destroy();
});

it("offers rich editing after hidden source is replaced without remounting", () => {
  const changes: string[] = [];
  render(
    <Controlled
      aria-label="Instructions"
      value="![image](data:image/png;base64,aGVsbG8=)"
      onChange={(text) => changes.push(text)}
    />,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Rich text" }));
  expect(
    screen.getByText("Source mode preserves content the rich editor cannot display."),
  ).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Instructions" }), {
    target: { value: "Ordinary Markdown" },
  });
  const rich = screen.getByRole("radio", { name: "Rich text" });
  expect(rich).toHaveProperty("disabled", false);
  expect(screen.getByRole("textbox", { name: "Instructions" }).tagName).toBe("TEXTAREA");
  fireEvent.click(rich);
  expect(screen.getByRole("textbox", { name: "Instructions" }).textContent).toBe(
    "Ordinary Markdown",
  );
  expect(changes).toEqual(["Ordinary Markdown"]);
});

it("renders rich immediately and keeps code containing angle brackets editable", () => {
  let editor: Editor | null = null;
  render(
    <Controlled
      aria-label="Instructions"
      value={"`<id>`\n\n```ts\nArray<T>\n```"}
      onEditor={(value) => {
        editor = value;
      }}
    />,
  );
  const rich = screen.getByRole("textbox", { name: "Instructions" });
  expect(rich.tagName).toBe("DIV");
  expect(screen.getByRole("radio", { name: "Rich text" })).toHaveProperty("disabled", false);
  act(() => {
    editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, " Array<U>");
  });
  expect(screen.getByRole("textbox", { name: "Instructions" })).toBe(rich);
  expect(editor!.getText()).toContain("Array<U>");
});

it("keeps a typed HTML-like value in its active rich session", () => {
  let editor: Editor | null = null;
  render(
    <Controlled
      aria-label="Instructions"
      value="Text"
      onEditor={(value) => {
        editor = value;
      }}
    />,
  );
  const rich = screen.getByRole("textbox", { name: "Instructions" });
  act(() => {
    editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, " <kbd>key</kbd>");
  });
  expect(screen.getByRole("textbox", { name: "Instructions" })).toBe(rich);
});

it("emits hidden reference definitions only once after a cut and reinsertion", () => {
  const { editor, session } = createMarkdownEditor({ value: "x\n\n[ref]: http://e\n\ny" });
  editor.commands.deleteRange({ from: 0, to: 3 });
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: "paragraph",
    content: [{ type: "text", text: "x" }],
  });
  const result = session.getMarkdown();
  expect(result.match(/\[ref\]: http:\/\/e/g)).toHaveLength(1);
  expect(result.indexOf("y")).toBeLessThan(result.lastIndexOf("x"));
  editor.destroy();
});

it("shows and edits bounded skill YAML separately without rewriting the body", () => {
  const changes: string[] = [];
  render(
    <Controlled
      aria-label="SKILL.md"
      value={"---\nname: test\n---\n\n__Body__\n"}
      onChange={(value) => changes.push(value)}
    />,
  );
  expect(screen.getByRole("textbox", { name: "Frontmatter" })).toHaveProperty(
    "value",
    "name: test\n",
  );
  expect(screen.getByRole("textbox", { name: "SKILL.md" }).textContent).toBe("Body");
  expect(changes).toEqual([]);
  fireEvent.change(screen.getByRole("textbox", { name: "Frontmatter" }), {
    target: { value: "name: other\n" },
  });
  expect(changes).toEqual(["---\nname: other\n---\n\n__Body__\n"]);
  fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
  expect(screen.getByRole("textbox", { name: "SKILL.md" })).toHaveProperty("value", "\n__Body__\n");
  fireEvent.click(screen.getByRole("radio", { name: "Rich text" }));
  expect(changes).toHaveLength(1);
});

it("keeps body identity and YAML bytes through body edits and invalid intermediate YAML", () => {
  const changes: string[] = [];
  let editor: Editor | null = null;
  render(
    <Controlled
      aria-label="SKILL.md"
      value={"---\nname: test\n---\n\nBody\n"}
      onChange={(value) => changes.push(value)}
      onEditor={(value) => {
        editor = value;
      }}
    />,
  );
  const body = screen.getByRole("textbox", { name: "SKILL.md" });
  fireEvent.change(screen.getByRole("textbox", { name: "Frontmatter" }), {
    target: { value: "name: [\n" },
  });
  expect(screen.getByRole("textbox", { name: "Frontmatter" })).toHaveProperty("value", "name: [\n");
  expect(screen.getByRole("textbox", { name: "SKILL.md" })).toBe(body);
  expect(changes.at(-1)).toBe("---\nname: [\n---\n\nBody\n");
  act(() => {
    editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, " edited");
  });
  expect(changes.at(-1)).toBe("---\nname: [\n---\n\nBody edited\n");
  expect(screen.getByRole("textbox", { name: "SKILL.md" })).toBe(body);
});

for (const blocked of [true, false]) {
  it(`handles rich submit before HardBreak when blocked=${blocked}`, () => {
    const changes: string[] = [];
    let submitted = 0;
    render(
      <Controlled
        aria-label="Review"
        aria-keyshortcuts="Control+Enter Meta+Enter"
        value="Draft"
        onChange={(value) => changes.push(value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            if (!blocked) submitted++;
          }
        }}
      />,
    );
    const rich = screen.getByRole("textbox", { name: "Review" });
    expect(rich.getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter");
    fireEvent.keyDown(rich, { ctrlKey: true, key: "Enter" });
    expect(submitted).toBe(blocked ? 0 : 1);
    expect(changes).toEqual([]);
    fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
    const source = screen.getByRole("textbox", { name: "Review" });
    expect(source).toHaveProperty("value", "Draft");
    expect(source.getAttribute("aria-keyshortcuts")).toBe("Control+Enter Meta+Enter");
  });
}

it("keeps frontmatter delimiters, BOM, CRLF and body bytes when editing YAML", () => {
  const changes: string[] = [];
  render(
    <Controlled
      aria-label="SKILL.md"
      value={"\uFEFF---\r\nname: demo\r\n...\r\n__Body__\n"}
      onChange={(value) => changes.push(value)}
    />,
  );
  expect(screen.getByRole("textbox", { name: "SKILL.md" }).tagName).toBe("DIV");
  expect(changes).toEqual([]);
  fireEvent.change(screen.getByRole("textbox", { name: "Frontmatter" }), {
    target: { value: "name: changed\n" },
  });
  expect(changes).toEqual(["\uFEFF---\r\nname: changed\r\n...\r\n__Body__\n"]);
});
