import { useMemo } from "react";
import type {
  PluginThreadAction,
  PluginThreadActionDataInput,
  PluginThreadActionItemInput,
} from "@get-bb/plugin-sdk/app";
import { NO_INPUT } from "./collapsed-storage.ts";
import { useCaptainMutation, useCaptainQuery, useIdSet } from "./rpc-hooks.ts";
import { useShelvedSidebar } from "./shelved-sidebar.ts";

/**
 * Hide and Unhide: a Captain's thread-menu action that moves it between the
 * sidebar's main Captains list and its Shelved group. Only the sidebar reads
 * the flag; the Captain's routines, crew, asks and banner never do. Only GTD
 * Sidebar draws that group, so the action shows only while GTD Sidebar is
 * installed and enabled (see shelved-sidebar.ts); elsewhere Hide would change
 * nothing seen.
 */

export const HIDE_TITLE = "Hide or unhide Captain";
export const HIDE_LABEL = "Hide";
export const UNHIDE_LABEL = "Unhide";
export const HIDE_ICON = "EyeOff";
export const UNHIDE_ICON = "Eye";

/** What every thread menu row reads: the live Captains, which are hidden, and the write. */
export type HideData = {
  captains: ReadonlySet<string>;
  hidden: ReadonlySet<string>;
  setHidden: (captainId: string, hidden: boolean) => Promise<unknown>;
};

/** Two shared reads, refreshed by a hide anywhere; nothing while the sidebar has no Shelved group. */
export function useHideData({ threadIds }: PluginThreadActionDataInput): HideData | null {
  // A menu opening adds its thread here, which retries a failed plugin-list read.
  const shelvedSidebar = useShelvedSidebar(threadIds.join(","));
  const captains = useIdSet(useCaptainQuery("captains", NO_INPUT).data?.ids);
  const hidden = useIdSet(useCaptainQuery("hiddenCaptains", NO_INPUT, shelvedSidebar).data?.ids);
  const { mutate } = useCaptainMutation("setHidden");
  return useMemo(
    () =>
      !shelvedSidebar || captains === null || hidden === null
        ? null
        : {
            captains,
            hidden,
            setHidden: (captainId: string, next: boolean) => mutate({ captainId, hidden: next }),
          },
    [shelvedSidebar, captains, hidden, mutate],
  );
}

/** Shown only on a live, unarchived Captain's own thread: Hide, or Unhide once hidden. */
export function hideItem({
  thread,
  data,
}: Pick<
  PluginThreadActionItemInput<HideData | null>,
  "thread" | "data"
>): PluginThreadAction | null {
  if (data === null || data === undefined) return null;
  if (!data.captains.has(thread.id) || thread.archivedAt !== null) return null;
  const hidden = data.hidden.has(thread.id);
  return {
    label: hidden ? UNHIDE_LABEL : HIDE_LABEL,
    icon: hidden ? UNHIDE_ICON : HIDE_ICON,
    run: () => data.setHidden(thread.id, !hidden).then(() => undefined),
  };
}
