import {
  experimental_readPromptMentionClipboard as readPromptMentionClipboard,
  type ComposerMention,
  type ExperimentalComposerPromptAction as PromptBoxAction,
} from "@get-bb/plugin-sdk/app";
import { CommandManager } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import type { Slice } from "@tiptap/pm/model";
import type { EditorView } from "@tiptap/pm/view";
import type { Editor } from "@tiptap/react";
import type { EditorSession } from "../editor/editor-session";
import { attachmentHistoryTransaction } from "../editor/attachment-history";
import {
  commandMentionTarget,
  compareMentions,
  mentionInRange,
  type MentionTarget,
} from "../../core/mentions";
import {
  promptEditorInlineContentFromValue,
  promptEditorValueFromSlice,
  type PromptEditorValue,
} from "../editor/prompt-editor-serialization";
import type { AttachmentActions } from "./useAttachments";
import { promptThreadLinkPasteKey } from "../editor/prompt-thread-link-paste";
import {
  findPastedThreadLinkCandidates,
  type ThreadLinkParser,
} from "../../core/pasted-thread-link-candidates";

export const PASTED_TEXT_ATTACHMENT_MIN_LENGTH = 5_000;

const RICH_PASTE_BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "DIV",
  "DD",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "FORM",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "MAIN",
  "NAV",
  "P",
  "SECTION",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
]);

const RICH_PASTE_LIST_MARKER = "- ";
const RICH_PASTE_IGNORED_TAGS = new Set([
  "HEAD",
  "LINK",
  "META",
  "NOSCRIPT",
  "SCRIPT",
  "STYLE",
  "TITLE",
]);

export interface PromptActionCommand {
  target: MentionTarget;
  serializedText: string;
  trailingText: string;
}

export interface ParsedRichClipboardValue {
  hasMentions: boolean;
  threadLinks: { text: string; literal: boolean }[];
  value: PromptEditorValue;
}

export function promptActionCommandFromAction(action: PromptBoxAction): PromptActionCommand | null {
  if (action.kind === "skills" || !action.command) {
    return null;
  }

  const { trigger, name, trailingText } = action.command;
  return {
    serializedText: `${trigger}${name}`,
    trailingText,
    target: commandMentionTarget(
      { name, source: "command", origin: "user", argumentHint: null },
      trigger,
    ),
  };
}

export function normalizePastedPlainText(text: string): string {
  return text.replace(/\r\n?/gu, "\n");
}

function isTokenBoundaryChar(ch: string | undefined): boolean {
  return ch === undefined || /\s/u.test(ch);
}

function collectCommandMentionsForAction(
  text: string,
  commandAction: PromptActionCommand,
  out: ComposerMention[],
): void {
  const tokenLength = commandAction.serializedText.length;
  let searchStart = 0;
  while (searchStart < text.length) {
    const start = text.indexOf(commandAction.serializedText, searchStart);
    if (start === -1) break;
    const end = start + tokenLength;
    if (isTokenBoundaryChar(text[start - 1]) && isTokenBoundaryChar(text[end])) {
      out.push(mentionInRange(commandAction.target, start, end));
    }
    searchStart = end;
  }
}

export function promptActionCommandMentionsFromText(
  text: string,
  actions: readonly PromptBoxAction[] | undefined,
): ComposerMention[] {
  const mentions: ComposerMention[] = [];
  for (const action of actions ?? []) {
    const commandAction = promptActionCommandFromAction(action);
    if (commandAction !== null) {
      collectCommandMentionsForAction(text, commandAction, mentions);
    }
  }
  return mentions.sort(compareMentions);
}

function mergeMentions(
  baseMentions: readonly ComposerMention[],
  additionalMentions: readonly ComposerMention[],
): ComposerMention[] {
  const merged = [...baseMentions].sort(compareMentions);
  for (const additionalMention of additionalMentions) {
    const overlapsExisting = merged.some(
      (mention) => additionalMention.from < mention.to && additionalMention.to > mention.from,
    );
    if (!overlapsExisting) {
      merged.push(additionalMention);
    }
  }
  return merged.sort(compareMentions);
}

export function withPromptActionCommandMentions(
  value: PromptEditorValue,
  promptActions: readonly PromptBoxAction[] | undefined,
): PromptEditorValue {
  const promptActionMentions = promptActionCommandMentionsFromText(value.text, promptActions);
  if (promptActionMentions.length === 0) return value;
  return {
    ...value,
    mentions: mergeMentions(value.mentions, promptActionMentions),
  };
}

export function promptEditorValueFromPlainText(
  text: string,
  promptActions?: readonly PromptBoxAction[],
): PromptEditorValue {
  return withPromptActionCommandMentions(
    { text: normalizePastedPlainText(text), mentions: [] },
    promptActions,
  );
}

export function promptEditorSliceHasBlockquote(slice: Slice): boolean {
  let hasBlockquote = false;
  slice.content.descendants((node) => {
    if (node.type.name === "blockquote") {
      hasBlockquote = true;
      return false;
    }
    return true;
  });
  return hasBlockquote;
}

export function plainTextHasQuoteLine(text: string): boolean {
  return normalizePastedPlainText(text)
    .split("\n")
    .some((line) => line === ">" || line.startsWith("> "));
}

export function trimTrailingPromptNewlines(value: PromptEditorValue): PromptEditorValue {
  const text = value.text.replace(/\n+$/u, "");
  if (text.length === value.text.length) return value;
  return {
    text,
    mentions: value.mentions.filter((mention) => mention.to <= text.length),
  };
}

export function promptEditorValueFromRichHtml(
  html: string,
  parseLink: ThreadLinkParser,
): ParsedRichClipboardValue {
  const document = new DOMParser().parseFromString(html, "text/html");
  let text = "";
  let hasMentions = false;
  let listMarkerPending = false;
  const mentions: ComposerMention[] = [];
  const literalRanges: { from: number; to: number }[] = [];

  const flushListMarker = () => {
    if (!listMarkerPending) return;
    listMarkerPending = false;
    text += RICH_PASTE_LIST_MARKER;
  };

  const appendText = (appendedText: string, literal = false) => {
    if (appendedText.length === 0) return;
    flushListMarker();
    if (literal) {
      literalRanges.push({ from: text.length, to: text.length + appendedText.length });
    }
    text += appendedText;
  };

  const appendNewline = () => {
    text = text.replace(/[ \t]+$/u, "");
    if (text.length > 0 && !text.endsWith("\n")) text += "\n";
  };

  const appendCollapsedText = (rawText: string, literal: boolean) => {
    const collapsedText = rawText.replace(/\s+/gu, " ");
    if (collapsedText.trim().length === 0) {
      if (listMarkerPending) return;
      if (text.length > 0 && !/[\s]$/u.test(text)) appendText(" ");
      return;
    }
    appendText(collapsedText, literal);
  };

  const appendClipboardMention = (element: Element): boolean => {
    const pill = readPromptMentionClipboard(element);
    if (!pill) return false;
    flushListMarker();
    const start = text.length;
    appendText(pill.text);
    mentions.push(mentionInRange(pill.mention, start, text.length));
    hasMentions = true;
    return true;
  };

  const visitChildren = (node: Node, preserveWhitespace: boolean, literal = false) => {
    for (const childNode of node.childNodes) {
      visitNode(childNode, preserveWhitespace, literal);
    }
  };

  const visitNode = (node: Node, preserveWhitespace: boolean, literal: boolean) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const rawText = node.textContent ?? "";
      if (preserveWhitespace) appendText(normalizePastedPlainText(rawText), literal);
      else appendCollapsedText(rawText, literal);
      return;
    }

    if (!(node instanceof Element)) {
      visitChildren(node, preserveWhitespace, literal);
      return;
    }

    const tagName = node.tagName.toUpperCase();
    literal ||=
      tagName === "CODE" ||
      tagName === "BLOCKQUOTE" ||
      (tagName === "A" && node.getAttribute("href") !== node.textContent?.trim());
    if (RICH_PASTE_IGNORED_TAGS.has(tagName) || appendClipboardMention(node)) return;
    if (tagName === "BR") {
      appendNewline();
      return;
    }
    if (tagName === "PRE") {
      appendNewline();
      appendText(normalizePastedPlainText(node.textContent ?? ""), true);
      appendNewline();
      return;
    }
    if (tagName === "LI") {
      appendNewline();
      listMarkerPending = true;
      visitChildren(node, preserveWhitespace, literal);
      listMarkerPending = false;
      appendNewline();
      return;
    }
    if (RICH_PASTE_BLOCK_TAGS.has(tagName)) {
      appendNewline();
      visitChildren(node, preserveWhitespace, literal);
      appendNewline();
      return;
    }
    visitChildren(node, preserveWhitespace, literal);
  };

  visitChildren(document.body, false);
  const threadLinks = findPastedThreadLinkCandidates({ text, parseLink }).map((link) => ({
    text: link.text,
    literal: literalRanges.some((range) => range.from < link.to && range.to > link.from),
  }));

  if (hasMentions) {
    const trimmedText = text.replace(/\n+$/u, "");
    return {
      hasMentions,
      threadLinks,
      value: {
        text: trimmedText,
        mentions: mentions.filter(
          (mention) =>
            mention.from >= 0 && mention.to > mention.from && mention.to <= trimmedText.length,
        ),
      },
    };
  }

  return {
    hasMentions,
    threadLinks,
    value: {
      text: text
        .replace(/[ \t]+\n/gu, "\n")
        .replace(/\n{3,}/gu, "\n\n")
        .replace(/^\n+/u, "")
        .replace(/\n+$/u, ""),
      mentions: [],
    },
  };
}

export function promptEditorValueFromClipboardPaste(
  clipboardData: DataTransfer | null,
  promptActions?: readonly PromptBoxAction[],
  richValue?: ParsedRichClipboardValue | null,
): PromptEditorValue | null {
  if (richValue?.hasMentions) {
    return withPromptActionCommandMentions(richValue.value, promptActions);
  }
  const plainText = clipboardData?.getData("text/plain") ?? "";
  if (plainText.length > 0) {
    return promptEditorValueFromPlainText(plainText, promptActions);
  }
  return richValue?.value ?? null;
}

export function recordPastedTextHistory(
  editor: Editor,
  id: string,
  value: PromptEditorValue,
): void {
  const { view } = editor;
  const insert = closeHistory(view.state.tr);
  const from = view.state.selection.from;
  new CommandManager({ editor })
    .createChain(insert, true)
    .insertContent(promptEditorInlineContentFromValue(value))
    .run();
  const inserted = view.state.applyTransaction(insert).state;
  const replaced = inserted.applyTransaction(
    attachmentHistoryTransaction(
      inserted.tr.delete(insert.mapping.map(from, -1), inserted.selection.from),
      id,
      true,
    ),
  ).state;
  view.updateState(replaced.applyTransaction(closeHistory(replaced.tr)).state);
}

export interface PromptPasteContext {
  session: EditorSession;
  /** Whether the person asked for the bare text, with Cmd/Ctrl+Shift+V. */
  isPlainPaste: boolean;
  /** Attaches files, undefined where the composer takes none. */
  attach: AttachmentActions["attach"] | undefined;
  promptActions: readonly PromptBoxAction[] | undefined;
  parseLink: ThreadLinkParser;
  readCopiedMessage: (html: string) => { text: string; imageUrl: string } | null;
  readCopiedMessageImage: (imageUrl: string, signal: AbortSignal) => Promise<File>;
  showError: (message: string) => void;
}

function buildThreadLinkMetadata(
  pastedValue: PromptEditorValue,
  richClipboard: ParsedRichClipboardValue | null,
  skipThreadLinks: boolean,
  parseLink: ThreadLinkParser,
) {
  const links = richClipboard?.threadLinks ?? [];
  if (!links.some((link) => link.literal)) return { skip: skipThreadLinks };
  const pastedLinks = findPastedThreadLinkCandidates({ text: pastedValue.text, parseLink });
  if (
    pastedLinks.length !== links.length ||
    pastedLinks.some((link, index) => link.text !== links[index]?.text)
  ) {
    return { skip: true };
  }
  return {
    skip: skipThreadLinks,
    literalLinkIndexes: links.flatMap((link, index) => (link.literal ? [index] : [])),
  };
}

function attachCopiedMessageImage(
  { session, attach, readCopiedMessageImage, showError }: PromptPasteContext,
  imageUrl: string,
): void {
  const { editor } = session;
  const { href } = window.location;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  const isStillCurrent = () =>
    editor !== null && session.editor === editor && window.location.href === href;
  void readCopiedMessageImage(imageUrl, controller.signal)
    .then((file) => {
      if (isStillCurrent()) attach?.([file]);
      return undefined;
    })
    .catch(() => {
      if (isStillCurrent()) showError("The copied image could not be attached");
    })
    .finally(() => clearTimeout(timer));
}

/** Puts pasted text in, noting which of its thread links stay text. */
function insertPasted(
  { session }: PromptPasteContext,
  value: PromptEditorValue,
  links: object,
  block = false,
) {
  session.insert(value, {
    block,
    focus: true,
    meta: [
      ["uiEvent", "paste"],
      [promptThreadLinkPasteKey, links],
    ],
  });
}

function extractPastedFiles(clipboardData: DataTransfer | null): File[] {
  return Array.from(clipboardData?.items ?? [])
    .filter((item) => item.kind === "file")
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

function pasteCopiedMessage(
  ctx: PromptPasteContext,
  event: ClipboardEvent,
  copiedMessage: { text: string; imageUrl: string },
  pastedFiles: File[],
): void {
  event.preventDefault();
  insertPasted(ctx, { text: copiedMessage.text, mentions: [] }, { skip: ctx.isPlainPaste });
  if (!ctx.attach) return;
  if (pastedFiles.length > 0) ctx.attach(pastedFiles);
  else attachCopiedMessageImage(ctx, copiedMessage.imageUrl);
}

function pasteLargePlainText(
  { attach, session, promptActions }: PromptPasteContext,
  view: EditorView,
  event: ClipboardEvent,
  plainText: string,
): void {
  event.preventDefault();
  const file = new File([plainText], "Pasted text.txt", { type: "text/plain" });
  attach?.([file], (id, editor) => {
    const previousDoc = editor.state.doc;
    recordPastedTextHistory(editor, id, promptEditorValueFromPlainText(plainText, promptActions));
    if (!editor.state.doc.eq(previousDoc)) session.report(null, trimTrailingPromptNewlines);
  });
  view.focus();
}

export function handlePromptEditorPaste(
  ctx: PromptPasteContext,
  view: EditorView,
  event: ClipboardEvent,
  slice: Slice,
): boolean {
  const { isPlainPaste, attach, promptActions, parseLink } = ctx;
  const html = event.clipboardData?.getData("text/html") ?? "";
  const pastedFiles = extractPastedFiles(event.clipboardData ?? null);

  const copiedMessage = isPlainPaste ? null : ctx.readCopiedMessage(html);
  if (copiedMessage) {
    pasteCopiedMessage(ctx, event, copiedMessage, pastedFiles);
    return true;
  }

  const plainText = event.clipboardData?.getData("text/plain") ?? "";
  if (attach && pastedFiles.length > 0) {
    event.preventDefault();
    attach(pastedFiles);
  } else if (attach && plainText.length >= PASTED_TEXT_ATTACHMENT_MIN_LENGTH) {
    pasteLargePlainText(ctx, view, event, plainText);
    return true;
  }

  // A copied BB message or a text attachment has already supplied its contents.
  const rich = html.trim() ? promptEditorValueFromRichHtml(html, parseLink) : null;
  const hasBlockquote = promptEditorSliceHasBlockquote(slice);
  if (hasBlockquote || plainTextHasQuoteLine(plainText)) {
    event.preventDefault();
    const quote = trimTrailingPromptNewlines(
      hasBlockquote
        ? promptEditorValueFromSlice(slice, view.state.schema)
        : promptEditorValueFromPlainText(plainText, promptActions),
    );
    if (quote.text.length === 0) return true;
    insertPasted(ctx, quote, buildThreadLinkMetadata(quote, rich, isPlainPaste, parseLink), true);
    ctx.session.report(null, trimTrailingPromptNewlines);
    return true;
  }

  const pasted = promptEditorValueFromClipboardPaste(
    event.clipboardData ?? null,
    promptActions,
    rich,
  );
  if (pasted === null) return attach !== undefined && pastedFiles.length > 0;
  event.preventDefault();
  if (pasted.text.length === 0) return true;
  insertPasted(ctx, pasted, buildThreadLinkMetadata(pasted, rich, isPlainPaste, parseLink));
  return true;
}
