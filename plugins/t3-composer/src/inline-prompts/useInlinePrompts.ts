import { useCallback, useMemo } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useRpc,
  type ExperimentalComposerCommandSuggestion,
} from "@get-bb/plugin-sdk/app";
import type { MentionTarget } from "../editor/composer-mentions";
import {
  INLINE_PROMPT_PROVIDER_ID,
  T3_COMPOSER_PLUGIN_ID,
  inlinePromptsContract,
} from "./contract";

const READ_LIMIT_MS = 10_000;

/**
 * Names of the user-tier skills marked `inline: true`, null until the server answers. `read` asks
 * the server at once and rejects when it cannot answer in time.
 */
export function useInlinePromptNames() {
  const rpc = useRpc<typeof inlinePromptsContract>();
  const query = useRpcQuery({
    contract: inlinePromptsContract,
    method: "inlinePrompts",
    input: null,
  });
  const names = query.data?.names;
  const read = useCallback(async (): Promise<ReadonlySet<string>> => {
    const limit = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("The read took too long.")), READ_LIMIT_MS);
    });
    return new Set((await Promise.race([rpc.call("inlinePrompts", null), limit])).names);
  }, [rpc]);
  return { names: useMemo(() => (names ? new Set(names) : null), [names]), read };
}

type SkillPick = Pick<ExperimentalComposerCommandSuggestion, "name" | "source" | "origin">;

/** Whether a pick is of the kind an inline prompt is. */
export function mayBeInlinePrompt({ source, origin }: Omit<SkillPick, "name">): boolean {
  return source === "skill" && origin === "user";
}

/**
 * The pill a `/` menu pick inserts when the skill is an inline prompt: a mention the server
 * resolves to the skill's body at send time. Null keeps the ordinary skill pill.
 */
export function inlinePromptMentionTarget(
  item: SkillPick,
  names: ReadonlySet<string>,
): Extract<MentionTarget, { kind: "plugin" }> | null {
  if (!mayBeInlinePrompt(item) || !names.has(item.name)) return null;
  return {
    kind: "plugin",
    pluginId: T3_COMPOSER_PLUGIN_ID,
    provider: INLINE_PROMPT_PROVIDER_ID,
    id: item.name,
    icon: "Zap",
    label: item.name,
  };
}
