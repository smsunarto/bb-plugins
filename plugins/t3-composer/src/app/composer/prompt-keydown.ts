import type { ComposerDraftSnapshot } from "@get-bb/plugin-sdk/app";
import type { Editor } from "@tiptap/react";
import { isImeComposing, isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { areDraftsEqual, isDraftEmpty } from "../../core/draft";
import { blurPromptEditor } from "./ComposerEditorSlot";
import {
  exitTrailingBlockquoteBreak,
  insertParagraphBeforeBlockquote,
} from "../editor/prompt-editor-blockquote";
import { applyPromptParagraphNewline } from "../editor/prompt-editor-paragraph";
import {
  typeaheadSuggestionKey,
  type TypeaheadSuggestion,
} from "../mentions/typeahead-suggestions";
import { isModifierSubmitKeyEvent } from "./modifier-submit-key";

export interface PromptHistorySession {
  index: number;
  original: ComposerDraftSnapshot;
  recalled: ComposerDraftSnapshot;
}

export interface PromptHistoryInput {
  entries: readonly ComposerDraftSnapshot[];
  currentDraft: ComposerDraftSnapshot;
}

export interface PromptKeyDownContext {
  editor: Editor | null;
  valueLength: number;
  isPointerCoarse: boolean;
  postCompositionKeyDownEvents: WeakSet<KeyboardEvent>;
  dispatchAppCommandKey: (event: KeyboardEvent) => boolean;
  handleComposerMenuKeyDown: (event: KeyboardEvent) => boolean;
  showTypeaheadMenu: boolean;
  /** Whether the `/` or `@` menu or a plugin's popup is open. */
  composerMenuOpen: boolean;
  /** Whether the open `/` menu has no command to pick yet. */
  isLoadingCommands: boolean;
  activeSuggestions: readonly TypeaheadSuggestion[];
  /** The highlighted row, or -1 when it has left the list. */
  selectedIndex: number;
  setSelectedSuggestionKey: (key: string) => void;
  chooseSuggestion: (suggestion: TypeaheadSuggestion) => void;
  applyTrigger: (suggestion: TypeaheadSuggestion) => void;
  offeredPromptSuggestion: string | null;
  dismissPromptSuggestion: () => void;
  acceptPromptSuggestion: (suggestion: string | null) => boolean;
  onEscape?: () => void;
  history?: PromptHistoryInput;
  historySession: PromptHistorySession | null;
  setHistorySession: (session: PromptHistorySession | null) => void;
  applyHistoryDraft: (draft: ComposerDraftSnapshot) => void;
  hasModifierSubmit: boolean;
  onDispatchShortcut?: (event: KeyboardEvent) => boolean;
  submitModifierPrompt: () => void;
  /** The New thread popup or page, where Shift+Enter sends and Alt+Enter breaks the line. */
  startsNewThread: boolean;
  /** `stay` starts the thread without opening it. */
  submitPrompt: (stay?: boolean) => void;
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
  if (!ctx.history || hasAnyModifier(event) || !isCursorAtEnd(ctx.editor)) return false;
  if (isDraftEmpty(ctx.history.currentDraft)) return true;
  return (
    ctx.historySession !== null &&
    areDraftsEqual(ctx.history.currentDraft, ctx.historySession.recalled)
  );
}

/** The command being typed may be one that is still loading, so it is not sent as text. */
function holdsLoadingCommand(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  staysOnPage: boolean,
): boolean {
  if (!ctx.isLoadingCommands || (hasAnyModifier(event) && !staysOnPage)) return false;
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
  // Ctrl or Command with Enter sends, and with Tab belongs to the browser.
  if (!ctx.showTypeaheadMenu || event.ctrlKey || event.metaKey) return false;
  if (ctx.activeSuggestions.length === 0) return holdsLoadingCommand(ctx, event, staysOnPage);
  const canMove = !hasAnyModifier(event) && !canNavigateHistory;
  if (canMove && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    event.preventDefault();
    const step =
      event.key === "ArrowDown" ? ctx.selectedIndex + 1 : Math.max(ctx.selectedIndex, 0) - 1;
    const next = ctx.activeSuggestions.at(step % ctx.activeSuggestions.length);
    if (next) ctx.setSelectedSuggestionKey(typeaheadSuggestionKey(next));
    return true;
  }
  const isEnter = isNonImeKey(event, "Enter");
  if (!isEnter && event.key !== "Tab") return false;
  event.preventDefault();
  const selected = ctx.activeSuggestions[ctx.selectedIndex];
  if (selected) {
    if (isEnter) ctx.chooseSuggestion(selected);
    else ctx.applyTrigger(selected);
  }
  return true;
}

function handleEscapeKeyDown(ctx: PromptKeyDownContext, event: KeyboardEvent): boolean {
  if (!isNonImeKey(event, "Escape")) return false;
  if (ctx.offeredPromptSuggestion !== null && ctx.valueLength === 0) {
    event.preventDefault();
    ctx.dismissPromptSuggestion();
    return true;
  }
  if (ctx.onEscape) {
    ctx.onEscape();
    return true;
  }
  blurPromptEditor(ctx.editor);
  return true;
}

/** Tab or Right Arrow takes the suggested prompt. */
function handlePromptSuggestionKey(ctx: PromptKeyDownContext, event: KeyboardEvent): boolean {
  if (
    (event.key !== "Tab" && event.key !== "ArrowRight") ||
    ctx.composerMenuOpen ||
    hasAnyModifier(event) ||
    ctx.offeredPromptSuggestion === null
  ) {
    return false;
  }
  if (!ctx.acceptPromptSuggestion(ctx.offeredPromptSuggestion)) return false;
  event.preventDefault();
  return true;
}

function handleHistoryKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  canNavigateHistory: boolean,
): boolean {
  const { history, historySession } = ctx;
  if (!history || !canNavigateHistory) return false;
  if (event.key === "ArrowUp" && history.entries.length > 0) {
    event.preventDefault();
    const index =
      historySession === null ? 0 : Math.min(historySession.index + 1, history.entries.length - 1);
    const recalled = history.entries[index]!;
    ctx.setHistorySession({
      index,
      original: historySession?.original ?? history.currentDraft,
      recalled,
    });
    ctx.applyHistoryDraft(recalled);
    return true;
  }
  if (event.key === "ArrowDown" && historySession !== null) {
    event.preventDefault();
    if (historySession.index === 0) {
      ctx.applyHistoryDraft(historySession.original);
      ctx.setHistorySession(null);
      return true;
    }
    const index = historySession.index - 1;
    const recalled = history.entries[index]!;
    ctx.setHistorySession({ ...historySession, index, recalled });
    ctx.applyHistoryDraft(recalled);
    return true;
  }
  return false;
}

function handleEnterKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  canSubmitWithEnterKey: boolean,
  staysOnPage: boolean,
): boolean {
  if (!isNonImeKey(event, "Enter")) return false;
  const isAltBreak = ctx.startsNewThread && isEnterWith(event, "altKey");
  const isBreak = isAltBreak || (isEnterWith(event, "shiftKey") && !staysOnPage);
  if (
    isBreak &&
    ctx.editor &&
    (insertParagraphBeforeBlockquote(ctx.editor) || exitTrailingBlockquoteBreak(ctx.editor))
  ) {
    event.preventDefault();
    return true;
  }
  if (
    (isBreak || (!canSubmitWithEnterKey && !hasAnyModifier(event))) &&
    ctx.editor &&
    applyPromptParagraphNewline(ctx.editor)
  ) {
    event.preventDefault();
    return true;
  }
  if (isAltBreak) {
    event.preventDefault();
    // What the editor itself does for Shift+Enter.
    ctx.editor?.commands.setHardBreak();
    return true;
  }
  if (!canSubmitWithEnterKey || (event.shiftKey && !staysOnPage)) return false;
  event.preventDefault();
  ctx.submitPrompt(staysOnPage);
  return true;
}

export function handlePromptEditorKeyDown(
  ctx: PromptKeyDownContext,
  event: KeyboardEvent,
  isOriginalIPadHardwareEnter = false,
): boolean {
  if (isImeComposing(event) || ctx.postCompositionKeyDownEvents.has(event)) {
    return false;
  }
  if (ctx.dispatchAppCommandKey(event) || ctx.handleComposerMenuKeyDown(event)) {
    return true;
  }
  const canSubmitWithEnterKey = !ctx.isPointerCoarse || isOriginalIPadHardwareEnter;
  // Where Enter only breaks the line, so does Shift+Enter.
  const staysOnPage =
    ctx.startsNewThread && canSubmitWithEnterKey && isEnterWith(event, "shiftKey");
  const canNavigateHistory = canNavigatePromptHistory(ctx, event);
  if (handleTypeaheadKeyDown(ctx, event, canNavigateHistory, staysOnPage)) return true;
  if (handleEscapeKeyDown(ctx, event)) return true;
  if (handlePromptSuggestionKey(ctx, event)) return true;
  if (handleHistoryKeyDown(ctx, event, canNavigateHistory)) return true;
  if (ctx.onDispatchShortcut?.(event)) return true;
  if (isModifierSubmitKeyEvent(event)) {
    event.preventDefault();
    if (ctx.hasModifierSubmit) ctx.submitModifierPrompt();
    else ctx.submitPrompt();
    return true;
  }
  return handleEnterKeyDown(ctx, event, canSubmitWithEnterKey, staysOnPage);
}
