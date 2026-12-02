// Ported from yoji (https://github.com/firecrawl/yoji) at 62f6881, src/shared/documentContent.ts.
// Copyright 2026 Firecrawl. Licensed under the Apache License 2.0; see LICENSE and NOTICE.
// Changed for bb; PORTING.md says how.
import { idOf, type Status } from "./types";

export const EMPTY_DOCUMENT = '{"type":"doc","content":[{"type":"paragraph"}]}';
export const MAX_DOCUMENT_LENGTH = 250_000;
export const MAX_DOCUMENT_TITLE = 200;
export interface DocumentSummary {
  _id: string;
  title: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  folderId?: string;
  rank?: number;
  /** The start of its text, for the list (documentPreview). */ preview?: string;
  /** The document it's a sub-page of. */ parentId?: string;
}
/** A search hit in a document's text: the document and the words around the first match. */
export interface DocumentMatch extends DocumentSummary {
  snippet: string;
}
export interface FolderSummary {
  _id: string;
  name: string;
  parentId?: string;
  createdAt: number;
  rank?: number;
}
export interface DocumentRecord extends DocumentSummary {
  content: string;
}

const nodes = new Set([
  "paragraph",
  "text",
  "heading",
  "bulletList",
  "orderedList",
  "listItem",
  "taskList",
  "taskItem",
  "blockquote",
  "codeBlock",
  "hardBreak",
  "horizontalRule",
  "image",
  "fileAttachment",
  "taskMention",
  "pageLink",
  "table",
  "tableRow",
  "tableHeader",
  "tableCell",
]);
const marks = new Set(["bold", "italic", "strike", "code", "underline", "link"]);
const blocks = new Set([
  "paragraph",
  "heading",
  "bulletList",
  "orderedList",
  "taskList",
  "blockquote",
  "codeBlock",
  "horizontalRule",
  "image",
  "fileAttachment",
  "pageLink",
  "table",
]);
const span = (value: unknown) =>
  value === undefined ||
  (Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 100);

/** A task as a document's task chips and its @ picker see it. */
export interface MentionTask {
  id: string;
  num: number;
  title: string;
  status: Status;
}
export type MentionItem = { kind: "task"; task: MentionTask } | { kind: "create"; title: string };

/** What "@query" offers: open tasks whose title or ID (WS-12) has every typed word, the exact ID first and then newest, followed by creating a todo titled after the query. */
export function mentionItems(
  tasks: readonly MentionTask[],
  query: string,
  limit = 8,
): MentionItem[] {
  const title = query.trim().replace(/\s+/g, " ");
  if (title.length > 80) return [];
  const words = title.toLowerCase().split(" ").filter(Boolean);
  const exact = (t: MentionTask) =>
    words.length === 1 && (idOf(t).toLowerCase() === words[0] || String(t.num) === words[0]);
  const found = tasks
    .filter(
      (t) =>
        t.status !== "done" &&
        t.status !== "canceled" &&
        words.every((word) => `${idOf(t)} ${t.title}`.toLowerCase().includes(word)),
    )
    .sort((a, b) => Number(exact(b)) - Number(exact(a)) || b.num - a.num)
    .slice(0, limit)
    .map((task): MentionItem => ({ kind: "task", task }));
  return title ? [...found, { kind: "create", title }] : found;
}

export function documentTitle(title: string): string {
  const value = title.trim() || "Untitled";
  if (value.length > MAX_DOCUMENT_TITLE) throw new Error("Keep the title under 200 characters");
  return value;
}

export function parseDocument(content: string): Record<string, unknown> {
  if (content.length > MAX_DOCUMENT_LENGTH)
    throw new Error("This document is too large (250,000 character limit)");
  let root: unknown;
  try {
    root = JSON.parse(content);
  } catch {
    throw new Error("Invalid document content");
  }
  const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  const visit = (node: unknown, depth: number): boolean => {
    if (!object(node) || depth > 40 || typeof node.type !== "string" || !nodes.has(node.type))
      return false;
    if (node.type === "text" && (typeof node.text !== "string" || !node.text)) return false;
    if (node.attrs !== undefined && !object(node.attrs)) return false;
    const attrs = object(node.attrs) ? node.attrs : {};
    if (node.type === "heading" && ![1, 2, 3].includes(attrs.level as number)) return false;
    if (
      node.type === "image" &&
      (typeof attrs.src !== "string" || !attrs.src.startsWith("https://"))
    )
      return false;
    if (
      node.type === "fileAttachment" &&
      (typeof attrs.src !== "string" ||
        !attrs.src.startsWith("https://") ||
        typeof attrs.name !== "string" ||
        attrs.name.length > 300 ||
        !(
          attrs.size === undefined ||
          attrs.size === null ||
          (Number.isFinite(attrs.size) && (attrs.size as number) >= 0)
        ))
    )
      return false;
    if (
      node.type === "taskMention" &&
      (typeof attrs.taskId !== "string" || !/^[\w-]{1,64}$/.test(attrs.taskId))
    )
      return false;
    if (
      node.type === "pageLink" &&
      (typeof attrs.docId !== "string" ||
        !/^[\w-]{1,64}$/.test(attrs.docId) ||
        !(
          attrs.title === undefined ||
          attrs.title === null ||
          (typeof attrs.title === "string" && attrs.title.length <= MAX_DOCUMENT_TITLE)
        ))
    )
      return false;
    if (
      node.type === "taskItem" &&
      attrs.checked !== undefined &&
      typeof attrs.checked !== "boolean"
    )
      return false;
    if (
      (node.type === "tableCell" || node.type === "tableHeader") &&
      (!span(attrs.colspan) ||
        !span(attrs.rowspan) ||
        !(
          attrs.colwidth === undefined ||
          attrs.colwidth === null ||
          (Array.isArray(attrs.colwidth) &&
            attrs.colwidth.every((w) => Number.isInteger(w) && w > 0 && w < 4000))
        ))
    )
      return false;
    if (
      node.type === "orderedList" &&
      attrs.start !== undefined &&
      (!Number.isInteger(attrs.start) || (attrs.start as number) < 1)
    )
      return false;
    if (
      node.marks !== undefined &&
      (!Array.isArray(node.marks) ||
        !node.marks.every(
          (mark: unknown) =>
            object(mark) &&
            typeof mark.type === "string" &&
            marks.has(mark.type) &&
            (mark.attrs === undefined || object(mark.attrs)),
        ))
    )
      return false;
    if (node.content !== undefined && !Array.isArray(node.content)) return false;
    const children = (node.content ?? []) as unknown[];
    if (!children.every((child) => visit(child, depth + 1))) return false;
    const type = (child: unknown) => (child as Record<string, unknown>).type as string;
    if (
      [
        "text",
        "hardBreak",
        "horizontalRule",
        "image",
        "fileAttachment",
        "taskMention",
        "pageLink",
      ].includes(node.type)
    )
      return children.length === 0;
    if (["paragraph", "heading"].includes(node.type))
      return children.every((child) => ["text", "hardBreak", "taskMention"].includes(type(child)));
    if (node.type === "codeBlock") return children.every((child) => type(child) === "text");
    if (["bulletList", "orderedList", "taskList"].includes(node.type))
      return (
        children.length > 0 &&
        children.every(
          (child) => type(child) === (node.type === "taskList" ? "taskItem" : "listItem"),
        )
      );
    if (
      ["listItem", "taskItem"].includes(node.type) &&
      (!children.length || type(children[0]) !== "paragraph")
    )
      return false;
    if (node.type === "table")
      return children.length > 0 && children.every((child) => type(child) === "tableRow");
    if (node.type === "tableRow")
      return (
        children.length > 0 &&
        children.every((child) => ["tableCell", "tableHeader"].includes(type(child)))
      );
    return children.length > 0 && children.every((child) => blocks.has(type(child)));
  };
  if (
    !object(root) ||
    root.type !== "doc" ||
    !Array.isArray(root.content) ||
    !root.content.length ||
    !root.content.every(
      (node) => visit(node, 0) && blocks.has((node as Record<string, unknown>).type as string),
    )
  )
    throw new Error("Invalid document content");
  return root;
}

/** A document's words in reading order, one space between blocks; stops once it has `limit` characters. Task chips, images and files add nothing. */
export function documentText(content: string, limit = Infinity): string {
  let root: unknown;
  try {
    root = JSON.parse(content);
  } catch {
    return "";
  }
  let out = "";
  const walk = (node: unknown): void => {
    if (out.length >= limit || !node || typeof node !== "object") return;
    const {
      type,
      text,
      content: kids,
    } = node as { type?: unknown; text?: unknown; content?: unknown };
    if (type === "text" && typeof text === "string") {
      out += text;
      return;
    }
    if (type === "hardBreak") {
      out += " ";
      return;
    }
    if (!Array.isArray(kids)) return;
    for (const kid of kids) walk(kid);
    if (type !== "doc" && !out.endsWith(" ")) out += " ";
  };
  walk(root);
  return out.replace(/\s+/g, " ").trim();
}

export const PREVIEW_LENGTH = 160;
/** The start of a document's text, shown under its title in the list. */
export function documentPreview(content: string): string {
  return documentText(content, PREVIEW_LENGTH + 40).slice(0, PREVIEW_LENGTH);
}

/**
 * One of the blocks a document starts with, as its card draws it. Lists come as one block per item, a code
 * block keeps its line breaks, and a sub-page carries the title it had when it was linked.
 */
export const HEAD_KINDS = [
  "heading",
  "paragraph",
  "bullet",
  "ordered",
  "task",
  "quote",
  "code",
  "divider",
  "image",
  "file",
  "table",
  "page",
] as const;
export interface HeadBlock {
  kind: (typeof HEAD_KINDS)[number];
  text?: string;
  /** A heading's level. */
  level?: number;
  /** A checklist item's tick. */
  checked?: boolean;
  /** An image's address. */
  src?: string;
  /** A sub-page's document. */
  docId?: string;
}
/** A document's first blocks as documents:heads answers them, with the revision they were worked out at. */
export interface DocumentHead {
  _id: string;
  revision: number;
  head: HeadBlock[];
}
export const HEAD_BLOCKS = 8,
  HEAD_BLOCK_TEXT = 120,
  HEAD_TEXT = 480;

/** A document's first blocks for its card: at most 8 and one image, empty lines skipped, the text cut to fit a card. */
export function documentHead(content: string): HeadBlock[] {
  let root: unknown;
  try {
    root = JSON.parse(content);
  } catch {
    return [];
  }
  type Json = { type?: string; text?: string; attrs?: Record<string, unknown>; content?: Json[] };
  const head: HeadBlock[] = [];
  let room = HEAD_TEXT,
    image = false;
  const words = (node: Json): string =>
    node.type === "text"
      ? (node.text ?? "")
      : node.type === "hardBreak"
        ? " "
        : (node.content ?? [])
            .map(words)
            .join(
              node.type === "tableRow"
                ? " | "
                : node.content?.some((kid) => kid.type === "paragraph")
                  ? " "
                  : "",
            );
  const add = (block: HeadBlock) => {
    if (head.length === HEAD_BLOCKS || room <= 0) return;
    if (block.text !== undefined) {
      const text = (
        block.kind === "code" ? block.text : block.text.replace(/\s+/g, " ").trim()
      ).slice(0, Math.min(HEAD_BLOCK_TEXT, room));
      if (!text && block.kind !== "task") return;
      room -= text.length;
      block = { ...block, text };
    }
    head.push(block);
  };
  const walk = (node: Json): void => {
    const attrs = node.attrs ?? {};
    switch (node.type) {
      case "paragraph":
        return add({ kind: "paragraph", text: words(node) });
      case "heading":
        return add({ kind: "heading", level: attrs.level as number, text: words(node) });
      case "blockquote":
        return add({ kind: "quote", text: words(node) });
      case "codeBlock":
        return add({ kind: "code", text: words(node) });
      case "horizontalRule":
        return add({ kind: "divider" });
      case "fileAttachment":
        return add({ kind: "file", text: String(attrs.name ?? "") });
      case "pageLink":
        return add({
          kind: "page",
          docId: String(attrs.docId),
          text: typeof attrs.title === "string" ? attrs.title : "",
        });
      case "table":
        return add({ kind: "table", text: node.content?.[0] ? words(node.content[0]) : "" });
      case "image":
        if (image) return;
        image = true;
        return add({ kind: "image", src: String(attrs.src) });
      case "bulletList":
      case "orderedList":
      case "taskList": {
        const kind =
          node.type === "bulletList" ? "bullet" : node.type === "orderedList" ? "ordered" : "task";
        for (const item of node.content ?? []) {
          const [first, ...rest] = item.content ?? [];
          add({
            kind,
            text: first ? words(first) : "",
            ...(kind === "task" ? { checked: item.attrs?.checked === true } : {}),
          });
          rest.forEach(walk);
        }
        return;
      }
    }
  };
  for (const block of (root as Json)?.content ?? []) walk(block);
  return head;
}

/** The words around the first place any of `words` (lower case) shows up in `text`, for search results. */
export function documentSnippet(text: string, words: string[]): string {
  const lower = text.toLowerCase();
  const at = Math.min(...words.map((word) => lower.indexOf(word)).filter((i) => i >= 0));
  if (!Number.isFinite(at)) return text.slice(0, 120);
  const from = Math.max(0, text.lastIndexOf(" ", Math.max(0, at - 40)) + 1);
  const to = Math.min(text.length, at + 100);
  return `${from > 0 ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`;
}

/** A task description as a document. Descriptions written before rich text are plain strings, so each line becomes a paragraph. */
export function notesDocument(notes: string): Record<string, unknown> {
  if (notes.startsWith("{")) {
    try {
      return parseDocument(notes);
    } catch {}
  }
  const lines = notes.split("\n");
  return {
    type: "doc",
    content: lines.map((text) =>
      text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" },
    ),
  };
}

/** The plain text of a task description, one line per block, for previews and plain-text surfaces. */
export function notesText(notes: string): string {
  if (!notes.startsWith("{")) return notes;
  let doc: Record<string, unknown>;
  try {
    doc = parseDocument(notes);
  } catch {
    return notes;
  }
  const lines: string[] = [];
  const walk = (node: Record<string, unknown>, prefix: string) => {
    const kids = (node.content ?? []) as Record<string, unknown>[];
    if (node.type === "paragraph" || node.type === "heading" || node.type === "codeBlock") {
      lines.push(
        prefix +
          kids
            .map((k) =>
              k.type === "text" ? (k.text as string) : k.type === "hardBreak" ? "\n" : "",
            )
            .join(""),
      );
      prefix = "";
      return;
    }
    if (node.type === "image") return void lines.push(prefix + "[image]");
    if (node.type === "fileAttachment")
      return void lines.push(
        prefix + `[file: ${(node.attrs as { name?: string })?.name ?? "file"}]`,
      );
    if (node.type === "table") {
      const text = (n: Record<string, unknown>): string =>
        n.type === "text"
          ? (n.text as string)
          : ((n.content ?? []) as Record<string, unknown>[]).map(text).join(" ");
      for (const row of kids)
        lines.push(
          prefix +
            ((row.content ?? []) as Record<string, unknown>[])
              .map((cell) => text(cell).trim())
              .join(" | "),
        );
      return;
    }
    kids.forEach((k, i) =>
      walk(
        k,
        node.type === "bulletList"
          ? "• "
          : node.type === "orderedList"
            ? `${i + 1}. `
            : node.type === "taskList"
              ? (k.attrs as { checked?: boolean })?.checked
                ? "☑ "
                : "☐ "
              : node.type === "listItem" || node.type === "taskItem"
                ? i === 0
                  ? prefix
                  : ""
                : prefix,
      ),
    );
  };
  walk(doc, "");
  return lines.join("\n").replace(/\n+$/, "");
}

/** Attached files are capped at this size, on the Mac, on the phone and in Convex (files:imageUrl). */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;

/**
 * Whether a document can keep a file of this media type. Its storage URL serves the file as that type, so whatever a
 * browser would run as a page or a script (HTML, SVG and other XML, JavaScript) is refused, and so is a file with no type.
 */
export function storableType(type: string | undefined): boolean {
  const [top = "", sub = ""] = (type ?? "").toLowerCase().split(";")[0]!.trim().split("/");
  if (!["image", "video", "audio", "application", "text"].includes(top) || !sub) return false;
  return !sub
    .split(/[.+-]/)
    .some((part) => ["html", "xhtml", "xml", "svg", "javascript", "ecmascript"].includes(part));
}

export const UNSTORABLE =
  "A document can’t hold web pages, SVG, XML or scripts. Zip the file to attach it.";

export interface AttachedFile {
  name: string;
  mime: string;
  size: number | null;
}

/** An uploaded file as the block a document embeds: a picture as an image, anything else (a PDF…) as a file card. */
export function attachmentNode(src: string, file: AttachedFile): Record<string, unknown> {
  if (file.mime.startsWith("image/")) return { type: "image", attrs: { src, alt: file.name } };
  return {
    type: "fileAttachment",
    attrs: { src, name: file.name.slice(0, 300) || "File", size: file.size },
  };
}

/** A document with one more block at its end (in place of a lone empty line), for an upload that finished after its editor closed. */
export function appendBlock(
  doc: Record<string, unknown>,
  node: Record<string, unknown>,
): Record<string, unknown> {
  const content = (doc.content as Record<string, unknown>[] | undefined) ?? [];
  const blank =
    content.length === 1 &&
    content[0].type === "paragraph" &&
    !(content[0].content as unknown[] | undefined)?.length;
  return { ...doc, content: [...(blank ? [] : content), node] };
}

/** What to store for an edited description: empty when nothing is written. */
export function storedNotes(doc: Record<string, unknown>): string {
  const content = doc.content as Record<string, unknown>[] | undefined;
  const empty =
    !content?.length ||
    (content.length === 1 &&
      content[0].type === "paragraph" &&
      !(content[0].content as unknown[] | undefined)?.length);
  return empty ? "" : JSON.stringify(doc);
}
