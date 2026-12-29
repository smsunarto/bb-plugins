/**
 * The thread header's button into Source Control, labelled with the Change's status.
 */
import {
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type PluginThreadAction,
  type PluginThreadActionDataInput,
  type PluginThreadActionItemInput,
} from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import type { CheckoutChange } from "../core/change.ts";
import { forgeState, hasWork, headerLabel, summarize } from "../core/status.ts";
import { sourceControlContract } from "../contract/rpc.ts";

/** The thread's Source Control tab, as `openTab` names it. */
export const SOURCE_CONTROL_TAB = {
  id: "changes",
  context: { kind: "thread" },
  availability: "fixed",
} as const;

/** What the button does: its label until the checkout is read, and the line under its status in a menu. */
export const HEADER_LABEL = "View in Source Control";

/**
 * A header's answer for one thread: null for a thread with no checkout, which
 * gets no button. `status` is the Change in a few words ("#482 · 2 checks
 * running"), or null while the checkout has not been read.
 */
export type HeaderAnswer = { status: string | null } | null;
type HeaderAnswers = Readonly<Record<string, HeaderAnswer>>;

/**
 * The last answer for each thread a header has shown. bb publishes a newly
 * opened header's id to `useData` about 32 ms after the switch; until then
 * `item` answers from here, so a thread seen before keeps its action through
 * the switch instead of losing it for a frame and making bb draw the header
 * twice. Only `useData`'s reads write it; it never causes one.
 */
const lastKnown = new Map<string, HeaderAnswer>();

function statusOf(row: CheckoutChange): string | null {
  const summary = summarize(row);
  if (!summary) return null;
  // With no work here, only GitHub can say whether the branch merged or never began.
  const unread = forgeState(row.key, row.forge).state === "unread";
  return unread && !hasWork(summary) ? null : headerLabel(summary);
}

/** Each header's thread: its checkout's status, if it has one. Loads only ids not loaded yet. */
export function useHeaderActionData({
  threadIds,
  experimental_threads: threads,
}: PluginThreadActionDataInput): HeaderAnswers {
  const query = useRpcKeyedQuery({
    contract: sourceControlContract,
    method: "changeForThread",
    keys: threadIds,
    enabled: threadIds.length > 0,
  });
  const data = query.data;
  return useMemo(() => {
    const answers: Record<string, HeaderAnswer> = {};
    // bb is making these a checkout, so the button is there before its first read. One already
    // there may be a project's own folder the thread did nothing in, which gets no button.
    for (const { id, environment } of threads)
      if (environment?.status === "creating" || environment?.status === "provisioning")
        lastKnown.set(id, { status: null });
    for (const threadId of threadIds) {
      const row = data?.[threadId];
      // A read not in yet says nothing; the last answer stands until it is.
      if (row === undefined || row.state === "pending") continue;
      const answer = row.state === "checkout" ? { status: statusOf(row) } : null;
      answers[threadId] = answer;
      lastKnown.set(threadId, answer);
    }
    return answers;
  }, [threadIds, threads, data]);
}

/**
 * The longest label the header button takes. bb sizes the button to its label
 * and clips nothing, so a long base ref ("#482 · Conflicts with release/…")
 * would push the header's other controls off screen.
 */
export const HEADER_LABEL_MAX = 32;

/** `status` cut to `HEADER_LABEL_MAX` characters, ending in "…" when cut. The state word leads, so it survives. */
function headerButtonLabel(status: string): string {
  const characters = Array.from(status);
  if (characters.length <= HEADER_LABEL_MAX) return status;
  return `${characters
    .slice(0, HEADER_LABEL_MAX - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * bb draws a header action as its icon and label, so the label is the status;
 * `detail` is the button's tooltip and, at compact width where the action is a
 * menu row, its second line. It says what the button does, and the whole
 * status when the label had to be cut.
 */
export function headerActionItem({
  thread,
  data,
  panel,
}: PluginThreadActionItemInput<HeaderAnswers>): PluginThreadAction | null {
  const fresh = data?.[thread.id];
  const answer = fresh === undefined ? lastKnown.get(thread.id) : fresh;
  if (!answer) return null;
  const label = answer.status === null ? HEADER_LABEL : headerButtonLabel(answer.status);
  return {
    ...(answer.status === null
      ? { label }
      : {
          label,
          detail: label === answer.status ? HEADER_LABEL : `${HEADER_LABEL}: ${answer.status}`,
        }),
    icon: "GitBranch",
    // A second click closes the side panel while the tab is the one showing.
    run: () => {
      panel.toggleTab({ tab: SOURCE_CONTROL_TAB });
    },
  };
}
