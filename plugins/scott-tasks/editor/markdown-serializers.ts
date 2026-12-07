/**
 * The text serializer from upstream bb #8711, without its URL handling: a lone `~` stays
 * unescaped, and literal entity text such as `&copy;` or `&#128;` outside URLs is escaped so it
 * reopens as typed. The fork decides that escape with markdown-it's inline parser, so invalid numeric
 * references are protected too, and restores the state's own `esc` after each text node, which
 * keeps serialization linear.
 *
 * Held from #8711:
 * - Bare URLs. Links and URL text serialize as before the sync (tiptap-markdown's link and
 *   text handling), because writing links bare broke link boundaries on round-trip, and
 *   upstream has the same patterns.
 * - Hard breaks as `<br>`. Descriptions load through `@bb-plugins/markdown-editor`, whose
 *   `sourceModeReason` treats any inline HTML as raw syntax, so every description with a
 *   break would reopen in source mode.
 */
import type { Editor } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { StarterKit } from "@tiptap/starter-kit";
import type { MarkdownNodeSpec } from "tiptap-markdown";

interface MarkdownParserInstance {
  parseInline(
    src: string,
    env: Record<string, unknown>,
  ): { children: { content: string }[] | null }[];
  linkify: { match(text: string): { index: number; lastIndex: number }[] | null };
}
function markdownIt(editor: Editor): MarkdownParserInstance | null {
  const storage = editor.storage as {
    markdown?: { parser?: { md?: MarkdownParserInstance } };
  };
  return storage.markdown?.parser?.md ?? null;
}

const entityCache = new Map<string, boolean>();

/** Whether markdown-it's inline parser reads `entity` as something other than its own text. */
function readsAsCharacter(md: MarkdownParserInstance, entity: string): boolean {
  let decoded = entityCache.get(entity);
  if (decoded === undefined) {
    const children = md.parseInline(entity, {})[0]?.children ?? [];
    decoded = children.map((token) => token.content).join("") !== entity;
    if (entityCache.size > 512) entityCache.clear();
    entityCache.set(entity, decoded);
  }
  return decoded;
}

/** `<` and `>` as entities, as tiptap-markdown writes them. */
function escapeHtml(text: string): string {
  return text.replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Text with every `&…;` the parser would decode escaped as `&amp;…;`, then `<`, `>` as entities.
 * Outside a link, entities inside a URL the parser would autolink, such as `?a=1&amp;b=2` typed
 * before the editor marks the link, stay as written, as tiptap-markdown writes them, so the href
 * survives. A link's label is never autolinked, so it is always protected.
 */
function protectEntities(md: MarkdownParserInstance | null, text: string, inLink: boolean): string {
  if (!md) return escapeHtml(text);
  const urls = inLink ? [] : (md.linkify.match(text) ?? []);
  // Entities and URL ranges both come in text order, so one index walks the ranges once:
  // 16,000 URL/entity pairs in one node take ~20 ms instead of ~350 ms with a rescan per entity.
  let next = 0;
  return escapeHtml(
    text.replace(/&(?:#(?:x[0-9a-f]+|[0-9]+)|[a-z][a-z0-9]+);/gi, (entity, offset: number) => {
      while (next < urls.length && urls[next]!.lastIndex <= offset) next++;
      const inUrl = next < urls.length && offset >= urls[next]!.index;
      return inUrl || !readsAsCharacter(md, entity) ? entity : "&amp;" + entity.slice(1);
    }),
  );
}

/** Unescapes each lone `\~` that touches neither another `~` nor a strike mark. */
function keepLoneTildes(escaped: string, strikeBefore: boolean, strikeAfter: boolean): string {
  return escaped.replace(/(?:\\~)+/g, (run, offset: number) =>
    run.length === 2 &&
    !(offset === 0 && strikeBefore) &&
    !(offset + run.length === escaped.length && strikeAfter)
      ? "~"
      : run,
  );
}

const textMarkdown: MarkdownNodeSpec = {
  serialize(state, node, parent, index) {
    const rawText = node.text ?? "";
    // Inside `<url>`, write exactly what tiptap-markdown writes.
    if ((state as { inAutolink?: unknown }).inAutolink) {
      state.text(escapeHtml(rawText));
      return;
    }
    const hasStrike = (candidate: ProseMirrorNode | null) =>
      candidate?.marks.some((mark) => mark.type.name === "strike") ?? false;
    const strikeBefore = hasStrike(node) || hasStrike(parent.maybeChild(index - 1));
    const strikeAfter = hasStrike(node) || hasStrike(parent.maybeChild(index + 1));
    // Wrap the state's own `esc` and put it back after, so the next node wraps the
    // original again rather than this wrapper.
    const ownEsc = Object.hasOwn(state, "esc");
    const esc = state.esc;
    state.esc = (text, startOfLine) =>
      keepLoneTildes(esc.call(state, text, startOfLine), strikeBefore, strikeAfter);
    try {
      const inLink = node.marks.some((mark) => mark.type.name === "link");
      state.text(protectEntities(markdownIt(this.editor), rawText, inLink));
    } finally {
      if (ownEsc) state.esc = esc;
      else Reflect.deleteProperty(state, "esc");
    }
  },
};

export const MarkdownStarterKit = StarterKit.configure({}).extend({
  addExtensions() {
    return this.parent!().map((extension) =>
      extension.name === "text"
        ? extension.extend({ addStorage: () => ({ markdown: textMarkdown }) })
        : extension,
    );
  },
});
