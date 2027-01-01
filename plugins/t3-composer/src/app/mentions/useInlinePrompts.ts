import { useMemo } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  type ExperimentalComposerCommandSuggestion,
  type ExperimentalComposerCommandSuggestionGroup as Group,
} from "@get-bb/plugin-sdk/app";
import type { MentionTarget } from "../../core/mentions";
import {
  INLINE_PROMPT_PROVIDER_ID,
  T3_COMPOSER_PLUGIN_ID,
  inlinePromptsContract,
} from "../../contract/inline-prompts";

/**
 * Names of the user-tier skills marked `inline: true`, null until the server answers. After a
 * failed read `retry` asks again.
 */
export function useInlinePromptNames() {
  const { data, error, isFetching, refetch } = useRpcQuery({
    contract: inlinePromptsContract,
    method: "inlinePrompts",
    input: null,
  });
  const names = useMemo(() => (data ? new Set(data.names) : null), [data]);
  return { names, isFailed: !names && Boolean(error) && !isFetching, retry: refetch };
}

type SkillPick = Pick<ExperimentalComposerCommandSuggestion, "name" | "source" | "origin">;

/** Whether a command is of the kind an inline prompt is. */
function mayBeInlinePrompt({ source, origin }: Omit<SkillPick, "name">): boolean {
  return source === "skill" && origin === "user";
}

/** The groups without the skills that may be inline prompts, or `groups` itself when it has none. */
export function withoutInlineCandidates(groups: readonly Group[]): readonly Group[] {
  if (!groups.some(({ suggestions }) => suggestions.some(mayBeInlinePrompt))) return groups;
  return groups
    .map((group) => ({
      ...group,
      suggestions: group.suggestions.filter((item) => !mayBeInlinePrompt(item)),
    }))
    .filter(({ suggestions }) => suggestions.length > 0);
}

/**
 * The pill a `/` menu pick inserts when the skill is an inline prompt: a mention the server
 * resolves to the skill's body at send time. Null keeps the ordinary skill pill.
 */
export function inlinePromptMentionTarget(
  item: SkillPick,
  names: ReadonlySet<string> | null,
): Extract<MentionTarget, { kind: "plugin" }> | null {
  if (!mayBeInlinePrompt(item) || !names?.has(item.name)) return null;
  return {
    kind: "plugin",
    pluginId: T3_COMPOSER_PLUGIN_ID,
    provider: INLINE_PROMPT_PROVIDER_ID,
    id: item.name,
    icon: "Zap",
    label: item.name,
  };
}
