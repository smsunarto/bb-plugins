/**
 * Settles drawn before bb's archive shows them.
 *
 * bb's Archive first asks the server which threads it cascades to, a round
 * trip during which the row stays active. Its optimistic write then stamps
 * `archivedAt` on the active entry, which drops the row from the active list,
 * while the archive page only holds it after the refetch that follows the
 * write. Without help, a settled row lingers on its shelf, vanishes, and only
 * then turns up under Settled.
 *
 * The sidebar sees nothing of bb's archive but its thread list, so a settle is
 * read from the list alone: each of its threads is active, absent, or
 * archived there. A settle's phase is a pure function of that, its own
 * timestamps, and the clock.
 *
 * - **queued:** a settle bb may ask about, waiting its turn; drawn as it is.
 * - **masked:** bb will not ask first, so the settle draws as settled from the
 *   click until bb's write removes the row, or until the plan deadline.
 * - **awaiting:** bb may ask first (a cascade, with bb's archive confirmation
 *   on), which the plugin cannot see, so it stays drawn as it is until bb
 *   removes it.
 * - **bridging:** bb removed the root from the active list and its archive
 *   page has not caught up, so each missing thread draws from the snapshot
 *   taken at the click.
 * - **done:** every thread turned up archived, the root came back to the
 *   active list after leaving it, or a deadline passed. bb's list is drawn as
 *   is, and the settle is dropped.
 *
 * Presentation and the write are timed apart. bb's Archive gives no signal
 * when its cascade lookup fails or is dropped; the only sign of progress is
 * its write removing the root. So a started settle holds the queue until that
 * write is seen, the settle ends, or the plan deadline passes, however long
 * the row has been drawn as settled.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/**
 * How long a started settle may wait for bb's write. Until then it holds the
 * queue and, when bb will not ask first, draws as settled. bb reports a
 * failed lookup only in its own toast, so this deadline is the fallback that
 * returns the row and lets the next settle run.
 */
export const SETTLE_PLAN_MS = 60_000;
/** How long a removed thread is drawn before its archive page must have it. */
export const SETTLE_BRIDGE_MS = 30_000;
/** How long a settle bb asks about is watched: bb's confirmation may sit open. */
export const SETTLE_AWAIT_MS = 5 * 60_000;

export interface PendingSettle {
  rootId: string;
  /** The root and every listed thread bb's archive cascades to. */
  threadIds: readonly string[];
  /** Each thread as listed at the click, drawn once bb removes it. */
  snapshots: ReadonlyMap<string, PluginSidebarThread>;
  /** The click, standing in for bb's `archivedAt` until the real one lands. */
  settledAt: number;
  /** True when bb may ask before archiving: a cascade, with confirmation on or unknown. */
  asksFirst: boolean;
  /** When bb's Archive was started; null while the settle waits its turn. */
  startedAt: number | null;
  /**
   * When the root was first seen off the active list: bb's write landed.
   * Back on it afterwards means bb rolled the archive back or the user
   * restored it, and the settle is over.
   */
  leftAt: number | null;
  /** Threads un-settled before the archive landed; each is restored once it does. */
  undoIds: readonly string[];
}

export type SettlePhase = "queued" | "masked" | "awaiting" | "bridging" | "done";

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
 * A settle for `rootId` and its cascade, as the list has them now.
 * `confirms` is bb's "confirm before archiving" setting, or null while it is
 * unknown.
 */
export function beginSettle(
  threads: readonly PluginSidebarThread[],
  rootId: string,
  now: number,
  confirms: boolean | null,
): PendingSettle | null {
  const root = threads.find((thread) => thread.id === rootId);
  if (root === undefined || root.isArchived) return null;
  const cascade = archiveCascade(threads, rootId);
  const listing = listThreads(threads);
  const snapshots = new Map<string, PluginSidebarThread>([[root.id, root]]);
  for (const id of cascade.ids) snapshots.set(id, listing.get(id)!);
  return {
    rootId,
    threadIds: [...snapshots.keys()],
    snapshots,
    settledAt: now,
    asksFirst: confirms !== false && (cascade.ids.length > 0 || cascade.unsure),
    startedAt: null,
    leftAt: null,
    undoIds: [],
  };
}

/** An un-settle that bb's list does not show as active yet. */
function hasPendingUndo(settle: PendingSettle, listing: Listing): boolean {
  return settle.undoIds.some((id) => !isActive(listing.get(id)));
}

export function settlePhase(settle: PendingSettle, listing: Listing, now: number): SettlePhase {
  const undoing = hasPendingUndo(settle, listing);
  if (!undoing && settle.threadIds.every((id) => listing.get(id)?.isArchived === true)) {
    return "done";
  }
  const rootActive = isActive(listing.get(settle.rootId));
  if (settle.leftAt !== null && rootActive) return "done";
  if (settle.startedAt === null) return settle.asksFirst ? "queued" : "masked";
  if (!rootActive) {
    return settle.leftAt !== null && now - settle.leftAt >= SETTLE_BRIDGE_MS ? "done" : "bridging";
  }
  const running = now - settle.startedAt;
  if (running >= (settle.asksFirst ? SETTLE_AWAIT_MS : SETTLE_PLAN_MS)) return "done";
  return settle.asksFirst ? "awaiting" : "masked";
}

// workaround:gtd-sidebar/archive-plan-abort (manual removal; see workarounds.json)
/**
 * Whether bb may still be planning this settle's archive, so the next must
 * wait: bb drops a pending plan when another archive starts. A started
 * settle holds the queue until its root leaves the active list, until it
 * ends, or until the plan deadline. One already seen leaving never holds it
 * again, even when bb's Undo brings the root back.
 */
export function holdsQueue(settle: PendingSettle, listing: Listing, now: number): boolean {
  if (settle.startedAt === null || settle.leftAt !== null) return false;
  return isActive(listing.get(settle.rootId)) && now - settle.startedAt < SETTLE_PLAN_MS;
}

/** The settle whose Archive may start now, or undefined while one holds the queue. */
export function nextRunnable(
  settles: readonly PendingSettle[],
  listing: Listing,
  now: number,
): PendingSettle | undefined {
  if (settles.some((settle) => holdsQueue(settle, listing, now))) return undefined;
  return settles.find((settle) => settle.startedAt === null);
}

/** Whether bb's write never came: a masked settle ran out its plan deadline. */
function planExpired(settle: PendingSettle, listing: Listing, now: number): boolean {
  return (
    !settle.asksFirst &&
    settle.startedAt !== null &&
    settle.leftAt === null &&
    isActive(listing.get(settle.rootId)) &&
    now - settle.startedAt >= SETTLE_PLAN_MS
  );
}

/**
 * The settles as `listing` shows them now: each root seen leaving the active
 * list is stamped, ended settles are dropped, and a queued settle whose root
 * is no longer active (archived elsewhere, deleted) is dropped, since there
 * is nothing left for it to archive. `expired` names the masked settles that
 * ended without bb's write, whose rows return to their shelves. Returns
 * `settles` itself when none changed.
 */
export function reconcileSettles(
  settles: readonly PendingSettle[],
  listing: Listing,
  now: number,
): { settles: readonly PendingSettle[]; expired: readonly PendingSettle[] } {
  let changed = false;
  const next: PendingSettle[] = [];
  const expired: PendingSettle[] = [];
  for (const settle of settles) {
    const rootActive = isActive(listing.get(settle.rootId));
    if (settle.startedAt === null && !rootActive) {
      changed = true;
      continue;
    }
    const stamped =
      settle.startedAt !== null && settle.leftAt === null && !rootActive
        ? { ...settle, leftAt: now }
        : settle;
    if (settlePhase(stamped, listing, now) === "done") {
      if (planExpired(stamped, listing, now)) expired.push(stamped);
      changed = true;
      continue;
    }
    if (stamped !== settle) changed = true;
    next.push(stamped);
  }
  return { settles: changed ? next : settles, expired };
}

/**
 * Adds a settle unless one already draws the thread. Settling a thread again
 * takes back its un-settle, so the last click wins. A settle bb dropped
 * without archiving (a cancelled confirmation) is replaced, so settling again
 * runs bb's Archive again.
 */
export function addSettle(
  settles: readonly PendingSettle[],
  settle: PendingSettle,
  listing: Listing,
  now: number,
): readonly PendingSettle[] {
  const existing = settles.find((entry) => entry.threadIds.includes(settle.rootId));
  if (existing === undefined) return [...settles, settle];
  const replaced =
    settlePhase(existing, listing, now) === "awaiting" && !holdsQueue(existing, listing, now);
  if (replaced) return [...settles.filter((entry) => entry !== existing), settle];
  if (!existing.undoIds.includes(settle.rootId)) return settles;
  const kept = { ...existing, undoIds: existing.undoIds.filter((id) => id !== settle.rootId) };
  return settles.map((entry) => (entry === existing ? kept : entry));
}

/** Threads un-settled early whose archive has now landed, ready for bb's unarchive. */
export function landedUndos(settles: readonly PendingSettle[], listing: Listing): string[] {
  return settles.flatMap((settle) =>
    settle.undoIds.filter((id) => listing.get(id)?.isArchived === true),
  );
}

/**
 * Un-settle for a thread a pending settle draws. A settle still waiting its
 * turn is dropped, so bb never archives it; a started one is restored once
 * bb's archive lands, since an unarchive sent earlier would race it. Returns
 * null when no pending settle draws the thread.
 */
export function unsettlePending(
  settles: readonly PendingSettle[],
  threadId: string,
): readonly PendingSettle[] | null {
  const index = settles.findIndex((settle) => settle.threadIds.includes(threadId));
  const settle = settles[index];
  if (settle === undefined) return null;
  if (settle.startedAt === null && settle.rootId === threadId) {
    return settles.filter((_, at) => at !== index);
  }
  if (settle.undoIds.includes(threadId)) return settles;
  return settles.map((entry, at) =>
    at === index ? { ...entry, undoIds: [...entry.undoIds, threadId] } : entry,
  );
}

/** The soonest moment after `now` a settle's phase changes on the clock alone, or null. */
export function nextSettleDeadline(settles: readonly PendingSettle[], now: number): number | null {
  let soonest: number | null = null;
  const consider = (at: number) => {
    if (at > now && (soonest === null || at < soonest)) soonest = at;
  };
  for (const settle of settles) {
    if (settle.startedAt !== null) {
      consider(settle.startedAt + SETTLE_PLAN_MS);
      if (settle.asksFirst) consider(settle.startedAt + SETTLE_AWAIT_MS);
    }
    if (settle.leftAt !== null) consider(settle.leftAt + SETTLE_BRIDGE_MS);
  }
  return soonest;
}

// One settled copy per source object, so `useStableThreads` and memoized rows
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
  if (!thread.isArchived) return thread;
  const cached = activeCopies.get(thread);
  if (cached !== undefined) return cached;
  const copy = { ...thread, isArchived: false, archivedAt: null };
  activeCopies.set(thread, copy);
  return copy;
}

// workaround:gtd-sidebar/archive-page-gap (manual removal; see workarounds.json)
/**
 * A bridging settle's threads bb has dropped and its archive page does not
 * list yet, drawn from the click's snapshot: settled, or active when
 * un-settled early.
 */
function bridgedRows(settle: PendingSettle, listing: Listing): PluginSidebarThread[] {
  const rows: PluginSidebarThread[] = [];
  for (const [id, snapshot] of settle.snapshots) {
    if (listing.has(id)) continue;
    rows.push(settle.undoIds.includes(id) ? snapshot : settledCopy(snapshot, settle.settledAt));
  }
  return rows;
}

interface SettleDraws {
  /** Threads drawn as settled at the click. */
  masked: Map<string, number>;
  /** Threads un-settled while their archive was in flight. */
  undone: Set<string>;
  /** Rows bb has dropped, drawn from their snapshots. */
  restored: PluginSidebarThread[];
}

function collectDraws(
  settles: readonly PendingSettle[],
  listing: Listing,
  now: number,
): SettleDraws {
  const draws: SettleDraws = { masked: new Map(), undone: new Set(), restored: [] };
  for (const settle of settles) {
    const phase = settlePhase(settle, listing, now);
    if (phase === "done") continue;
    for (const id of settle.undoIds) draws.undone.add(id);
    if (phase === "masked") {
      for (const id of settle.threadIds) draws.masked.set(id, settle.settledAt);
    } else if (phase === "bridging") {
      draws.restored.push(...bridgedRows(settle, listing));
    }
  }
  return draws;
}

/** One listed thread as the settles draw it. */
function drawThread(thread: PluginSidebarThread, draws: SettleDraws): PluginSidebarThread {
  if (draws.undone.has(thread.id)) return activeCopy(thread);
  const settledAt = draws.masked.get(thread.id);
  return settledAt === undefined || thread.isArchived ? thread : settledCopy(thread, settledAt);
}

/**
 * bb's list with each pending settle drawn: a masked thread as settled in
 * place, and a removed one from its snapshot. A thread un-settled while its
 * archive was in flight draws as active until bb's own unarchive shows it.
 * Returns `threads` itself when no settle changes it.
 */
export function drawSettles(
  threads: readonly PluginSidebarThread[],
  listing: Listing,
  settles: readonly PendingSettle[],
  now: number,
): readonly PluginSidebarThread[] {
  const draws = collectDraws(settles, listing, now);
  const drawn = threads.map((thread) => drawThread(thread, draws));
  const changed = drawn.some((thread, index) => thread !== threads[index]);
  if (!changed && draws.restored.length === 0) return threads;
  return draws.restored.length === 0 ? drawn : [...drawn, ...draws.restored];
}
