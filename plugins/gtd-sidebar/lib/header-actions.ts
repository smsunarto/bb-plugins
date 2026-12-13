import { requestNewThread } from "./new-thread";
// New thread and Settle for the open thread's header on a phone. bb folds
// every header action into the header's "…" thread menu at compact width, so
// on a phone they are rows of that menu, placed after bb's own "Open
// workspace in …" rows. bb sorts those ahead of every plugin's header actions,
// so `group` and `order` only order these two. At desktop width each `item`
// returns null and the header is bb's own.
import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { useMemo } from "react";
import { settleThread, useSettleableThreads } from "./sidebar-actions-bridge";

const HEADER_GROUP = "gtd-sidebar";

/** Opens the New thread screen with the open thread's project selected. */
export const newThreadHeaderAction: PluginThreadActionRegistration<boolean> = {
  id: "header-new-thread",
  title: "New thread",
  icon: "Edit",
  group: HEADER_GROUP,
  order: 0,
  placement: "header",
  useData: () => useIsCompactViewport(),
  item: ({ thread, data: compact, navigate }) =>
    compact
      ? {
          label: "New thread",
          icon: "Edit",
          run: () =>
            requestNewThread(
              thread.projectId,
              () => navigate.toCompose({ projectId: thread.projectId, focusPrompt: true }),
              // The action row disappears with the menu.
              document.querySelector<HTMLElement>(
                'button[aria-label="Thread actions"][aria-haspopup="menu"]',
              ),
            ),
        }
      : null,
};

const NO_THREADS: ReadonlySet<string> = new Set();

/**
 * The header threads Settle shows for: on a phone, those the mounted inbox can
 * settle. The same set object comes back while its members are unchanged, so a
 * roster or viewport update that changes nothing republishes nothing.
 */
export function useSettleHeaderThreads({
  threadIds,
}: {
  threadIds: readonly string[];
}): ReadonlySet<string> {
  const compact = useIsCompactViewport();
  const settleable = useSettleableThreads();
  const eligible =
    compact && settleable !== null ? threadIds.filter((id) => settleable.has(id)) : [];
  const key = eligible.join("\n");
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- `key` is `eligible`'s value.
  return useMemo(() => (key === "" ? NO_THREADS : new Set(eligible)), [key]);
}

/**
 * Settles the open thread as its sidebar row does: archive, then open the next
 * thread on its shelf. Shown only while the inbox is mounted, for a thread it
 * can settle; a Captain (lib/long-lived), a settled thread, and a thread the
 * list does not know keep bb's own Archive row in the same menu.
 */
export const settleHeaderAction: PluginThreadActionRegistration<ReadonlySet<string>> = {
  id: "header-settle",
  title: "Settle",
  icon: "CircleCheck",
  group: HEADER_GROUP,
  order: 1,
  placement: "header",
  useData: useSettleHeaderThreads,
  item: ({ thread, data }) =>
    data.has(thread.id) && thread.archivedAt === null
      ? { label: "Settle", icon: "CircleCheck", run: () => settleThread(thread.id) }
      : null,
};
