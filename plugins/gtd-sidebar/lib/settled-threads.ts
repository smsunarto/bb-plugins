/**
 * What the Settled shelf shows: the user's own threads from a window over bb's
 * archive.
 *
 * Settling is bb's archive. The host's sidebar view reports archived threads
 * when asked for the `"archived"` lifecycle, newest archive first, one page at
 * a time. These functions decide which of those rows the shelf draws and when
 * an older page is worth asking for. They are pure so they can be tested
 * without a bb server.
 */
import type { PluginSidebarThread, PluginSidebarThreadsState } from "@get-bb/plugin-sdk/app";
import { unattendedShelf } from "./inbox-tree.ts";
import { lineageOf, type LineageLookup } from "./lineage.ts";
import { hasLongLivedOrigin } from "./long-lived.ts";

/** The threads the sidebar asks bb for: the open ones and its archive. */
export const SIDEBAR_LIFECYCLES = ["active", "archived"] as const;

/** The plugin id bb stamps on the threads its own automations start on a schedule. */
const AUTOMATIONS_PLUGIN_ID = "automations";

/**
 * How far back the Settled shelf reaches.
 *
 * A shelf that keeps everything ever archived is bb's archive with extra steps
 * — it grows without bound and buries the one thing the shelf is for: undoing
 * a settle you regret. A day covers "I filed that this morning" and keeps the
 * shelf readable.
 *
 * Nothing is unarchived when a thread ages out. It stops being drawn here and
 * stays exactly where it is, in bb's archived view.
 */
export const SETTLED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Whether an archive is recent enough to still be drawn on the shelf. */
export function isWithinSettledWindow(
  settledAt: number,
  now: number,
  windowMs: number = SETTLED_WINDOW_MS,
): boolean {
  // A stamp in the future — a clock that moved — is kept rather than hidden.
  // Losing a row the user just made would be the worse failure.
  return settledAt > now - windowMs;
}

/** How long one archive of a family may take to reach its last thread. */
const SAME_ARCHIVE_MS = 60 * 1000;

/**
 * Those of `under`, the threads below one archived at `archivedAt`, that went
 * with it. bb keeps no record of that, so their stamps decide: it stamps the
 * top thread first and the ones under it moments later, and skips any that were
 * archived before. One archived by hand (by another window, say) within the
 * minute after counts too.
 */
export function archivedTogether(
  archivedAt: number | null,
  under: readonly { id: string; archivedAt: number | null }[],
): readonly string[] {
  return under.flatMap((thread) => {
    if (archivedAt === null || thread.archivedAt === null) return [];
    const after = thread.archivedAt - archivedAt;
    return after >= 0 && after <= SAME_ARCHIVE_MS ? [thread.id] : [];
  });
}

/** Whether the list draws this thread: every active thread, and a settle inside the window. */
export function isShelvedThread(thread: PluginSidebarThread, now: number): boolean {
  if (!thread.isArchived) return true;
  return thread.archivedAt !== null && isWithinSettledWindow(thread.archivedAt, now);
}

/**
 * Whether a settled thread is the user's own work, which is what the shelf
 * shows.
 *
 * Two kinds are not. A Captain and everything under it, at any depth: the crew
 * report to the Captain, not to the user. And a family that started by itself,
 * which its root decides as it does for the active shelves: SlopCop's reviews,
 * threads the user put on Automation, and runs of bb's automations. A SlopCop
 * thread nested under the user's work is part of that work.
 *
 * Any other origin plugin only passed on a click, like the user's composer or
 * Source Control's Create PR, so its threads stay. So does a thread whose
 * root cannot be read, unless what can be read already names a Captain:
 * showing too much is a smaller mistake than losing a row the user settled.
 */
export function isOwnWork(
  thread: PluginSidebarThread,
  lineage: LineageLookup,
  captainIds: ReadonlySet<string>,
  automationIds: ReadonlySet<string>,
): boolean {
  const { ancestors, stoppedAt } = lineageOf(thread, lineage);
  const family = [thread, ...ancestors];
  if (family.some((member) => captainIds.has(member.id) || hasLongLivedOrigin(member))) {
    return false;
  }
  const root = family.at(-1)!;
  return (
    stoppedAt !== null ||
    (unattendedShelf(root, automationIds) === null && root.originPluginId !== AUTOMATIONS_PLUGIN_ID)
  );
}

/**
 * Whether the shelf should ask the host for the next, older archive page.
 *
 * bb hands the archive out newest first, so once one loaded archive falls
 * outside the window every later page is older still and nothing more is
 * fetched. A page already in flight or one that failed is left alone: the
 * host retries the failure on its own schedule, and a loop on top of it would
 * hammer the server.
 *
 * Pass every thread bb listed, the ones the shelf leaves out included: a page
 * of crew must still count as seen.
 */
export function needsOlderArchivePage(
  threads: readonly PluginSidebarThread[],
  archived: PluginSidebarThreadsState["experimental_archived"],
  now: number,
): boolean {
  if (archived === null || archived.status !== "ready") return false;
  if (!archived.hasNextPage || archived.isFetchingNextPage || archived.isFetchNextPageError) {
    return false;
  }
  return threads.every((thread) => !thread.isArchived || isShelvedThread(thread, now));
}
