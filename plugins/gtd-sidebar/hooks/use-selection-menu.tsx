import type { ComponentProps } from "react";
import {
  experimental_Icon as RegistryIcon,
  experimental_useThreadRequests as useThreadRequests,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { Icon } from "../components/hugeicon";
import { findThreadAction, type ThreadActionPlan } from "../components/inbox/thread-actions";
import type { MenuRow } from "../components/inbox/thread-menu-actions";
import { snoozeUntilTomorrow } from "../lib/lifecycle";
import { archiveCascades } from "../lib/optimistic-settles";
import { handOffRowFocus } from "../lib/row-focus";
import {
  deleteAll,
  describeFailed,
  forEachThread,
  settleAll,
  threadCount,
  type LeftAlone,
} from "../lib/selection-actions";
import { rosterFamilies } from "../lib/thread-family";
import type { ThreadSelection } from "../lib/thread-selection";
import type { LifecycleApi } from "./use-lifecycle";

/** A selected row: its thread, and the GTD moves its own menu leads with. */
export interface SelectedRow {
  thread: PluginSidebarThread;
  plan: ThreadActionPlan;
}

/** The one menu for every selected thread. */
export interface SelectionMenu {
  heading: string;
  /** Says how many of them a folded group hides. */
  detail: string | undefined;
  groups: MenuRow[][];
}

const registryIcon = (name: ComponentProps<typeof RegistryIcon>["name"]) => (
  <RegistryIcon name={name} aria-hidden className="size-full" />
);

const byThread = (rows: readonly SelectedRow[]) => rows.map(({ thread }) => thread.id);

/** An archived subthread of a selected thread that isn't selected itself. */
const isArchivedUnder =
  (selected: ReadonlySet<string>) =>
  ({ id, isArchived, parentThreadId }: PluginSidebarThread) =>
    isArchived && parentThreadId !== null && selected.has(parentThreadId) && !selected.has(id);

/**
 * Builds the menu for the selected rows. A move shows when every row's own
 * menu has it, so a Captain keeps the rest from settling only with its reason
 * on the row, and a move that fits part of the selection isn't offered.
 *
 * The list's shared menu draws it, not bb's own bulk menu
 * (`experimental_bulkThreads`): that one has no Settle or Snooze, archives
 * Captains, and doesn't say which threads failed.
 *
 * Settle and Delete are bb's own flows for several threads: one question, one
 * Undo. Threads an action changed leave the selection; those it failed for
 * stay in it, named in one message.
 */
export function useSelectionMenu({
  selection,
  threads,
  lifecycle,
  prepareSettle,
  unsettle,
}: {
  selection: ThreadSelection | null;
  /** The list's threads, for what a parent takes along. */
  threads: readonly PluginSidebarThread[];
  lifecycle: LifecycleApi;
  /** Moves the user on from a thread about to settle; answers with those that may. */
  prepareSettle: (threadIds: readonly string[]) => readonly string[];
  unsettle: (threadId: string) => Promise<boolean>;
}): (rows: readonly SelectedRow[], hidden: number) => SelectionMenu {
  const sdk = useSdk();
  const requests = useThreadRequests();

  return (rows, hidden) => {
    const ids = byThread(rows);
    const selected = new Set(ids);
    const titles = new Map(rows.map(({ thread }) => [thread.id, thread.displayTitle]));
    /**
     * The threads that come along although they aren't selected, or null when
     * the list has none. It has no hidden ones, so its count is only the least.
     */
    const subthreads = (familyOf: (id: string) => readonly string[]) => {
      const count = new Set(ids.flatMap(familyOf).filter((id) => !selected.has(id))).size;
      if (count === 0) return null;
      return `at least ${count === 1 ? "1 subthread" : `${count} subthreads`}`;
    };
    const familyOf = rosterFamilies(threads);
    // Snooze, Wake and Delete take each thread's whole family.
    const family = subthreads(familyOf);
    const withFamily = (label: string) => ({
      label,
      detail: family === null ? undefined : `And ${family}`,
    });

    const row = (
      item: Omit<MenuRow, "run">,
      action: () => Promise<LeftAlone>,
      failure: (what: string) => string,
    ): MenuRow => ({
      ...item,
      run: () =>
        void selection?.run(ids, async () => {
          const { kept, failed, error } = await action();
          if (failed.length > 0) {
            const reason =
              error instanceof Error && error.message !== "" ? error.message : undefined;
            const { what, description } = describeFailed(
              failed.map((id) => titles.get(id)!),
              reason,
            );
            toast.error(failure(what), { description });
          }
          return kept;
        }),
    });

    const moves: MenuRow[] = [];
    const move = (
      id: ThreadActionPlan[number]["id"],
      describe: (
        label: string,
        labels: readonly string[],
      ) => { label: string; detail?: string | undefined },
      action: () => Promise<LeftAlone>,
      failure: (what: string) => string,
    ) => {
      const own = rows.map(({ plan }) => findThreadAction(plan, id));
      const first = own[0];
      if (first === undefined || own.includes(undefined)) return;
      const disabledReason = own.find((entry) => entry?.disabledReason)?.disabledReason;
      const { label, detail } = describe(
        first.label,
        own.map((entry) => entry!.label),
      );
      moves.push(
        row(
          {
            key: `selection/${id}`,
            label,
            icon: <Icon name={first.icon} className="size-full" />,
            ...(disabledReason === undefined
              ? detail === undefined
                ? {}
                : { detail }
              : { disabled: true, detail: disabledReason }),
          },
          action,
          failure,
        ),
      );
    };

    move(
      "settle",
      (label) => {
        const cascade = subthreads(archiveCascades(threads));
        return {
          label: `${label} ${threadCount(ids.length)}`,
          // Settle is bb's Archive; bb's own menu has it under that name.
          detail: cascade === null ? "Archives them" : `Archives them and ${cascade}`,
        };
      },
      () =>
        settleAll(sdk.threads, ids, async () => {
          const eligible = prepareSettle(ids);
          if (eligible.length > 0) await requests.requestArchive(eligible);
        }),
      (what) => `Couldn’t settle ${what}`,
    );
    move(
      "snooze-tomorrow",
      withFamily,
      async () => {
        const families = new Map(ids.map((id) => [id, familyOf(id)]));
        // A selected parent's snooze covers its selected children.
        const covered = new Set([...families.values()].flatMap((family) => family.slice(1)));
        const roots = ids.filter((id) => !covered.has(id));
        handOffRowFocus(document, ids.at(-1)!);
        const { failed, error } = await lifecycle.snoozeSeveral(
          roots,
          snoozeUntilTomorrow(new Date()),
        );
        const still = new Set(failed.flatMap((id) => families.get(id)!));
        return { kept: ids.filter((id) => still.has(id)), failed, error };
      },
      (what) => `Couldn’t snooze ${what}`,
    );
    move(
      "wake-now",
      withFamily,
      () => {
        handOffRowFocus(document, ids.at(-1)!);
        return forEachThread(ids, lifecycle.tryUnsnooze);
      },
      (what) => `Couldn’t wake ${what}`,
    );
    move(
      "unsettle",
      (label, labels) => ({
        label: `${label} ${threadCount(ids.length)}`,
        // Un-settle takes one thread; Unarchive, on the Archived shelf, its family.
        detail:
          labels.includes("Unarchive") && threads.some(isArchivedUnder(selected))
            ? "And subthreads archived with them"
            : undefined,
      }),
      async () => {
        handOffRowFocus(document, ids.at(-1)!);
        const kept: string[] = [];
        for (const id of ids) if (!(await unsettle(id))) kept.push(id);
        // The settle owner names each one that stayed (pending-archives.tsx).
        return { kept, failed: [] };
      },
      (what) => `Couldn’t restore ${what}`,
    );

    const isPinned = ({ thread }: SelectedRow) => thread.pinnedAt !== null;
    const allPinned = rows.every(isPinned);
    const anyUnread = rows.some(({ thread }) => thread.isUnread);
    // Each choice is bb's own for several threads: one state for all of them.
    const states = [
      allPinned
        ? row(
            { key: "selection/pin", label: "Unpin", icon: registryIcon("PinOff") },
            () => forEachThread(ids, (threadId) => sdk.threads.unpin({ threadId })),
            (what) => `Couldn’t unpin ${what}`,
          )
        : row(
            { key: "selection/pin", label: "Pin", icon: registryIcon("Pin") },
            // bb puts a new pin first, so the last goes first to keep their order.
            () =>
              forEachThread(
                byThread(rows.filter((entry) => !isPinned(entry))).reverse(),
                (threadId) => sdk.threads.pin({ threadId }),
                "in turn",
              ),
            (what) => `Couldn’t pin ${what}`,
          ),
      anyUnread
        ? row(
            { key: "selection/read", label: "Mark read", icon: registryIcon("MailOpen") },
            () => forEachThread(ids, (threadId) => sdk.threads.markRead({ threadId })),
            (what) => `Couldn’t mark ${what} read`,
          )
        : row(
            { key: "selection/read", label: "Mark unread", icon: registryIcon("Mail") },
            () => forEachThread(ids, (threadId) => sdk.threads.markUnread({ threadId })),
            (what) => `Couldn’t mark ${what} unread`,
          ),
    ];
    const remove = row(
      {
        key: "selection/delete",
        label: `Delete ${threadCount(ids.length)}`,
        // bb deletes the whole tree, and its dialog counts only the threads it shows.
        detail: `And ${family ?? "any hidden subthreads"}`,
        icon: registryIcon("Trash2"),
        destructive: true,
      },
      () => deleteAll(sdk.threads, ids, () => requests.requestDelete(ids)),
      (what) => `Couldn’t delete ${what}`,
    );
    const clear: MenuRow = {
      key: "selection/clear",
      label: "Clear selection",
      icon: <Icon name="X" className="size-full" />,
      run: () => selection?.clear(),
    };
    return {
      heading: `${threadCount(ids.length)} selected`,
      detail: hidden === 0 ? undefined : `${hidden} in a folded group`,
      groups: [...(moves.length === 0 ? [] : [moves]), states, [remove], [clear]],
    };
  };
}
