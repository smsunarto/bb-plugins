/**
 * Settles drawn from the click.
 *
 * A settle sends bb's archive request at once, one request per click, and
 * draws its threads as settled while it is on its way. bb answers with the
 * threads it archived; the draw then holds until bb's list stops showing the
 * root as active, which is when bb's own Settled row takes over. A failed
 * request ends the settle, so the row draws as bb lists it again.
 *
 * An un-settle of a drawn row (or the toast's Undo) restores it the same way:
 * drawn active from the click, its unarchive sent once bb's list shows the
 * archive (an unarchive sent earlier would race it), and held until bb lists
 * the root as active again.
 *
 * Every state change is an answer from bb or a change to its list; nothing
 * here waits on a clock.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type Listing = ReadonlyMap<string, PluginSidebarThread>;

export function listThreads(threads: readonly PluginSidebarThread[]): Listing {
  return new Map(threads.map((thread) => [thread.id, thread]));
}

function isActive(thread: PluginSidebarThread | undefined): boolean {
  return thread !== undefined && !thread.isArchived;
}

/** The ids a thread's archive reaches from it, as bb's server walks them. */
function dependentLinks(thread: PluginSidebarThread): (string | null)[] {
  return [
    thread.parentThreadId,
    thread.lifecycleOwnerThreadId,
    thread.isHidden ? thread.sourceThreadId : null,
  ];
}

export interface ArchiveCascade {
  /** Listed, visible, active threads bb's archive of the root takes with it. */
  ids: readonly string[];
  /**
   * An active thread links to one the list does not hold (an archive page not
   * loaded yet), so the cascade may reach further than the list shows.
   */
  unsure: boolean;
}

/**
 * The threads bb's archive of `rootId` cascades to, walked as bb's server
 * does: children, lifecycle-owned dependents and hidden threads sourced from
 * it, through archived and hidden intermediates; only visible, unarchived
 * ones count.
 */
export function archiveCascade(
  threads: readonly PluginSidebarThread[],
  rootId: string,
): ArchiveCascade {
  const { dependents, unsure } = indexDependents(threads);
  const seen = new Set<string>([rootId]);
  const ids: string[] = [];
  // A Set visits entries added while it is iterated, so this walks the graph.
  for (const id of seen) {
    for (const dependent of dependents.get(id) ?? []) {
      if (seen.has(dependent.id)) continue;
      seen.add(dependent.id);
      if (isActive(dependent) && !dependent.isHidden) ids.push(dependent.id);
    }
  }
  return { ids, unsure };
}

/** Each listed thread's dependents, and whether an active one links past the list. */
function indexDependents(threads: readonly PluginSidebarThread[]): {
  dependents: Map<string, PluginSidebarThread[]>;
  unsure: boolean;
} {
  const listed = new Set(threads.map((thread) => thread.id));
  const dependents = new Map<string, PluginSidebarThread[]>();
  let unsure = false;
  for (const thread of threads) {
    const counts = isActive(thread) && !thread.isHidden;
    for (const link of dependentLinks(thread)) {
      if (link === null || link === thread.id) continue;
      if (!listed.has(link)) {
        unsure ||= counts;
        continue;
      }
      const list = dependents.get(link) ?? [];
      list.push(thread);
      dependents.set(link, list);
    }
  }
  return { dependents, unsure };
}

/**
 * Whether bb's Archive may ask before archiving `rootId`: it asks about a
 * cascade when "confirm before archiving" (`confirms`) is on, and the plugin
 * treats an unknown setting or an unsure cascade as on.
 */
export function archiveAsksFirst(
  threads: readonly PluginSidebarThread[],
  rootId: string,
  confirms: boolean | null,
): boolean {
  if (confirms === false) return false;
  const cascade = archiveCascade(threads, rootId);
  return cascade.ids.length > 0 || cascade.unsure;
}

/**
 * - **archiving:** bb's archive request is on its way, or answered while bb's
 *   list still shows the root active. Drawn settled.
 * - **restoring:** un-settled; its unarchive waits for bb's list to show the
 *   archive, then for the list to show the root active. Drawn active.
 */
export type SettleStage = "archiving" | "restoring";

export interface PendingSettle {
  rootId: string;
  /** The root and the cascade drawn with it: bb's answer once it has one. */
  threadIds: readonly string[];
  /** The click, standing in for bb's `archivedAt` until bb's own lands. */
  settledAt: number;
  stage: SettleStage;
  /** bb answered the archive request. */
  archived: boolean;
  /** The unarchive request was sent (restoring only). */
  unarchiveSent: boolean;
  /** bb answered the unarchive request (restoring only). */
  restored: boolean;
}

/** A settle of `rootId` and the cascade the list shows for it, or null when nothing is active to settle. */
export function beginSettle(
  threads: readonly PluginSidebarThread[],
  rootId: string,
  now: number,
): PendingSettle | null {
  const root = threads.find((thread) => thread.id === rootId);
  if (root === undefined || root.isArchived) return null;
  return {
    rootId,
    threadIds: [rootId, ...archiveCascade(threads, rootId).ids],
    settledAt: now,
    stage: "archiving",
    archived: false,
    unarchiveSent: false,
    restored: false,
  };
}

/** A restore drawn from the click, of threads bb has archived. */
export function beginRestore(
  rootId: string,
  threadIds: readonly string[],
  now: number,
): PendingSettle {
  return {
    rootId,
    threadIds,
    settledAt: now,
    stage: "restoring",
    archived: true,
    unarchiveSent: false,
    restored: false,
  };
}

/** Whether bb's list has caught up with the settle, so it draws nothing more. */
export function isSettled(settle: PendingSettle, listing: Listing): boolean {
  const root = listing.get(settle.rootId);
  if (settle.stage === "archiving") return settle.archived && !isActive(root);
  // Archived and then deleted: nothing is left to restore.
  if (settle.archived && root === undefined) return true;
  return settle.restored && isActive(root);
}

/** Restores whose unarchive is due: bb's list shows the archive it would undo. */
export function dueUnarchives(
  settles: readonly PendingSettle[],
  listing: Listing,
): readonly PendingSettle[] {
  return settles.filter(
    (settle) =>
      settle.stage === "restoring" &&
      settle.archived &&
      !settle.unarchiveSent &&
      listing.get(settle.rootId)?.isArchived === true,
  );
}

/** The settles bb's list has not caught up with; returns `settles` itself when none ended. */
export function pruneSettles(
  settles: readonly PendingSettle[],
  listing: Listing,
): readonly PendingSettle[] {
  const live = settles.filter((settle) => !isSettled(settle, listing));
  return live.length === settles.length ? settles : live;
}

/** Applies `change` to the settle for `rootId`; returns `settles` itself when there is none. */
export function updateSettle(
  settles: readonly PendingSettle[],
  rootId: string,
  change: (settle: PendingSettle) => PendingSettle | null,
): readonly PendingSettle[] {
  const index = settles.findIndex((settle) => settle.rootId === rootId);
  if (index === -1) return settles;
  const next = change(settles[index]!);
  if (next === settles[index]) return settles;
  return next === null
    ? settles.filter((_, at) => at !== index)
    : settles.map((settle, at) => (at === index ? next : settle));
}

/** The settle that draws `threadId`, if any. */
export function settleDrawing(
  settles: readonly PendingSettle[],
  threadId: string,
): PendingSettle | undefined {
  return settles.find((settle) => settle.threadIds.includes(threadId));
}

// One drawn copy per source object, so `useStableThreads` and memoized rows
// keep their identity across renders.
const settledCopies = new WeakMap<PluginSidebarThread, PluginSidebarThread>();

function settledCopy(thread: PluginSidebarThread, settledAt: number): PluginSidebarThread {
  const cached = settledCopies.get(thread);
  if (cached !== undefined && cached.archivedAt === settledAt) return cached;
  const copy = { ...thread, isArchived: true, archivedAt: settledAt };
  settledCopies.set(thread, copy);
  return copy;
}

const activeCopies = new WeakMap<PluginSidebarThread, PluginSidebarThread>();

function activeCopy(thread: PluginSidebarThread): PluginSidebarThread {
  const cached = activeCopies.get(thread);
  if (cached !== undefined) return cached;
  const copy = { ...thread, isArchived: false, archivedAt: null };
  activeCopies.set(thread, copy);
  return copy;
}

function drawThread(
  thread: PluginSidebarThread,
  settles: readonly PendingSettle[],
): PluginSidebarThread {
  const settle = settleDrawing(settles, thread.id);
  if (settle === undefined) return thread;
  if (settle.stage === "restoring") return thread.isArchived ? activeCopy(thread) : thread;
  return thread.isArchived ? thread : settledCopy(thread, settle.settledAt);
}

/**
 * bb's list with each pending settle drawn: an archiving thread as settled,
 * a restoring one as active. Returns `threads` itself when no settle changes
 * it.
 */
export function drawSettles(
  threads: readonly PluginSidebarThread[],
  settles: readonly PendingSettle[],
): readonly PluginSidebarThread[] {
  if (settles.length === 0) return threads;
  const drawn = threads.map((thread) => drawThread(thread, settles));
  return drawn.some((thread, index) => thread !== threads[index]) ? drawn : threads;
}
