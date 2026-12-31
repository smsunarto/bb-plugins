import type {
  ComposerAttachment,
  ExperimentalComposerCommandSuggestion,
  ExperimentalComposerCommandSuggestionGroup,
  ExperimentalComposerCommandTrigger,
  ExperimentalComposerMentionSuggestion,
} from "@get-bb/plugin-sdk/app";
import { isImageAttachment } from "../../core/attachments";
import type { MentionTarget } from "../../core/mentions";

export interface AttachmentMentionSuggestion {
  kind: "attachment";
  key: string;
  text: string;
  mention: Extract<MentionTarget, { kind: "attachment" }>;
}

export type MenuMentionSuggestion =
  | ExperimentalComposerMentionSuggestion
  | AttachmentMentionSuggestion;

export interface MenuMentionGroup {
  key: string;
  label: string;
  suggestions: readonly MenuMentionSuggestion[];
}

export type TypeaheadSuggestion = MenuMentionSuggestion | ExperimentalComposerCommandSuggestion;

export interface MenuResults<Group> {
  kind: "results";
  groups: readonly Group[];
  refreshing: boolean;
  /** What stands below the rows while they are not all there. */
  rest?: "loading" | "error";
}

export type MentionMenuState =
  | { kind: "hint" }
  | { kind: "loading" }
  | { kind: "error" }
  | MenuResults<MenuMentionGroup>;

export type CommandMenuState =
  | { kind: "loading" }
  | { kind: "error" }
  | MenuResults<ExperimentalComposerCommandSuggestionGroup>;

export type TypeaheadMenuState =
  | { trigger: "mention"; state: MentionMenuState }
  | {
      trigger: "command";
      char: ExperimentalComposerCommandTrigger;
      state: CommandMenuState;
    };

function normalizeTerm(term: string): string {
  return term.trim().toLowerCase();
}

function attachmentMatchRank(name: string, query: string): number {
  const normalizedName = normalizeTerm(name);
  if (query.length === 0 || normalizedName === query) return 0;
  return normalizedName.startsWith(query) ? 1 : 2;
}

export function attachmentMentionGroup(
  attachments: readonly ComposerAttachment[],
  query: string,
): MenuMentionGroup | null {
  const normalizedQuery = normalizeTerm(query);
  const suggestions = attachments
    .filter(
      (attachment) =>
        !isImageAttachment(attachment) && attachment.name.toLowerCase().includes(normalizedQuery),
    )
    .map((attachment, index) => ({
      index,
      rank: attachmentMatchRank(attachment.name, normalizedQuery),
      suggestion: {
        kind: "attachment",
        key: JSON.stringify(["attachment", attachment.path]),
        text: attachment.name,
        mention: {
          kind: "attachment",
          path: attachment.path,
          label: attachment.name,
        },
      } satisfies AttachmentMentionSuggestion,
    }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(({ suggestion }) => suggestion);
  return suggestions.length === 0
    ? null
    : { key: "attachments", label: "Attachments", suggestions };
}

function commandSuggestionKey(item: ExperimentalComposerCommandSuggestion): string {
  return JSON.stringify([item.kind, item.source, item.origin, item.pluginId ?? null, item.name]);
}

export function typeaheadSuggestionKey(item: TypeaheadSuggestion): string {
  return item.kind === "command" ? commandSuggestionKey(item) : item.key;
}

/** The DOM id of a typeahead row, for the editor's `aria-activedescendant`. */
export function typeaheadOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

export function typeaheadResultsLength(state: TypeaheadMenuState): number {
  return state.state.kind === "results"
    ? state.state.groups.reduce((count, group) => count + group.suggestions.length, 0)
    : 0;
}

/** What a screen reader hears as the menu's state changes; the composer keeps the live region. */
export function typeaheadAnnouncement(state: TypeaheadMenuState): string {
  const resultsLength = typeaheadResultsLength(state);
  const inner = state.state;
  const noun = state.trigger === "command" ? "command" : "mention";
  if (inner.kind === "loading") return `Searching ${noun}s`;
  if (inner.kind === "error") return `Failed to load ${noun}s`;
  if (inner.kind !== "results") return "";
  if (inner.rest === "loading") return `Searching ${noun}s`;
  if (inner.rest === "error") return `${resultsLength} ${noun}s. Failed to load the rest`;
  if (resultsLength === 0) return `No ${noun}s found`;
  return `${resultsLength} ${resultsLength === 1 ? noun : `${noun}s`}`;
}
