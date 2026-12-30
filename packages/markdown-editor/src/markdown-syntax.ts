// How the editor writes an edited block back: plain URLs, lone tildes, simple tables and tight task
// lists stay as they were. A line break becomes `<br>`, which survives where a trailing `\` does not.
// A table's column alignment is lost: tiptap has nowhere to keep it.
// From get-bb/bb plugins/docs/editor-extensions.ts at 1ce7ca4806 (#6759, #8711), the last version
// for tiptap 2; the link check is from its editor-links.ts (#7867).

import { getHTMLFromFragment, type Editor } from "@tiptap/core";
import { Link } from "@tiptap/extension-link";
import { Table } from "@tiptap/extension-table";
import { TaskList } from "@tiptap/extension-task-list";
import { defaultMarkdownSerializer } from "@tiptap/pm/markdown";
import { Fragment, type Mark, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { StarterKit } from "@tiptap/starter-kit";
import type { MarkdownMarkSpec, MarkdownNodeSpec } from "tiptap-markdown";
import { isRelativeLink } from "./link-clicks";

interface MarkdownParserInstance {
  linkify: {
    match(text: string): { index: number; lastIndex: number; url: string }[] | null;
  };
  parseInline(
    src: string,
    env: Record<string, unknown>,
  ): {
    children:
      | {
          type: string;
          content: string;
          attrs: [string, string][] | null;
        }[]
      | null;
  }[];
  utils: {
    unescapeAll(text: string): string;
  };
}

function markdownIt(editor: Editor): MarkdownParserInstance | null {
  const storage = editor.storage as {
    markdown?: { parser?: { md?: MarkdownParserInstance } };
  };
  return storage.markdown?.parser?.md ?? null;
}

function isBareLink(editor: Editor, mark: Mark, parent: ProseMirrorNode, index: number): boolean {
  const node = parent.maybeChild(index);
  if (
    !node?.text ||
    node.text !== mark.attrs.href ||
    mark.attrs.title ||
    node.marks.length !== 1 ||
    (parent.maybeChild(index - 1)?.marks.length ?? 0) > 0 ||
    (parent.maybeChild(index + 1)?.marks.length ?? 0) > 0
  ) {
    return false;
  }
  const md = markdownIt(editor);
  if (!md) return false;
  const before = parent.maybeChild(index - 1)?.textContent ?? "";
  const after = parent.maybeChild(index + 1)?.textContent ?? "";
  const matches = md.linkify.match(before + node.text + after);
  if (
    !matches?.some(
      (match) =>
        match.index === before.length &&
        match.lastIndex === before.length + mark.attrs.href.length &&
        match.url === mark.attrs.href,
    )
  ) {
    return false;
  }
  const inline = md.parseInline(node.text, {})[0]?.children ?? [];
  // Three tokens: the link opens, its text, the link closes.
  return (
    inline.length === 3 &&
    inline[0]!.type === "link_open" &&
    !!inline[0]!.attrs?.some(([name, value]) => name === "href" && value === node.text) &&
    inline[1]!.content === node.text
  );
}

const textMarkdown: MarkdownNodeSpec = {
  serialize(state, node, parent, index) {
    const rawText = node.text ?? "";
    const link = node.marks.find((mark) => mark.type.name === "link");
    if (link && isBareLink(this.editor, link, parent, index)) {
      state.text(rawText, false);
      return;
    }
    const hasStrike = (candidate: ProseMirrorNode | null) =>
      candidate?.marks.some((mark) => mark.type.name === "strike") ?? false;
    const strikeBefore = hasStrike(node) || hasStrike(parent.maybeChild(index - 1));
    const strikeAfter = hasStrike(node) || hasStrike(parent.maybeChild(index + 1));
    const escape = state.esc.bind(state);
    state.esc = (text, startOfLine) =>
      escape(text, startOfLine).replace(/(?:\\~)+/g, (run, offset: number, escaped: string) =>
        run.length === 2 &&
        !(offset === 0 && strikeBefore) &&
        !(offset + run.length === escaped.length && strikeAfter)
          ? "~"
          : run,
      );
    try {
      const autolink =
        "inAutolink" in state && Boolean((state as { inAutolink?: unknown }).inAutolink);
      const md = markdownIt(this.editor);
      const text =
        autolink || !md
          ? rawText
          : rawText.replace(/&(?:#(?:x[0-9a-f]+|[0-9]+)|[a-z][a-z0-9]+);/gi, (entity) =>
              md.utils.unescapeAll(entity) === entity ? entity : "&amp;" + entity.slice(1),
            );
      state.text(text.replace(/</g, "&lt;").replace(/>/g, "&gt;"), !autolink);
    } finally {
      state.esc = escape;
    }
  },
};

const hardBreakMarkdown: MarkdownNodeSpec = {
  serialize(state) {
    state.text("<br>", false);
  },
};

export const MarkdownStarterKit = StarterKit.configure({}).extend({
  addExtensions() {
    return this.parent!().map((extension) => {
      const markdown =
        extension.name === "text"
          ? textMarkdown
          : extension.name === "hardBreak"
            ? hardBreakMarkdown
            : null;
      return markdown ? extension.extend({ addStorage: () => ({ markdown }) }) : extension;
    });
  },
});

/**
 * Tiptap 2's own check refuses a link into a folder (`docs/setup.md`), which then saves as plain
 * text. Accept any href without a scheme; `javascript:` and the like stay refused.
 */
export function isAllowedLink(href: string, defaultValidate: (href: string) => boolean): boolean {
  return defaultValidate(href) || isRelativeLink(href);
}

export const MarkdownLink = Link.extend({
  addStorage() {
    const link = defaultMarkdownSerializer.marks.link!;
    return {
      markdown: {
        serialize: {
          ...link,
          open(state, mark, parent, index) {
            return isBareLink(this.editor, mark, parent, index)
              ? ""
              : typeof link.open === "string"
                ? link.open
                : link.open(state, mark, parent, index);
          },
          close(state, mark, parent, index) {
            return isBareLink(this.editor, mark, parent, index - 1)
              ? ""
              : typeof link.close === "string"
                ? link.close
                : link.close(state, mark, parent, index);
          },
        },
      } satisfies MarkdownMarkSpec,
    };
  },
});

export const TightTaskList = TaskList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      tight: {
        default: true,
        parseHTML: (element) =>
          element.getAttribute("data-tight") === "true" || !element.querySelector("p"),
        renderHTML: (attributes) => ({
          "data-tight": attributes.tight ? "true" : null,
        }),
      },
    };
  },
});

interface TableMarkdownState {
  out: string;
  inTable: boolean;
  write(value: string): void;
  ensureNewLine(): void;
  closeBlock(node: ProseMirrorNode): void;
  render(node: ProseMirrorNode, parent: ProseMirrorNode, index: number): void;
  renderInline(node: ProseMirrorNode): void;
}

/** Whether every row is plain Markdown: header cells first, then body cells, one block each. */
function isMarkdownTable(node: ProseMirrorNode): boolean {
  return node.content.content.every((row, index) =>
    row.content.content.every(
      ({ type, attrs, childCount }) =>
        (type.name === "tableHeader") === (index === 0) &&
        !(attrs.colspan > 1 || attrs.rowspan > 1) &&
        childCount <= 1,
    ),
  );
}

function renderTableCell(state: TableMarkdownState, cell: ProseMirrorNode): void {
  const content = cell.firstChild;
  if (!content) return;
  const start = state.out.length;
  if (content.type.name === "image") state.render(content, cell, 0);
  else if (content.childCount > 0) state.renderInline(content);
  state.out = state.out.slice(0, start) + state.out.slice(start).replaceAll("|", "\\|");
}

export const MarkdownTable = Table.extend({
  addStorage() {
    return {
      markdown: {
        serialize(state: TableMarkdownState, node: ProseMirrorNode) {
          if (!isMarkdownTable(node)) {
            state.write(getHTMLFromFragment(Fragment.from(node), node.type.schema));
            state.closeBlock(node);
            return;
          }

          state.inTable = true;
          node.forEach((row, _offset, rowIndex) => {
            state.write("| ");
            row.forEach((cell, _cellOffset, cellIndex) => {
              if (cellIndex > 0) state.write(" | ");
              renderTableCell(state, cell);
            });
            state.write(" |");
            state.ensureNewLine();
            if (rowIndex === 0) {
              state.write(`| ${Array.from({ length: row.childCount }, () => "---").join(" | ")} |`);
              state.ensureNewLine();
            }
          });
          state.closeBlock(node);
          state.inTable = false;
        },
        parse: {},
      },
    };
  },
});
