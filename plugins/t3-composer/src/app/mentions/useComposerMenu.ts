import {
  experimental_useComposerContributions as useComposerContributions,
  type ComposerAttachment,
  type ExperimentalComposerInput,
} from "@get-bb/plugin-sdk/app";
import { isNonImeKey } from "@bb-plugins/ui/lib/ime-keyboard";
import { useCallback, useEffect, useId, useInsertionEffect, useMemo, useState } from "react";
import { flushSync } from "react-dom";
import { commandMentionTarget, isBuiltinHandoff } from "../../core/mentions";
import { useComposerHandle, useEditorSession } from "../composer/composer-handle";
import { useLatest } from "../useLatest";
import {
  pillDismissedRangeEnd,
  type ActiveTrigger,
  type TypeaheadTrigger,
} from "./find-active-trigger";
import { insertPills, spaceAfter, type Pill } from "./insert-pills";
import { typeaheadOptionId } from "./MentionMenu";
import { deriveTypeaheadDisplay, type ComposerMenuState } from "./trigger-sync";
import { dismissedAt, TriggerTracker } from "./trigger-tracker";
import type { TypeaheadSuggestion } from "./typeahead-suggestions";
import { useHeldRows } from "./useHeldRows";
import { inlinePromptMentionTarget } from "./useInlinePrompts";
import { isAntigravity, useMenuCommands } from "./useMenuCommands";
import { useMenuMentions } from "./useMenuMentions";

type Triggers = Pick<ExperimentalComposerInput, "mentionTriggers" | "commandTriggers">;

function useTriggers({ mentionTriggers, commandTriggers }: Triggers) {
  return useMemo<TypeaheadTrigger[]>(
    () => [
      ...mentionTriggers.map((char) => ({ char, kind: "mention" as const })),
      ...commandTriggers.map((char) => ({ char, kind: "command" as const })),
    ],
    [commandTriggers, mentionTriggers],
  );
}

/**
 * The menu at the caret: the `/` and `@` suggestions, or a popup another plugin put there. Focus
 * stays in the editor while suggestions are open, so the editor names the highlighted row.
 */
export function useComposerMenu({
  attachments,
  isHidden,
  ...triggerChars
}: Triggers & {
  attachments: readonly ComposerAttachment[];
  /** Whether voice input has the composer. */
  isHidden: boolean;
}) {
  const composer = useComposerHandle();
  const session = useEditorSession();
  const triggers = useTriggers(triggerChars);
  const [menu, setMenu] = useState<ComposerMenuState>(null);
  const [tracker] = useState(() => new TriggerTracker(triggers, setMenu));
  const trigger = menu?.kind === "suggestions" ? menu.trigger : null;
  const commands = useMenuCommands(composer, trigger);
  const mentions = useMenuMentions(trigger, attachments);

  const searches = useLatest({ mention: mentions.search, command: commands.search });
  const show = useCallback(
    (next: ComposerMenuState) => {
      setMenu(next);
      const open = next?.kind === "suggestions" ? next.trigger : null;
      searches.current.mention(
        open?.kind === "mention" ? { text: open.query, trigger: open.char } : null,
      );
      // Antigravity's own commands are matched here, against the whole session list.
      const isMatchedHere = isAntigravity(composer) && open?.char === "/";
      searches.current.command(
        open?.kind === "command"
          ? { text: isMatchedHere ? "" : open.query, trigger: open.char }
          : null,
      );
    },
    [composer, searches],
  );
  useInsertionEffect(() => {
    tracker.connect(triggers, show);
    session.follow(tracker);
  }, [session, show, tracker, triggers]);

  const view = trigger ? JSON.stringify([trigger.char, trigger.from, trigger.query]) : "";
  const heldCommands = useHeldRows(trigger?.kind === "command" ? view : "", commands.groups, {
    holdOrder: true,
    settled: commands.isSettled,
  });
  // bb ranks mentions as each source answers, and shows the last query's until the first does.
  const heldMentions = useHeldRows(trigger?.kind === "mention" ? view : "", mentions.groups, {
    holdOrder: false,
    settled: mentions.isSettled,
  });
  const {
    rows,
    index: selectedIndex,
    setHighlight,
  } = trigger?.kind === "command" ? heldCommands : heldMentions;
  const {
    isUnmatchedMultiwordMention,
    showTypeaheadMenu: isSuggesting,
    typeaheadMenuState: state,
  } = deriveTypeaheadDisplay({
    composerMenu: menu,
    activeTrigger: trigger,
    activeMentionQuery: mentions.query,
    activeSuggestions: rows,
    mentionGroups: heldMentions.groups,
    mentionStatus: mentions.status,
    mentionRefreshing: mentions.isRefreshing,
    commandGroups: heldCommands.groups,
    commandStatus: commands.status,
    commandLoading: commands.isLoading,
    commandRefreshing: commands.isRefreshing,
    showVoiceActionGroup: isHidden,
  });
  useEffect(() => {
    if (isUnmatchedMultiwordMention) tracker.dismissUnmatched();
  }, [isUnmatchedMultiwordMention, tracker]);

  const contributions = useComposerContributions();
  const { popups } = contributions;
  const popup =
    menu?.kind === "plugin" ? (popups.find(({ key }) => key === menu.key) ?? null) : null;
  const isPopupOpen = menu?.kind === "plugin" && menu.open && popup !== null;
  const isOpen = isPopupOpen || isSuggesting;

  const dismiss = useCallback(
    (restoreFocus = false) => {
      tracker.dismiss();
      const { editor } = session;
      if (restoreFocus && editor && !editor.isFocused) editor.commands.focus();
    },
    [session, tracker],
  );

  /** Escape shuts the menu, and Enter in a popup's own field belongs to the popup. */
  function handleKeyDown(event: KeyboardEvent): boolean {
    if (!isOpen || event.defaultPrevented) return false;
    if (isNonImeKey(event, "Escape")) {
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
      return true;
    }
    if (isPopupOpen && isNonImeKey(event, "Enter") && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  /** The pill `item` puts in for `open`, or null when it answers another menu's search. */
  function pillFor(item: TypeaheadSuggestion, open: ActiveTrigger): Pill | null {
    if (item.kind === "command") {
      if (open.kind !== "command") return null;
      // An inline prompt's text must not read as a command: a leading `/name` would still make
      // Claude load the skill, sending the prompt twice.
      const inlinePrompt = inlinePromptMentionTarget(item, commands.inlinePromptNames);
      return inlinePrompt
        ? { mention: inlinePrompt, serializedText: `@${item.name}` }
        : {
            mention: commandMentionTarget(item, open.char),
            serializedText: `${open.char}${item.name}`,
          };
    }
    if (open.kind !== "mention") return null;
    const text = item.text.trim();
    return {
      mention: item.mention,
      serializedText: text.startsWith(open.char) ? text : `${open.char}${text}`,
    };
  }

  /** Puts a suggestion in place of the text that found it. */
  function apply(item: TypeaheadSuggestion) {
    const { editor } = session;
    const pill = trigger && pillFor(item, trigger);
    if (!editor || !pill) return;
    const { from, to } = trigger;
    const { mention } = pill;
    // bb reads what follows its `/handoff` as it stands.
    const isHandoff = mention.kind === "command" && isBuiltinHandoff(mention, mention.trigger);
    const trailingText = isHandoff ? "" : spaceAfter(editor.state.doc, to);
    insertPills(session, tracker, editor, {
      range: { from, to },
      pills: [pill],
      trailingText,
      dismissed: dismissedAt(from, pillDismissedRangeEnd({ triggerPosition: from, trailingText })),
    });
  }

  const latestRetry = useLatest(commands.retryParts);
  // bb reads again when a search starts over, which takes a render without one.
  const retry = useCallback(() => {
    latestRetry.current();
    flushSync(() => {
      searches.current.mention(null);
      searches.current.command(null);
    });
    tracker.set(tracker.menu);
  }, [latestRetry, searches, tracker]);

  const listboxId = useId();
  const hasRows =
    isSuggesting && menu?.kind !== "plugin" && state.state.kind === "results" && rows.length > 0;

  return {
    tracker,
    triggers,
    contributions,
    /** The plugin's popup in the menu's place, if one is or was open there. */
    popup,
    popups,
    trigger,
    isOpen,
    isSuggesting,
    /** Whether the open `/` menu has no command to pick yet. */
    isLoadingCommands: state.trigger === "command" && state.state.kind === "loading",
    state,
    rows,
    selectedIndex,
    setHighlight,
    listboxId,
    hasRows,
    activeOptionId:
      hasRows && selectedIndex >= 0 ? typeaheadOptionId(listboxId, selectedIndex) : null,
    apply,
    dismiss,
    retry,
    handleKeyDown,
  };
}
export type ComposerMenu = ReturnType<typeof useComposerMenu>;
