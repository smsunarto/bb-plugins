import type { Editor } from "@tiptap/react";
import {
  findActiveTrigger,
  type ActiveTrigger,
  type TypeaheadTrigger,
} from "./mentions/find-active-trigger";
import type {
  CommandMenuState,
  MentionMenuState,
  MenuResults,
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

/** Whether a search has yet to answer. It is idle for a moment while it is asked again. */
export function isSearching(status: string): boolean {
  return status === "loading" || status === "idle";
}

/** The rows there are, and below them what is still loading or could not be read. */
function buildResults<Group>(
  groups: readonly Group[],
  { status, refreshing, loading }: { status: string; refreshing: boolean; loading: boolean },
): MenuResults<Group> | { kind: "loading" | "error" } {
  const retrying = status === "error" && refreshing;
  const rest = loading || retrying ? "loading" : status === "error" ? "error" : undefined;
  if (rest && groups.length === 0) return { kind: rest };
  return { kind: "results", groups, refreshing, rest };
}

function mentionMenuStateOf(input: TypeaheadInput): MentionMenuState {
  if (input.activeMentionQuery.length > 0) {
    return buildResults(input.mentionGroups, {
      status: input.mentionStatus,
      refreshing: input.mentionRefreshing,
      loading: isSearching(input.mentionStatus),
    });
  }
  if (input.mentionGroups.length === 0) return { kind: "hint" };
  return { kind: "results", groups: input.mentionGroups, refreshing: false };
}

interface TypeaheadInput {
  composerMenu: ComposerMenuState;
  activeTrigger: ActiveTrigger | null;
  activeMentionQuery: string;
  activeSuggestions: readonly TypeaheadSuggestion[];
  mentionGroups: MentionResultsGroups;
  mentionStatus: string;
  mentionRefreshing: boolean;
  commandGroups: CommandResultsGroups;
  commandStatus: string;
  /** Whether the commands are still being read for the first time, or again after a failure. */
  commandLoading: boolean;
  commandRefreshing: boolean;
  showVoiceActionGroup: boolean;
}

export function deriveTypeaheadDisplay(input: TypeaheadInput): DerivedTypeaheadDisplay {
  const { activeTrigger, activeMentionQuery } = input;
  const mentionMenuState = mentionMenuStateOf(input);
  const commandMenuState: CommandMenuState = buildResults(input.commandGroups, {
    status: input.commandStatus,
    refreshing: input.commandRefreshing,
    loading: input.commandLoading || isSearching(input.commandStatus),
  });

  const isCommandTriggerLiteral =
    activeTrigger?.kind === "command" &&
    commandMenuState.kind === "results" &&
    commandMenuState.groups.length === 0;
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
