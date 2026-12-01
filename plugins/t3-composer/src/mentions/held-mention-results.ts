import { useState } from "react";
import type { ExperimentalComposerMentionSearch } from "@get-bb/plugin-sdk/app";
import type { ActiveTrigger } from "./find-active-trigger";

type MentionGroups = ExperimentalComposerMentionSearch["groups"];

/**
 * One open typeahead menu: the trigger's kind, character and start. Typing the query moves only
 * the trigger's end, so the session lasts until the menu closes or another trigger opens.
 */
export function typeaheadSessionKey(trigger: ActiveTrigger | null): string | null {
  return trigger ? `${trigger.kind}:${trigger.char}:${trigger.from}` : null;
}

/**
 * What this menu session last showed, while BB searches for the newer query.
 *
 * BB reports `loading` with no groups whenever none of its sources has a match for the new
 * query yet, such as while the path search runs. Showing "Searching…" there collapsed the menu
 * to one row on most keystrokes and grew it back when results landed. Null when the search is
 * not loading or this session has no settled results yet. Empty groups are held too, so "No
 * matching mentions" does not flash back to an older query's rows.
 */
export function useHeldMentionGroups(
  sessionKey: string | null,
  search: Pick<ExperimentalComposerMentionSearch, "status" | "groups">,
): MentionGroups | null {
  const [settled, setSettled] = useState<SettledGroups | null>(null);
  // A closed menu forgets its rows, so one reopened at the same place starts from "Searching…".
  if (sessionKey === null && settled !== null) setSettled(null);
  if (sessionKey !== null && search.status === "ready") {
    // BB builds new groups on each of its renders; keyed by content, this updates only when the
    // results change.
    const signature = groupsSignature(search.groups);
    if (settled?.key !== sessionKey || settled.signature !== signature) {
      setSettled({ key: sessionKey, signature, groups: search.groups });
    }
  }
  if (sessionKey === null || search.status !== "loading") return null;
  return settled?.key === sessionKey ? settled.groups : null;
}

interface SettledGroups {
  key: string;
  signature: string;
  groups: MentionGroups;
}

function groupsSignature(groups: MentionGroups): string {
  return JSON.stringify(
    groups.map((group) => [group.key, group.label, ...group.suggestions.map((item) => item.key)]),
  );
}
