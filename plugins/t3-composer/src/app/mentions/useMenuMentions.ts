import {
  experimental_useComposerMentionSearch as useComposerMentionSearch,
  type ComposerAttachment,
} from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import type { ActiveTrigger } from "./find-active-trigger";
import { DEFAULT_MENTION_TRIGGER } from "./trigger-sync";
import { attachmentMentionGroup } from "./typeahead-suggestions";

/** The files, threads and plugin items for the open `@` menu, the draft's own attachments first. */
export function useMenuMentions(
  trigger: ActiveTrigger | null,
  attachments: readonly ComposerAttachment[],
) {
  const { search, groups: found, status, refreshing } = useComposerMentionSearch();
  const query = trigger?.kind === "mention" ? trigger.query.trim() : "";
  const listsAttachments = trigger?.kind === "mention" && trigger.char === DEFAULT_MENTION_TRIGGER;
  const groups = useMemo(() => {
    const attached = listsAttachments ? attachmentMentionGroup(attachments, query) : null;
    return attached === null ? found : [attached, ...found];
  }, [attachments, found, listsAttachments, query]);
  return {
    search,
    query,
    groups,
    status,
    isRefreshing: refreshing,
    isSettled: status === "error" || (status === "ready" && !refreshing),
  };
}
