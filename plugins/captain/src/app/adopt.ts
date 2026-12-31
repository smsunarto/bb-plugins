/**
 * Adopt into Captain: a thread-menu action that opens a dialog picking the
 * Captain, the task and the role, then calls the `adopt` RPC, which runs the
 * path `bb captain dispatch <task> --role <role> --thread <id>` runs. The dialog
 * itself, in `adopt-dialog.tsx`, loads apart from the menu rows here.
 */
import { useLayoutEffect, useMemo } from "react";
import type {
  PluginThreadAction,
  PluginThreadActionDataInput,
  PluginThreadActionItemInput,
} from "@get-bb/plugin-sdk/app";
import { createValueStore, NO_INPUT } from "./collapsed-storage.ts";
import { reconcileHeaders, useHeaderHintsKey } from "./header-hints.ts";
import { useCaptainKeyedQuery, useCaptainQuery, useIdSet } from "./rpc-hooks.ts";

export const ADOPT_LABEL = "Adopt into Captain…";
export const ADOPT_ICON = "UserRoundPlus";

/** What every thread menu row reads: the live Captains, and whose crew each shown thread is. */
export type AdoptData = {
  captains: ReadonlySet<string>;
  /** Thread id → the Captain it is crew of on a task; null, or absent while unread, otherwise. */
  crewOf: Readonly<Record<string, string | null>>;
  /** The `crewOf` read failed, so a missing thread is not one still being read. */
  crewFailed: boolean;
};

const NO_CREW: Readonly<Record<string, string | null>> = {};

/** One shared `captains` read, and one batched `crewOf` read over the rows on screen. */
export function useAdoptData({ threadIds }: PluginThreadActionDataInput): AdoptData | null {
  const captains = useIdSet(useCaptainQuery("captains", NO_INPUT).data?.ids);
  const crew = useCaptainKeyedQuery("crewOf", threadIds, captains !== null && captains.size > 0);
  const crewOf = crew.data ?? NO_CREW;
  const key = useHeaderHintsKey();
  useLayoutEffect(() => {
    if (captains) reconcileHeaders(key, captains, crewOf);
  }, [key, captains, crewOf]);
  const crewFailed = crew.error !== null;
  return useMemo(
    () => (captains === null ? null : { captains, crewOf, crewFailed }),
    [captains, crewOf, crewFailed],
  );
}

const disabledItem = (detail: string): PluginThreadAction => ({
  label: ADOPT_LABEL,
  detail,
  icon: ADOPT_ICON,
  disabled: true,
  run: () => {},
});

/**
 * Hidden while no Captain is live and for a Captain's own thread; disabled for
 * an archived thread, and for its parent Captain's crew on a task unless
 * another Captain is live to move it to. A Captain's child on no task, such as
 * one whose adopt stopped before the attach, stays enabled so the dialog can
 * finish it. Until a Captain's child is read, its item waits in place: a menu
 * item takes only text, so it says Loading rather than shimmers.
 */
export function adoptItem({
  thread,
  data,
}: Pick<
  PluginThreadActionItemInput<AdoptData | null>,
  "thread" | "data"
>): PluginThreadAction | null {
  if (!data || data.captains.size === 0 || data.captains.has(thread.id)) return null;
  const parent = thread.parentThreadId;
  const ofCaptain = parent !== null && data.captains.has(parent);
  if (ofCaptain && data.crewOf[thread.id] === undefined && !data.crewFailed)
    return disabledItem("Loading…");
  const crewOfParent = ofCaptain && data.crewOf[thread.id] === parent;
  if (crewOfParent && data.captains.size === 1) return disabledItem("Already a Captain's crew");
  if (thread.archivedAt !== null) return disabledItem("Archived");
  return {
    label: ADOPT_LABEL,
    ...(crewOfParent ? { detail: "Move to another Captain" } : {}),
    icon: ADOPT_ICON,
    run: () => openAdopt(thread.id),
  };
}

// The dialog outlives the menu that opened it, so it mounts in an app overlay
// that reads which thread to adopt from here. Each open gets its own key.
let opens = 0;
export const adoptRequest = createValueStore<{ threadId: string; opened: number } | null>(null);
let returnFocus: HTMLElement | null = null;
export const openAdopt = (threadId: string) => {
  const trigger = document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]');
  returnFocus = trigger instanceof HTMLElement ? trigger : null;
  adoptRequest.set({ threadId, opened: ++opens });
};
export const closeAdopt = () => {
  const target = returnFocus;
  returnFocus = null;
  adoptRequest.set(null);
  // After the dialog's own focus scope lets go on unmount.
  if (target) requestAnimationFrame(() => target.isConnected && target.focus());
};
