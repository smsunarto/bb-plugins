// New thread and Settle for the open thread's header on a phone. bb folds
// every header action into the header's "…" thread menu at compact width, so
// on a phone they are rows of that menu, placed after bb's own "Open
// workspace in …" rows. bb sorts those ahead of every plugin's header actions,
// so `group` and `order` only order these two. At desktop width each `item`
// returns null and the header is bb's own.
import type { PluginThreadActionRegistration } from "@get-bb/plugin-sdk/app";
import { useIsCompactViewport } from "@bb-plugins/ui/hooks/use-compact-viewport";
import { canSettleThread, settleThread, useHasSidebarActions } from "./sidebar-actions-bridge";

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
          run: () => navigate.toCompose({ projectId: thread.projectId, focusPrompt: true }),
        }
      : null,
};

interface SettleData {
  compact: boolean;
  /** Whether a mounted inbox has published its settle; only it can advance. */
  inbox: boolean;
}

/**
 * Settles the open thread as its sidebar row does: archive, then open the next
 * thread on its shelf. Shown only while the inbox is mounted, for a thread it
 * can settle; a Captain (lib/long-lived), a settled thread, and a thread the
 * list does not know keep bb's own Archive row in the same menu.
 */
export const settleHeaderAction: PluginThreadActionRegistration<SettleData> = {
  id: "header-settle",
  title: "Settle",
  icon: "CircleCheck",
  group: HEADER_GROUP,
  order: 1,
  placement: "header",
  useData: () => ({ compact: useIsCompactViewport(), inbox: useHasSidebarActions() }),
  item: ({ thread, data }) =>
    data.compact && data.inbox && thread.archivedAt === null && canSettleThread(thread.id)
      ? { label: "Settle", icon: "CircleCheck", run: () => settleThread(thread.id) }
      : null,
};
