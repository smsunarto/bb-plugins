// @vitest-environment jsdom
import type { ReactElement } from "react";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/core";
import { MarkdownSerializerState } from "@tiptap/pm/markdown";
import { POINTER_COARSE_QUERY } from "@bb-plugins/ui/hooks/use-pointer-coarse";
import { createEditorExtensions } from "./extensions.js";
import { TasksEditor } from "./tasks-editor.js";

afterEach(cleanup);

function ElementHost({ element }: { element: ReactElement }) {
  return element;
}

function renderEditor(ui: ReactElement) {
  const slot = renderSlot({ component: ElementHost }, { element: ui });
  return {
    ...slot,
    rerender: (next: ReactElement) => slot.lifecycle.rerender(<ElementHost element={next} />),
    unmount: () => slot.lifecycle.unmount(),
  };
}

function mockPointerCoarse(matches: boolean): () => void {
  const original = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === POINTER_COARSE_QUERY ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
  return () => {
    window.matchMedia = original;
  };
}

function getEditorSurface(container: HTMLElement): HTMLElement {
  const surface = container.querySelector(".tiptap");
  if (!(surface instanceof HTMLElement)) {
    throw new Error("Expected TipTap surface");
  }
  return surface;
}

function roundTrip(markdown: string): string {
  const editor = new Editor({
    extensions: createEditorExtensions(),
    content: markdown,
  });
  try {
    return editor.storage.markdown.getMarkdown() as string;
  } finally {
    editor.destroy();
  }
}

describe("markdown round-trip", () => {
  const cases: Array<[string, string]> = [
    ["paragraphs", "First paragraph.\n\nSecond paragraph."],
    ["headings", "# Title\n\n## Section\n\n### Subsection"],
    ["marks", "Some **bold**, *italic*, ~~struck~~, and `inline code` text."],
    ["bullet list", "- one\n- two\n- three"],
    ["ordered list", "1. first\n2. second"],
    ["nested bullets", "- parent\n  - child"],
    ["task list", "- [ ] open task\n- [x] done task"],
    ["code block", "```ts\nconst answer = 42;\n```"],
    ["blockquote", "> quoted wisdom"],
    ["link", "Read the [bb guide](https://example.com/guide)."],
    ["folder link", "Follow [setup](docs/setup.md) first."],
    ["link without a scheme", "See [the repo](github.com/get-bb/bb)."],
    ["image", "![diagram](https://example.com/diagram.png)"],
    [
      "sized attachment image",
      "![hero.png](/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=01M8SWC5ZFMNVT1V5AH1CHXSJK&w=702&h=361)",
    ],
    ["mention", "Blocked on [TSK-42](bbtask://TSK-42) for review."],
    ["thread mention", "Discussed in [Fix login flow](bbthread://thr_a82u8wp8qq) yesterday."],
    [
      "mixed document",
      "## Plan\n\nShip the **editor** with `tiptap`.\n\n- [x] parse\n- [ ] serialize\n\n> Notes on [TSK-7](bbtask://TSK-7)\n\n```\nplain code\n```",
    ],
  ];
  it.each(cases)("preserves %s", (_name, markdown) => {
    expect(roundTrip(markdown)).toBe(markdown);
  });

  it("preserves table rows and cells", () => {
    const markdown = "| Item | Owner |\n| --- | --- |\n| Parser | Ada |\n| Styles | Lin |";

    expect(roundTrip(markdown).trimEnd()).toBe(markdown);
  });

  it.each([
    ["plain text", "left \\| right"],
    ["inline code", "`left\\|right`"],
  ])("preserves a pipe inside table-cell %s", (_name, cell) => {
    const markdown = `| Value |\n| --- |\n| ${cell} |`;

    expect(roundTrip(markdown).trimEnd()).toBe(markdown);
  });

  it("preserves a pipe inside a table-cell link destination", () => {
    const markdown = "| Value |\n| --- |\n| [destination](https://example.com/a\\|b) |";

    expect(roundTrip(markdown).trimEnd()).toBe(
      "| Value |\n| --- |\n| [destination](https://example.com/a%7Cb) |",
    );
  });

  it("preserves atom-only cells when another block is edited", async () => {
    const value = [
      "| Image | Task | Thread |",
      "| --- | --- | --- |",
      "| ![diagram](https://example.com/diagram.png) | [TSK-42](bbtask://TSK-42) | [Fix login](bbthread://thr_test) |",
      "",
      "Edit here",
    ].join("\n");
    const onChange = vi.fn();
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor value={value} onChange={onChange} onEditorReady={(ready) => (editor = ready)} />,
    );

    editor!.chain().focus("end").insertContent(" elsewhere").run();

    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(`${value} elsewhere`));
  });

  it("renders table headers and cells", () => {
    const screen = renderEditor(
      <TasksEditor
        value={"| Item | Owner |\n| --- | --- |\n| Parser | Ada |"}
        onChange={() => undefined}
        readOnly
      />,
    );

    expect(screen.getByRole("table").closest(".tableWrapper")).toBeTruthy();
    expect(screen.getAllByRole("columnheader")).toHaveLength(2);
    expect(screen.getAllByRole("cell")).toHaveLength(2);
  });
});

describe("markdown save and reopen", () => {
  function withEditor<T>(markdown: string, run: (editor: Editor) => T): T {
    const editor = new Editor({ extensions: createEditorExtensions(), content: markdown });
    try {
      return run(editor);
    } finally {
      editor.destroy();
    }
  }

  function textEnd(editor: Editor, text: string): number {
    let position = -1;
    editor.state.doc.descendants((node, pos) => {
      if (position < 0 && node.isText && node.text === text) position = pos + text.length;
    });
    return position;
  }

  /** Appends `content` after `after`: a string is parsed as Markdown, a text node is literal. */
  function appendAndSave(
    markdown: string,
    after: string,
    content: string | { type: "text"; text: string },
  ): string {
    return withEditor(markdown, (editor) => {
      editor.chain().setTextSelection(textEnd(editor, after)).insertContent(content).run();
      return editor.storage.markdown.getMarkdown() as string;
    });
  }

  it("keeps a lone tilde as written", () => {
    const markdown = "- all ~1,300 records\n\nAbout ~2 runs";

    expect(roundTrip(markdown)).toBe(markdown);
  });

  /** Opens `markdown`, types `prefix` at its start, and returns the saved Markdown. */
  function prependAndSave(markdown: string, prefix: string): string {
    return withEditor(markdown, (editor) => {
      editor.chain().setTextSelection(1).insertContent({ type: "text", text: prefix }).run();
      return editor.storage.markdown.getMarkdown() as string;
    });
  }

  /** Each link's text and href, in document order, after opening `markdown`. */
  function linksIn(markdown: string): { text: string; href: unknown }[] {
    return withEditor(markdown, (editor) => {
      const links: { text: string; href: unknown }[] = [];
      editor.state.doc.descendants((node) => {
        const link = node.marks.find((mark) => mark.type.name === "link");
        if (link) links.push({ text: node.text ?? "", href: link.attrs.href });
      });
      return links;
    });
  }

  /** The node right after each link run, after opening `markdown`: its text, or its type and attrs. */
  function afterEachLink(markdown: string): unknown[] {
    return withEditor(markdown, (editor) => {
      const after: unknown[] = [];
      editor.state.doc.descendants((node) => {
        node.forEach((child, _offset, index) => {
          const isLink = child.marks.some((mark) => mark.type.name === "link");
          const next = node.maybeChild(index + 1);
          if (!isLink || next?.marks.some((mark) => mark.type.name === "link")) return;
          after.push(
            next === null ? null : next.isText ? next.text : { [next.type.name]: next.attrs },
          );
        });
        return false;
      });
      return after;
    });
  }

  // Bare-URL saving from #8711 is held: these link boundaries broke on round-trip with it.
  it.each([
    ["a bracketed URL", "See [https://example.com/docs]", ["]"]],
    [
      "a bracketed URL after the same URL as plain text",
      "See [https\\://example.com/docs] and [https://example.com/docs]",
      ["] and [", "]"],
    ],
    [
      "a URL with text running on after the same URL as plain text",
      "Compare https\\://example.com/docs to <https://example.com/docs>/more",
      [" to ", "/more"],
    ],
    [
      "a URL next to a task mention",
      "See <https://example.com/docs>[RMT-1](bbtask://RMT-1)",
      [{ taskMention: expect.objectContaining({ key: "RMT-1" }) }],
    ],
    [
      "a URL before a colon",
      "Read <https://example.com/docs>: release notes.",
      [": release notes."],
    ],
    ["a URL before mixed punctuation", "Really <https://example.com/docs>?! yes", ["?! yes"]],
  ])("keeps the href of %s after an edit and save", (_name, source, after) => {
    const before = linksIn(source);
    const markdown = prependAndSave(source, "Edited: ");

    expect(before.length).toBeGreaterThan(0);
    expect(linksIn(markdown)).toEqual(expect.arrayContaining(before));
    expect(markdown).toContain("<https://example.com/docs>");
    expect(afterEachLink(markdown)).toEqual(after);
  });

  it.each([
    "https://example.com/docs",
    "https://example.com/search?q=one&amp;lang=en",
    "https://example.com/search?q=&copy;x",
    "https://example.com/~user/a_b?x=1",
  ])("keeps the href of %s typed without a final space", (url) => {
    const markdown = appendAndSave("Visit", "Visit", { type: "text", text: ` ${url}` });

    expect(markdown).toBe(`Visit ${url}`);
    expect(linksIn(markdown)).toEqual([{ text: url, href: url }]);
  });

  it("keeps a literal entity in the URL-like label of a link to another target", () => {
    const source = "[https://example.com/search?q=&amp;copy;test](https://example.org/target)";
    const markdown = appendAndSave(`${source}\n\nOther`, "Other", {
      type: "text",
      text: " edited",
    });

    expect(markdown).toBe(`${source}\n\nOther edited`);
    expect(linksIn(markdown)).toEqual([
      { text: "https://example.com/search?q=&copy;test", href: "https://example.org/target" },
    ]);
  });

  it("still escapes entity text in prose beside an unlinked URL", () => {
    const markdown = appendAndSave("Visit", "Visit", {
      type: "text",
      text: " https://example.com/a?b=1&amp;c=2 &copy; sign",
    });

    expect(markdown).toBe("Visit https://example.com/a?b=1&amp;c=2 &amp;copy; sign");
  });

  it.each(["&#128;", "&#0;", "&#x110000;"])(
    "saves the invalid numeric reference %s as literal text",
    (reference) => {
      const markdown = appendAndSave("Note", "Note", { type: "text", text: ` ${reference} sign` });

      expect(withEditor(markdown, (editor) => editor.getText())).toBe(`Note ${reference} sign`);
    },
  );

  it("restores the serializer's own escape after each text node", () => {
    // A wrapper left on the state makes the next text node wrap the wrapper: serializing
    // grows quadratic (15,000 paragraphs took ~310 ms instead of ~50 ms).
    const states = new Set<MarkdownSerializerState>();
    const original = MarkdownSerializerState.prototype.esc;
    const esc = vi.spyOn(MarkdownSerializerState.prototype, "esc");
    esc.mockImplementation(function (this: MarkdownSerializerState, ...args) {
      states.add(this);
      return original.apply(this, args);
    });
    try {
      withEditor("one **two** three **four** five", (editor) =>
        editor.storage.markdown.getMarkdown(),
      );
    } finally {
      esc.mockRestore();
    }

    expect(states.size).toBeGreaterThan(0);
    for (const state of states) expect(Object.hasOwn(state, "esc")).toBe(false);
  });

  it("still escapes tildes that would read as strikethrough", () => {
    expect(appendAndSave("Note", "Note", { type: "text", text: " ~~not struck~~" })).toBe(
      "Note \\~\\~not struck\\~\\~",
    );
  });

  it("escapes literal entity text so it reopens unchanged", () => {
    const markdown = appendAndSave("Note", "Note", { type: "text", text: " &copy; sign" });

    expect(markdown).toBe("Note &amp;copy; sign");
    expect(withEditor(markdown, (editor) => editor.getText())).toBe("Note &copy; sign");
  });

  it("saves an edited description block without escapes and stays in rich mode", async () => {
    const value = "Intro\n\nEdit here";
    const onChange = vi.fn();
    let editor: Editor | null = null;
    const screen = renderEditor(
      <TasksEditor value={value} onChange={onChange} onEditorReady={(ready) => (editor = ready)} />,
    );

    editor!
      .chain()
      .focus("end")
      .insertContent({ type: "text", text: " ~1,300 &copy; &#128;" })
      .run();
    const saved = "Intro\n\nEdit here ~1,300 &amp;copy; &amp;#128;";
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(saved));
    screen.unmount();

    const reopened = renderEditor(<TasksEditor value={saved} onChange={() => undefined} />);
    const surface = reopened.container.querySelector(".bb-tasks-editor-surface");
    expect(surface?.hasAttribute("hidden")).toBe(false);
    expect(surface?.textContent).toContain("~1,300 &copy; &#128;");
  });
});

describe("links", () => {
  it.each([
    "[run](javascript:alert(1))",
    '<a href="java\nscript:alert(1)">run</a>',
    '<a href=" javascript:alert(1)">run</a>',
    "[run](ms-msdt:/id%20PCWDiagnostic)",
    "[edit](vscode-insiders://file/etc/passwd)",
    "[custom](custom-scheme:payload)",
    "[data](data:text/html,<script>alert(1)</script>)",
    "[phish](//evil.com/phish)",
    '<a href="/\\evil.com/phish">phish</a>',
    '<a href="\\\\evil.com/phish">phish</a>',
  ])("never renders an unsafe link: %s", (markdown) => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: markdown,
    });
    try {
      expect(editor.getHTML()).not.toContain("href");
    } finally {
      editor.destroy();
    }
  });

  it("locks target and rel on raw HTML anchor tags", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: '<a href="https://example.com/guide" target="_self" rel="opener">Guide</a>',
    });
    try {
      const anchor = editor.view.dom.querySelector("a");
      expect(anchor?.getAttribute("target")).toBe("_blank");
      expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    } finally {
      editor.destroy();
    }
  });

  it.each([false, true])(
    "opens web links through the bb URL handler (read-only: %s)",
    async (readOnly) => {
      const slot = renderSlot(
        { component: TasksEditor },
        {
          value: "Read [the guide](https://example.com/guide).",
          onChange: () => undefined,
          readOnly,
        },
        { openUrl: () => true },
      );
      fireEvent.click(await slot.findByRole("link", { name: "the guide" }));
      expect(slot.navigateCalls).toEqual([{ method: "openUrl", url: "https://example.com/guide" }]);
    },
  );

  it("prevents default navigation when openUrl declines or a relative link has no handler", async () => {
    const slot = renderSlot(
      { component: TasksEditor },
      {
        value: "See [Guide](https://example.com/guide) and [Setup](docs/setup.md).",
        onChange: () => undefined,
        readOnly: true,
      },
      { openUrl: () => false },
    );
    const guideLink = await slot.findByRole("link", { name: "Guide" });
    const guideClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    guideLink.dispatchEvent(guideClick);
    expect(guideClick.defaultPrevented).toBe(true);
    expect(slot.navigateCalls).toEqual([{ method: "openUrl", url: "https://example.com/guide" }]);

    const setupLink = await slot.findByRole("link", { name: "Setup" });
    const setupClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
    setupLink.dispatchEvent(setupClick);
    expect(setupClick.defaultPrevented).toBe(true);
    expect(slot.navigateCalls).toHaveLength(1);
  });

  it.each([{ shiftKey: true }, { button: 2 }])(
    "leaves selection gestures on a link alone (%o)",
    async (init) => {
      const slot = renderSlot(
        { component: TasksEditor },
        {
          value: "Read [the guide](https://example.com/guide).",
          onChange: () => undefined,
        },
        { openUrl: () => true },
      );
      fireEvent.click(await slot.findByRole("link", { name: "the guide" }), init);
      expect(slot.navigateCalls).toEqual([]);
    },
  );
});

describe("mention extension", () => {
  it("parses a bbtask link into a pill node and serializes it back", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: "Ping [TSK-42](bbtask://TSK-42) today.",
    });
    const findMentions = () => {
      const found: Array<Record<string, unknown>> = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "taskMention") found.push(node.attrs as Record<string, unknown>);
      });
      return found;
    };
    try {
      expect(findMentions()).toEqual([{ key: "TSK-42", label: "TSK-42" }]);
      const pill = editor.view.dom.querySelector('[data-task-mention="TSK-42"]');
      expect(pill?.classList.contains("bb-tasks-mention")).toBe(true);
      expect(pill?.textContent).toBe("TSK-42");
      editor.commands.setContent("[docs](https://example.com)");
      expect(findMentions()).toEqual([]);
      expect(editor.storage.markdown.getMarkdown()).toBe("[docs](https://example.com)");
    } finally {
      editor.destroy();
    }
  });

  it("suggests and inserts mentions from the mentionItems prop", async () => {
    let instance: Editor | null = null;
    const onChange = vi.fn();
    const screen = renderEditor(
      <TasksEditor
        value=""
        onChange={onChange}
        mentionItems={(query) =>
          Promise.resolve(
            [
              {
                type: "task" as const,
                id: "1",
                key: "TSK-42",
                title: "Round-trip review",
              },
              {
                type: "task" as const,
                id: "2",
                key: "TSK-7",
                title: "Detail panel",
              },
            ].filter((item) => item.key.toLowerCase().includes(query.toLowerCase())),
          )
        }
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    expect(instance).not.toBeNull();
    instance!.chain().focus().insertContent("@").run();
    const option = await screen.findByText("Round-trip review");
    fireEvent.click(option.closest("button")!);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("[TSK-42](bbtask://TSK-42) "));
    expect(screen.container.querySelector('[data-task-mention="TSK-42"]')).toBeTruthy();
  });

  it("stays inert without a mentionItems prop", async () => {
    let instance: Editor | null = null;
    const screen = renderEditor(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    instance!.chain().focus().insertContent("@").run();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("offers a Threads section and inserts a thread pill", async () => {
    let instance: Editor | null = null;
    const onChange = vi.fn();
    const screen = renderEditor(
      <TasksEditor
        value=""
        onChange={onChange}
        mentionItems={() =>
          Promise.resolve([
            {
              type: "task" as const,
              id: "1",
              key: "TSK-42",
              title: "Round-trip review",
            },
            {
              type: "thread" as const,
              id: "thr_a82u8wp8qq",
              title: "Fix login flow",
            },
          ])
        }
        onEditorReady={(editor) => {
          instance = editor;
        }}
      />,
    );
    instance!.chain().focus().insertContent("@").run();
    await screen.findByText("Threads");
    expect(screen.getByText("Tasks")).toBeTruthy();
    fireEvent.click(screen.getByText("Fix login flow").closest("button")!);
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("[Fix login flow](bbthread://thr_a82u8wp8qq) "),
    );
    expect(screen.container.querySelector('[data-thread-mention="thr_a82u8wp8qq"]')).toBeTruthy();
  });
});

describe("thread mention extension", () => {
  it("parses a bbthread link into a pill and serializes it back", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: "See [Fix login flow](bbthread://thr_a82u8wp8qq).",
    });
    try {
      const pill = editor.view.dom.querySelector('[data-thread-mention="thr_a82u8wp8qq"]');
      expect(pill?.classList.contains("bb-tasks-thread-mention")).toBe(true);
      expect(pill?.textContent).toBe("Fix login flow");
      expect(pill?.querySelector("svg.bb-tasks-mention-icon")).toBeTruthy();
      expect(editor.storage.markdown.getMarkdown()).toBe(
        "See [Fix login flow](bbthread://thr_a82u8wp8qq).",
      );
    } finally {
      editor.destroy();
    }
  });

  it("opens the thread when a pill is clicked, including read-only", () => {
    const onOpenThread = vi.fn();
    const screen = renderEditor(
      <TasksEditor
        value="See [Fix login flow](bbthread://thr_a82u8wp8qq)."
        onChange={() => undefined}
        readOnly
        variant="comment"
        onOpenThread={onOpenThread}
      />,
    );
    const pill = screen.container.querySelector('[data-thread-mention="thr_a82u8wp8qq"]');
    fireEvent.click(pill!);
    expect(onOpenThread).toHaveBeenCalledWith("thr_a82u8wp8qq");
  });
});

describe("heading toggle", () => {
  function editorWith(markdown: string): Editor {
    return new Editor({
      extensions: createEditorExtensions(),
      content: markdown,
    });
  }

  function selectBlocks(editor: Editor, fromBlock: number, toBlock = fromBlock) {
    const positions: number[] = [];
    editor.state.doc.forEach((_node, offset) => {
      positions.push(offset + 2);
    });
    editor.commands.setTextSelection({
      from: positions[fromBlock - 1]!,
      to: positions[toBlock - 1]!,
    });
  }

  it("converts only the block under a within-block selection", () => {
    const editor = editorWith("First\n\nSecond\n\nThird");
    try {
      selectBlocks(editor, 2);
      editor.chain().toggleHeading({ level: 2 }).run();
      expect(editor.storage.markdown.getMarkdown()).toBe("First\n\n## Second\n\nThird");
    } finally {
      editor.destroy();
    }
  });

  it("converts only intersecting blocks for a multi-block selection", () => {
    const editor = editorWith("First\n\nSecond\n\nThird");
    try {
      selectBlocks(editor, 2, 3);
      editor.chain().toggleHeading({ level: 2 }).run();
      expect(editor.storage.markdown.getMarkdown()).toBe("First\n\n## Second\n\n## Third");
    } finally {
      editor.destroy();
    }
  });

  it("toggles a heading back to a paragraph", () => {
    const editor = editorWith("First\n\n## Second\n\nThird");
    try {
      selectBlocks(editor, 2);
      editor.chain().toggleHeading({ level: 2 }).run();
      expect(editor.storage.markdown.getMarkdown()).toBe("First\n\nSecond\n\nThird");
    } finally {
      editor.destroy();
    }
  });

  it("converts only the caret's block with no selection", () => {
    const editor = editorWith("First\n\nSecond\n\nThird");
    try {
      selectBlocks(editor, 3);
      editor.commands.setTextSelection(editor.state.selection.from);
      editor.chain().toggleHeading({ level: 2 }).run();
      expect(editor.storage.markdown.getMarkdown()).toBe("First\n\nSecond\n\n## Third");
    } finally {
      editor.destroy();
    }
  });
});

describe("TasksEditor component", () => {
  it("renders checklists and reports checkbox toggles as markdown", async () => {
    const onChange = vi.fn();
    const screen = renderEditor(<TasksEditor value={"- [ ] write tests"} onChange={onChange} />);
    const checkbox = screen.container.querySelector<HTMLInputElement>(
      'ul[data-type="taskList"] input[type="checkbox"]',
    );
    expect(checkbox).toBeTruthy();
    fireEvent.click(checkbox!);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith("- [x] write tests"));
  });

  it("renders read-only without a toolbar or editable surface", () => {
    const screen = renderEditor(
      <TasksEditor value={"**Done** deal"} onChange={() => undefined} readOnly variant="comment" />,
    );
    expect(screen.queryByRole("toolbar")).toBeNull();
    const surface = screen.container.querySelector(".tiptap");
    expect(surface?.getAttribute("contenteditable")).toBe("false");
    expect(surface?.querySelector("strong")?.textContent).toBe("Done");
    expect(screen.container.querySelector('[data-variant="comment"]')).toBeTruthy();
  });

  it("renders pasted Markdown as rich content", async () => {
    const markdown = "| Task |\n| --- |\n| [TSK-42](bbtask://TSK-42) |";
    const onChange = vi.fn();
    const screen = renderEditor(<TasksEditor value="" onChange={onChange} />);

    fireEvent.paste(getEditorSurface(screen.container), {
      clipboardData: {
        files: [],
        getData: (type: string) => (type === "text/plain" ? markdown : ""),
      },
    });

    await waitFor(() => expect(screen.getByRole("table")).toBeTruthy());
    expect(screen.container.querySelector('[data-task-mention="TSK-42"]')).toBeTruthy();
    expect(onChange.mock.lastCall?.[0]?.trimEnd()).toBe(markdown);
  });

  it("routes pasted and dropped files to onAttachFiles instead of inline upload", () => {
    const onAttachFiles = vi.fn();
    const onUploadImage = vi.fn();
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onAttachFiles={onAttachFiles}
        onUploadImage={onUploadImage}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    const { handlePaste, handleDrop } = editor!.options.editorProps;
    const file = new File(["png"], "shot.png", { type: "image/png" });

    const pasteEvent = {
      clipboardData: { files: [file] },
    } as unknown as ClipboardEvent;
    expect(handlePaste!.call(editor!.view, editor!.view, pasteEvent, null as never)).toBe(true);
    expect(onAttachFiles).toHaveBeenCalledWith([file]);
    expect(onUploadImage).not.toHaveBeenCalled();

    const textPaste = {
      clipboardData: { files: [] },
    } as unknown as ClipboardEvent;
    expect(handlePaste!.call(editor!.view, editor!.view, textPaste, null as never)).toBe(false);

    const preventDefault = vi.fn();
    const dropEvent = {
      dataTransfer: { files: [file] },
      preventDefault,
    } as unknown as DragEvent;
    expect(handleDrop!.call(editor!.view, editor!.view, dropEvent, null as never, false)).toBe(
      true,
    );
    expect(preventDefault).toHaveBeenCalled();
    expect(onAttachFiles).toHaveBeenCalledTimes(2);
  });

  it("replaces the document when the value prop changes externally", async () => {
    const onChange = vi.fn();
    const screen = renderEditor(<TasksEditor value={"original"} onChange={onChange} />);
    screen.rerender(<TasksEditor value={"replaced"} onChange={onChange} />);
    await screen.findByText("replaced");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("stays editable when the description is only a single image", async () => {
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor
        value={"![shot](https://example.com/a.png)"}
        onChange={() => undefined}
        onEditorReady={(ready) => (editor = ready)}
      />,
    );
    editor!.chain().focus("end").insertContent("caption").run();
    await waitFor(() => {
      const markdown = editor!.storage.markdown.getMarkdown() as string;
      expect(markdown).toContain("![shot](https://example.com/a.png)");
      expect(markdown).toContain("caption");
    });
  });
});

describe("editor images", () => {
  // An image that loaded at 702×361 pushed the description down by its height (BBP-246).
  it("reserves a sized image's box before it loads", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content:
        "![hero](/api/v1/plugins/scott-tasks/http/attachments/download?attachmentId=01M8SWC5ZFMNVT1V5AH1CHXSJK&w=702&h=361)",
    });
    const image = editor.view.dom.querySelector("img")!;
    expect(image.getAttribute("width")).toBe("702");
    expect(image.getAttribute("height")).toBe("361");
    expect(image.style.aspectRatio).toBe("auto 702 / 361");
    // No wider than the column, the file, or the width that keeps it 24rem tall.
    expect(image.style.width).toMatch(/^min\(100%, 702px, 46\.67\d*rem\)$/);
    editor.destroy();
  });

  it("leaves an image without a size to its own dimensions", () => {
    const editor = new Editor({
      extensions: createEditorExtensions(),
      content: "![diagram](https://example.com/diagram.png)",
    });
    const image = editor.view.dom.querySelector("img")!;
    expect(image.hasAttribute("width")).toBe(false);
    expect(image.getAttribute("style")).toBeNull();
    editor.destroy();
  });
});

describe("TasksEditor submit-on-Enter", () => {
  function callHandleKeyDown(editor: Editor, event: KeyboardEvent): boolean {
    const { handleKeyDown } = editor.options.editorProps;
    return Boolean(handleKeyDown?.call(editor.view, editor.view, event));
  }

  it("submits on bare Enter when onSubmit is provided", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    const screen = renderEditor(
      <TasksEditor
        value="Draft"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    const surface = getEditorSurface(screen.container);
    expect(surface.getAttribute("enterkeyhint")).toBe("send");

    expect(
      callHandleKeyDown(editor!, new KeyboardEvent("keydown", { key: "Enter", cancelable: true })),
    ).toBe(true);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("inserts a newline on Shift+Enter instead of submitting", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor
        value="Line"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    expect(
      callHandleKeyDown(
        editor!,
        new KeyboardEvent("keydown", {
          key: "Enter",
          shiftKey: true,
          cancelable: true,
        }),
      ),
    ).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("does not submit during IME composition", () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor
        value="候補"
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    const composing = new KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
      isComposing: true,
    });
    expect(callHandleKeyDown(editor!, composing)).toBe(false);

    const keyCode229 = new KeyboardEvent("keydown", {
      key: "Enter",
      cancelable: true,
    });
    Object.defineProperty(keyCode229, "keyCode", {
      get: () => 229,
    });
    expect(callHandleKeyDown(editor!, keyCode229)).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits on Cmd/Ctrl+Enter even when pointer is coarse", () => {
    const restore = mockPointerCoarse(true);
    try {
      const onSubmit = vi.fn();
      let editor: Editor | null = null;
      const screen = renderEditor(
        <TasksEditor
          value="Touch draft"
          onChange={() => undefined}
          onSubmit={onSubmit}
          variant="comment"
          onEditorReady={(ready) => {
            editor = ready;
          }}
        />,
      );
      editor!.commands.focus("end");
      const surface = getEditorSurface(screen.container);
      expect(surface.getAttribute("enterkeyhint")).toBe("enter");

      expect(
        callHandleKeyDown(
          editor!,
          new KeyboardEvent("keydown", { key: "Enter", cancelable: true }),
        ),
      ).toBe(false);
      expect(onSubmit).not.toHaveBeenCalled();

      expect(
        callHandleKeyDown(
          editor!,
          new KeyboardEvent("keydown", {
            key: "Enter",
            metaKey: true,
            cancelable: true,
          }),
        ),
      ).toBe(true);
      expect(onSubmit).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it("does not claim Enter when onSubmit is omitted", () => {
    let editor: Editor | null = null;
    renderEditor(
      <TasksEditor
        value="Description"
        onChange={() => undefined}
        variant="comment"
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.focus("end");
    expect(
      callHandleKeyDown(editor!, new KeyboardEvent("keydown", { key: "Enter", cancelable: true })),
    ).toBe(false);
  });

  it("lets the mention popover own Enter while open", async () => {
    const onSubmit = vi.fn();
    let editor: Editor | null = null;
    const screen = renderEditor(
      <TasksEditor
        value=""
        onChange={() => undefined}
        onSubmit={onSubmit}
        variant="comment"
        mentionItems={() =>
          Promise.resolve([
            {
              type: "task" as const,
              id: "1",
              key: "TSK-1",
              title: "Pick me",
            },
          ])
        }
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.chain().focus().insertContent("@").run();
    await screen.findByText("Pick me");
    fireEvent.keyDown(getEditorSurface(screen.container), { key: "Enter" });
    await waitFor(() =>
      expect(screen.container.querySelector('[data-task-mention="TSK-1"]')).toBeTruthy(),
    );
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("formatting toolbar", () => {
  // The bubble menu positions itself from the selection's rects, which jsdom lacks.
  const range = Range.prototype as Partial<Range>;
  const { getClientRects, getBoundingClientRect } = range;
  beforeEach(() => {
    range.getClientRects = () => [] as unknown as DOMRectList;
    range.getBoundingClientRect = () => new DOMRect();
  });
  afterEach(() => {
    cleanup();
    range.getClientRects = getClientRects;
    range.getBoundingClientRect = getBoundingClientRect;
  });

  it("presses the actions that apply at the selection as it moves", async () => {
    let editor: Editor | null = null;
    const screen = renderEditor(
      <TasksEditor
        value={"**bold** plain"}
        variant="doc"
        onChange={() => {}}
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    // The bubble menu mounts its toolbar once a selection settles.
    const bold = () => screen.findByRole("button", { name: "Bold", hidden: true });
    act(() => {
      editor!.commands.setTextSelection({ from: 2, to: 4 });
    });
    expect((await bold()).getAttribute("aria-pressed")).toBe("true");
    act(() => {
      editor!.commands.setTextSelection({ from: 7, to: 10 });
    });
    await waitFor(async () => expect((await bold()).getAttribute("aria-pressed")).toBe("false"));
  });
});

describe("shared Markdown document boundaries", () => {
  it("switches existing document source and rich modes with the bubble plugin installed", () => {
    let editor: Editor | null = null;
    const onChange = vi.fn();
    const screen = renderEditor(
      <TasksEditor
        value="A description"
        variant="doc"
        onChange={onChange}
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    expect(
      editor!.state.plugins.some(
        (plugin) =>
          plugin.spec.key?.constructor.name === "PluginKey" && plugin.spec.view !== undefined,
      ),
    ).toBe(true);
    fireEvent.click(screen.getByRole("radio", { name: "Markdown source" }));
    expect(screen.getByRole("textbox", { name: "Description Markdown source" })).toHaveProperty(
      "value",
      "A description",
    );
    fireEvent.click(screen.getByRole("radio", { name: "Rich text" }));
    expect(screen.queryByRole("textbox", { name: "Description Markdown source" })).toBeNull();
    expect(screen.container.querySelector(".tiptap")?.textContent).toBe("A description");
    expect(onChange).not.toHaveBeenCalled();
    screen.unmount();
  });

  it("renders frontmatter-like text in read-only activity comments", () => {
    const screen = renderEditor(
      <TasksEditor
        value={"---\ntitle: comment metadata\n---\n\nBody"}
        variant="comment"
        readOnly
        onChange={() => {}}
      />,
    );
    expect(screen.container.querySelector(".tiptap")?.textContent).toContain(
      "title: comment metadata",
    );
    expect(screen.container.querySelector(".tiptap")?.textContent).toContain("Body");
  });

  it("retains frontmatter-like comment content when editing its body", () => {
    let editor: Editor | null = null;
    const onChange = vi.fn();
    renderEditor(
      <TasksEditor
        value={"---\ntitle: comment metadata\n---\n\nBody"}
        variant="comment"
        onChange={onChange}
        onEditorReady={(ready) => {
          editor = ready;
        }}
      />,
    );
    editor!.commands.insertContentAt(editor!.state.doc.content.size - 1, " edited");
    expect(onChange.mock.lastCall?.[0]).toContain("title: comment metadata");
    expect(onChange.mock.lastCall?.[0]).toContain("Body edited");
  });
});

it("preserves CRLF while editing a description in source mode", () => {
  const onChange = vi.fn();
  const screen = renderEditor(
    <TasksEditor value={"First\r\nSecond\r\n"} variant="doc" onChange={onChange} />,
  );
  fireEvent.change(screen.getByRole("textbox", { name: "Description Markdown source" }), {
    target: { value: "First\nEdited\n" },
  });
  expect(onChange).toHaveBeenCalledWith("First\r\nEdited\r\n");
});

it("keeps a controlled Tasks description in rich mode when typing generic code", () => {
  let editor: Editor | null = null;
  const props = (value: string) => (
    <TasksEditor
      variant="doc"
      value={value}
      onChange={(next) => screen.rerender(props(next))}
      onEditorReady={(ready) => {
        editor = ready;
      }}
    />
  );
  const screen = renderEditor(props("```ts\nArray<T>\n```"));
  const rich = screen.container.querySelector(".tiptap");
  act(() => {
    editor!.view.dispatch(
      editor!.state.tr.insertText(" Array<U>", editor!.state.doc.content.size - 1),
    );
  });
  expect(screen.queryByRole("textbox", { name: "Description Markdown source" })).toBeNull();
  expect(screen.container.querySelector(".tiptap")).toBe(rich);
  expect(editor!.getText()).toContain("Array<U>");
});
