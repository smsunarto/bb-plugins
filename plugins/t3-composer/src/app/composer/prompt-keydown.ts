import type { Editor } from "@tiptap/react";
import { isImeComposing, isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { areDraftsEqual, isDraftEmpty } from "../../core/draft";
import type { SendIntent } from "../../core/submission";
import type { EditorSession } from "../editor/editor-session";
import {
  exitTrailingBlockquoteBreak,
  insertParagraphBeforeBlockquote,
} from "../editor/prompt-editor-blockquote";
import { applyPromptParagraphNewline } from "../editor/prompt-editor-paragraph";
import {
  typeaheadSuggestionKey,
  type TypeaheadSuggestion,
} from "../mentions/typeahead-suggestions";
import type { ComposerMenu } from "../mentions/useComposerMenu";
import type { Submission } from "../submission/useSubmission";
import type { EditorKeys } from "./editor-keys";
import { isModifierSubmitKeyEvent } from "./modifier-submit-key";
import type { PromptHistory } from "./usePromptHistory";

export interface PromptKeyDownContext {
  session: EditorSession;
  keys: EditorKeys;
  isTouch: boolean;
  /** Runs bb's own command for a key, if it has one. */
  dispatchAppCommandKey: (event: KeyboardEvent) => boolean;
  /** The `/` or `@` menu, or a plugin's popup. */
  menu: Pick<
    ComposerMenu,
    | "handleKeyDown"
    | "isSuggesting"
    | "isOpen"
    | "isLoadingCommands"
    | "rows"
    | "selectedIndex"
    | "setHighlight"
    | "apply"
  >;
  /** Puts a suggestion in, and sends it when it is a command that runs at once. */
  chooseSuggestion: (suggestion: TypeaheadSuggestion) => void;
  /** The next prompt offered in the empty editor. */
  offer: { prompt: string | null; dismiss: () => void; accept: () => boolean };
  onEscape?: () => void;
  history: PromptHistory;
  submission: Pick<Submission, "hasModifier" | "isBackgroundKey">;
  submit: (intent: SendIntent) => void;
  /** The New thread popup or page, where Shift+Enter sends and Alt+Enter breaks the line. */
  startsNewThread: boolean;
}

function hasAnyModifier(event: KeyboardEvent): boolean {
  return event.shiftKey || event.altKey || event.metaKey || event.ctrlKey;
}

/** Enter held with this modifier and no other. */
function isEnterWith(event: KeyboardEvent, modifier: "shiftKey" | "altKey"): boolean {
  const held = [event.shiftKey, event.altKey, event.metaKey, event.ctrlKey].filter(Boolean);
  return isNonImeKey(event, "Enter") && event[modifier] && held.length === 1;
}

function isCursorAtEnd(editor: Editor | null): boolean {
  const selection = editor?.state.selection;
  return Boolean(selection?.empty && editor && selection.from >= editor.state.doc.content.size - 1);
}

function canNavigatePromptHistory(ctx: PromptKeyDownContext, event: KeyboardEvent): boolean {
  const { history, recall } = ctx.history;
  if (!history || hasAnyModifier(event) || !isCursorAtEnd(ctx.session.editor)) return false;
  if (isDraftEmpty(history.currentDraft)) return true;
  return recall !== null && areDraftsEqual(history.currentDraft, recall.recalled);
}

/** The command being typed may be one that is still loading, so it is not sent as text. */
function holdsLoadingCommand(
  { menu }: PromptKeyDownContext,
  event: KeyboardEvent,
  staysOnPage: boolean,
): boolean {
  if (!menu.isLoadingCommands || (hasAnyModifier(event) && !staysOnPage)) return false;
  if (event.key !== "Tab" && !isNonImeKey(event, "Enter")) return false;
  event.preventDefault();
  return true;
}

function handleTypeaheadKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  canNavigateHistory: boolean,
  staysOnPage: boolean,
): boolean {
  const { isSuggesting, rows, selectedIndex, setHighlight, apply } = ctx.menu;
  // Ctrl or Command with Enter sends, and with Tab belongs to the browser.
  if (!isSuggesting || event.ctrlKey || event.metaKey) return false;
  if (rows.length === 0) return holdsLoadingCommand(ctx, event, staysOnPage);
  const canMove = !hasAnyModifier(event) && !canNavigateHistory;
  if (canMove && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    // -1 when the highlighted row has left the list.
    const step = event.key === "ArrowDown" ? selectedIndex + 1 : Math.max(selectedIndex, 0) - 1;
    const next = rows.at(step % rows.length);
    if (next) setHighlight(typeaheadSuggestionKey(next));
    return true;
  }
  const isEnter = isNonImeKey(event, "Enter");
  if (!isEnter && event.key !== "Tab") return false;
  event.preventDefault();
  const selected = rows[selectedIndex];
  if (selected) {
    if (isEnter) ctx.chooseSuggestion(selected);
    else apply(selected);
  }
  return true;
}

function handleEscapeKeyDown(ctx: PromptKeyDownContext, event: KeyboardEvent): boolean {
  if (!isNonImeKey(event, "Escape")) return false;
  if (ctx.offer.prompt !== null && ctx.session.prompt.text.length === 0) {
    event.preventDefault();
    ctx.offer.dismiss();
    return true;
  }
  if (ctx.onEscape) ctx.onEscape();
  else ctx.session.blur();
  return true;
}

/** Tab or Right Arrow takes the suggested prompt. */
function handlePromptSuggestionKey(ctx: PromptKeyDownContext, event: KeyboardEvent): boolean {
  if (event.key !== "Tab" && event.key !== "ArrowRight") return false;
  if (ctx.menu.isOpen || hasAnyModifier(event) || !ctx.offer.accept()) return false;
  event.preventDefault();
  return true;
}

function handleHistoryKeyDown(
  { history: { history, recall, show } }: PromptKeyDownContext,
  event: KeyboardEvent,
  canNavigateHistory: boolean,
): boolean {
  if (!history || !canNavigateHistory) return false;
  if (event.key === "ArrowUp" && history.entries.length > 0) {
    event.preventDefault();
    const index = recall === null ? 0 : Math.min(recall.index + 1, history.entries.length - 1);
    const recalled = history.entries[index]!;
    show(recalled, { index, original: recall?.original ?? history.currentDraft, recalled });
    return true;
  }
  if (event.key === "ArrowDown" && recall !== null) {
    event.preventDefault();
    if (recall.index === 0) {
      show(recall.original, null);
      return true;
    }
    const index = recall.index - 1;
    const recalled = history.entries[index]!;
    show(recalled, { index, original: recall.original, recalled });
    return true;
  }
  return false;
}

function handleEnterKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  canSendWithEnter: boolean,
  staysOnPage: boolean,
): boolean {
  if (!isNonImeKey(event, "Enter")) return false;
  const { editor } = ctx.session;
  const isAltBreak = ctx.startsNewThread && isEnterWith(event, "altKey");
  const isBreak = isAltBreak || (isEnterWith(event, "shiftKey") && !staysOnPage);
  if (
    isBreak &&
    editor &&
    (insertParagraphBeforeBlockquote(editor) || exitTrailingBlockquoteBreak(editor))
  ) {
    event.preventDefault();
    return true;
  }
  if (
    (isBreak || (!canSendWithEnter && !hasAnyModifier(event))) &&
    editor &&
    applyPromptParagraphNewline(editor)
  ) {
    event.preventDefault();
    return true;
  }
  if (isAltBreak) {
    event.preventDefault();
    // What the editor itself does for Shift+Enter.
    editor?.commands.setHardBreak();
    return true;
  }
  if (!canSendWithEnter || (event.shiftKey && !staysOnPage)) return false;
  event.preventDefault();
  ctx.submit({ kind: "send", stay: staysOnPage });
  return true;
}

/** What a key does in the prompt, tried in order. False leaves it to the editor and the browser. */
export function handlePromptEditorKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  isHardwareEnter = false,
): boolean {
  if (isImeComposing(event) || ctx.keys.hasEndedComposition(event)) return false;
  if (ctx.dispatchAppCommandKey(event) || ctx.menu.handleKeyDown(event)) return true;
  const canSendWithEnter = !ctx.isTouch || isHardwareEnter;
  // Where Enter only breaks the line, so does Shift+Enter.
  const staysOnPage = ctx.startsNewThread && canSendWithEnter && isEnterWith(event, "shiftKey");
  const canNavigateHistory = canNavigatePromptHistory(ctx, event);
  if (handleTypeaheadKeyDown(ctx, event, canNavigateHistory, staysOnPage)) return true;
  if (handleEscapeKeyDown(ctx, event)) return true;
  if (handlePromptSuggestionKey(ctx, event)) return true;
  if (handleHistoryKeyDown(ctx, event, canNavigateHistory)) return true;
  if (ctx.submission.isBackgroundKey(event)) {
    event.preventDefault();
    ctx.submit({ kind: "background" });
    return true;
  }
  if (isModifierSubmitKeyEvent(event)) {
    event.preventDefault();
    ctx.submit(ctx.submission.hasModifier ? { kind: "modifier" } : { kind: "send" });
    return true;
  }
  return handleEnterKeyDown(ctx, event, canSendWithEnter, staysOnPage);
}
