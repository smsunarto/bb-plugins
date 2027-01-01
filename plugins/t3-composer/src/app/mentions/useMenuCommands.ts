import {
  experimental_useComposerCommandSearch as useComposerCommandSearch,
  type PluginComposerApi,
} from "@get-bb/plugin-sdk/app";
import { useMemo, useState } from "react";
import { useChunk } from "../composer/useChunk";
import type { ActiveTrigger } from "./find-active-trigger";
import { isSearching } from "./trigger-sync";
import { useInlinePromptNames, withoutInlineCandidates } from "./useInlinePrompts";

const loadAntigravityCommands = () => import("./antigravity-commands");

export const isAntigravity = (composer: PluginComposerApi) =>
  composer.selection?.providerId === "acp-antigravity";

/** The commands and skills for the open `/` menu, and how far reading them has come. */
export function useMenuCommands(composer: PluginComposerApi, trigger: ActiveTrigger | null) {
  const search = useComposerCommandSearch();
  const inlinePrompts = useInlinePromptNames();
  const runsAntigravity = isAntigravity(composer);
  const antigravity = useChunk(loadAntigravityCommands, runsAntigravity);
  const isOpen = trigger?.kind === "command";
  const agyQuery = runsAntigravity && isOpen && trigger.char === "/" ? trigger.query : null;

  // What the commands are read for, and how that read last ended.
  const readFor = JSON.stringify([
    composer.scope,
    composer.selection?.projectId,
    composer.selection?.providerId,
    composer.selection?.environment,
  ]);
  const [lastRead, setLastRead] = useState({ of: "", answered: false });
  let read = lastRead;
  if (isOpen) {
    // bb reports `ready` during its first read too, when commands of its own match. Only a
    // skill or a plugin's command shows that the read has answered.
    const answered =
      search.status === "ready" &&
      (!search.refreshing ||
        search.groups.some(({ suggestions }) =>
          suggestions.some((item) => item.source === "skill" || item.pluginId),
        ));
    const isNews = read.of !== readFor || (answered && !read.answered);
    if (isNews && (answered || search.status === "error")) {
      read = { of: readFor, answered };
      setLastRead(read);
    }
  }
  const isOver = read.of === readFor;
  const isAnswered = isOver && read.answered;

  const matching = useMemo(
    () =>
      agyQuery === null
        ? search.groups
        : (antigravity.chunk?.antigravityCommands(search.groups, agyQuery, isOver) ?? []),
    [agyQuery, antigravity.chunk, search.groups, isOver],
  );
  // Until it is known which of the person's skills are inline prompts, those still load.
  const groups = useMemo(
    () => (inlinePrompts.names ? matching : withoutInlineCandidates(matching)),
    [matching, inlinePrompts.names],
  );
  const lacksSkills = groups !== matching;
  const isPartFailed =
    (agyQuery !== null && antigravity.isFailed) || (lacksSkills && inlinePrompts.isFailed);
  const isLoading =
    isSearching(search.status) ||
    (search.refreshing && !isAnswered) ||
    (agyQuery !== null && !antigravity.chunk && !antigravity.isFailed) ||
    (lacksSkills && !inlinePrompts.isFailed);

  return {
    search: search.search,
    groups,
    status: isPartFailed && !isLoading ? "error" : search.status,
    isLoading,
    isRefreshing: search.refreshing,
    /** Whether no more rows are to come. */
    isSettled: search.status === "error" || (isAnswered && !lacksSkills),
    inlinePromptNames: inlinePrompts.names,
    /** Reads what failed again, besides the search itself. */
    retryParts() {
      antigravity.retry();
      if (inlinePrompts.isFailed) void inlinePrompts.retry();
    },
  };
}
