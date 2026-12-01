import type { Editor } from "@tiptap/react";
import {
  findActiveTrigger,
  type ActiveTrigger,
  type TypeaheadTrigger,
} from "./mentions/find-active-trigger";
import type {
  CommandMenuState,
  MentionMenuState,
  MenuMentionGroup,
  TypeaheadMenuState,
  TypeaheadSuggestion,
} from "./mentions/typeahead-suggestions";

type CommandResultsGroups = Extract<CommandMenuState, { kind: "results" }>["groups"];
type MentionResultsGroups = Extract<MentionMenuState, { kind: "results" }>["groups"];

export type ComposerMenuState =
  | { kind: "suggestions"; trigger: ActiveTrigger; revealOnMatch: boolean }
  | { kind: "plugin"; key: string; open: boolean }
  | null;

export interface DismissedTriggerRange {
  start: number;
  end: number;
  hasLeftRange: boolean;
  reopenBeforeOffset: number | null;
}

export interface TriggerSyncResult {
  nextDismissed: DismissedTriggerRange | null;
  nextTriggerKey: string;
  triggerKeyChanged: boolean;
  nextMenu: ComposerMenuState;
}

function shouldReopenDismissedTrigger(
  dismissed: DismissedTriggerRange | null,
  isRestoring: boolean,
  detected: ActiveTrigger | null,
  caretPosition: number,
): boolean {
  if (dismissed === null || isRestoring || dismissed.hasLeftRange) return false;
  if (dismissed.reopenBeforeOffset === null) return false;
  return (
    detected?.from === dismissed.start &&
    caretPosition - dismissed.start < dismissed.reopenBeforeOffset
  );
}

function reconcileDismissedRange(
  dismissed: DismissedTriggerRange | null,
  isRestoring: boolean,
  detected: ActiveTrigger | null,
  caretPosition: number,
): DismissedTriggerRange | null {
  if (!dismissed || isRestoring) return dismissed;
  let updated = dismissed;
  if (!updated.hasLeftRange && detected?.from === updated.start) {
    updated = { ...updated, end: Math.max(updated.end, caretPosition) };
  }
  const within = caretPosition >= updated.start && caretPosition <= updated.end;
  if (!within) return { ...updated, hasLeftRange: true };
  return updated.hasLeftRange ? null : updated;
}

function isSuppressedByDismissed(
  dismissed: DismissedTriggerRange | null,
  isRestoring: boolean,
  caretPosition: number,
): boolean {
  if (!dismissed || dismissed.hasLeftRange) return false;
  return isRestoring || (caretPosition >= dismissed.start && caretPosition <= dismissed.end);
}

export function computeNextTriggerState(
  editor: Editor,
  triggers: readonly TypeaheadTrigger[],
  previousDismissed: DismissedTriggerRange | null,
  isRestoringAppliedMention: boolean,
  previousTriggerKey: string,
  previousMenu: ComposerMenuState,
): TriggerSyncResult {
  const caretPosition = editor.state.selection.from;
  const isRestoring = isRestoringAppliedMention && previousDismissed !== null;
  const detectedTrigger = findActiveTrigger(editor, triggers);
  const reopensUnmatchedTrigger = shouldReopenDismissedTrigger(
    previousDismissed,
    isRestoring,
    detectedTrigger,
    caretPosition,
  );
  const nextDismissed = reopensUnmatchedTrigger
    ? null
    : reconcileDismissedRange(previousDismissed, isRestoring, detectedTrigger, caretPosition);

  const nextTrigger = isSuppressedByDismissed(nextDismissed, isRestoring, caretPosition)
    ? null
    : detectedTrigger;
  const nextTriggerKey = nextTrigger
    ? `${nextTrigger.kind}:${nextTrigger.from}:${nextTrigger.to}:${nextTrigger.query}`
    : "";

  const nextMenu: ComposerMenuState = nextTrigger
    ? {
        kind: "suggestions",
        trigger: nextTrigger,
        revealOnMatch:
          reopensUnmatchedTrigger ||
          (previousMenu?.kind === "suggestions" &&
            previousMenu.revealOnMatch &&
            previousMenu.trigger.from === nextTrigger.from),
      }
    : previousMenu?.kind === "plugin"
      ? previousMenu
      : null;

  return {
    nextDismissed,
    nextTriggerKey,
    triggerKeyChanged: nextTriggerKey !== previousTriggerKey,
    nextMenu,
  };
}

const DEFAULT_MENTION_TRIGGER = "@";

export interface DerivedTypeaheadDisplay {
  isUnmatchedMultiwordMention: boolean;
  showTypeaheadMenu: boolean;
  typeaheadMenuState: TypeaheadMenuState;
}

function buildMentionMenuState(input: {
  attachmentGroup: MenuMentionGroup | null;
  composerMentionGroups: MentionResultsGroups;
  mentionGroups: MentionResultsGroups;
  heldMentionGroups: MentionResultsGroups | null;
  activeMentionQuery: string;
  mentionLoading: boolean;
  mentionError: boolean;
  mentionRefreshing: boolean;
}): MentionMenuState {
  if (input.attachmentGroup !== null) {
    return {
      kind: "results",
      groups: input.composerMentionGroups,
      refreshing: input.mentionRefreshing,
    };
  }
  if (input.activeMentionQuery.length === 0) return { kind: "hint" };
  if (input.mentionLoading && input.heldMentionGroups !== null) {
    return { kind: "results", groups: input.heldMentionGroups, refreshing: true, held: true };
  }
  if (input.mentionLoading) return { kind: "loading" };
  if (input.mentionError) return { kind: "error" };
  return { kind: "results", groups: input.mentionGroups, refreshing: input.mentionRefreshing };
}

function buildCommandMenuState(input: {
  commandGroups: CommandResultsGroups;
  commandLoading: boolean;
  commandError: boolean;
  commandRefreshing: boolean;
}): CommandMenuState {
  if (input.commandLoading) return { kind: "loading" };
  if (input.commandError) return { kind: "error" };
  return { kind: "results", groups: input.commandGroups, refreshing: input.commandRefreshing };
}

export function deriveTypeaheadDisplay(input: {
  composerMenu: ComposerMenuState;
  activeTrigger: ActiveTrigger | null;
  activeMentionQuery: string;
  activeSuggestions: readonly TypeaheadSuggestion[];
  orderedCommandSuggestions: readonly TypeaheadSuggestion[];
  attachmentGroup: MenuMentionGroup | null;
  composerMentionGroups: MentionResultsGroups;
  mentionGroups: MentionResultsGroups;
  /** The menu session's last results, while the search for the current query loads. */
  heldMentionGroups: MentionResultsGroups | null;
  mentionStatus: string;
  mentionRefreshing: boolean;
  commandGroups: CommandResultsGroups;
  commandStatus: string;
  commandRefreshing: boolean;
  showVoiceActionGroup: boolean;
}): DerivedTypeaheadDisplay {
  const { activeTrigger, activeMentionQuery } = input;
  const mentionLoading = input.mentionStatus === "loading";
  const mentionError = input.mentionStatus === "error";
  const commandLoading = input.commandStatus === "loading";
  const commandError = input.commandStatus === "error";

  const mentionMenuState = buildMentionMenuState({
    attachmentGroup: input.attachmentGroup,
    composerMentionGroups: input.composerMentionGroups,
    mentionGroups: input.mentionGroups,
    heldMentionGroups: input.heldMentionGroups,
    activeMentionQuery,
    mentionLoading,
    mentionError,
    mentionRefreshing: input.mentionRefreshing,
  });
  const commandMenuState = buildCommandMenuState({
    commandGroups: input.commandGroups,
    commandLoading,
    commandError,
    commandRefreshing: input.commandRefreshing,
  });

  const isCommandTriggerLiteral =
    activeTrigger?.kind === "command" &&
    !commandLoading &&
    !commandError &&
    input.orderedCommandSuggestions.length === 0;
  const isBareNonDefaultMentionTrigger =
    activeTrigger?.kind === "mention" &&
    activeTrigger.char !== DEFAULT_MENTION_TRIGGER &&
    activeMentionQuery.length === 0;
  const isUnmatchedMultiwordMention =
    activeTrigger?.kind === "mention" &&
    activeMentionQuery.includes(" ") &&
    input.mentionStatus === "ready" &&
    !input.mentionRefreshing &&
    input.activeSuggestions.length === 0;
  const isHiddenUntilMatch =
    input.composerMenu?.kind === "suggestions" &&
    input.composerMenu.revealOnMatch &&
    input.activeSuggestions.length === 0;

  const showTypeaheadMenu =
    !input.showVoiceActionGroup &&
    activeTrigger !== null &&
    !isCommandTriggerLiteral &&
    !isUnmatchedMultiwordMention &&
    !isHiddenUntilMatch &&
    !isBareNonDefaultMentionTrigger;

  const typeaheadMenuState: TypeaheadMenuState =
    activeTrigger?.kind === "command"
      ? { trigger: "command", char: activeTrigger.char, state: commandMenuState }
      : { trigger: "mention", state: mentionMenuState };

  return { isUnmatchedMultiwordMention, showTypeaheadMenu, typeaheadMenuState };
}
