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
 *   click while bb's row is still active.
 * - **awaiting:** bb may ask first (a parent, with bb's archive confirmation
 *   on), which the plugin cannot see, so it stays drawn as it is until bb
 *   removes it. A settle whose mask ran out (bb failed or rolled back) is
 *   drawn as it is, too.
 * - **bridging:** bb removed the root from the active list and its archive
 *   page has not caught up, so each missing thread draws from the snapshot
 *   taken at the click.
 * - **done:** every thread turned up archived, the root came back to the
 *   active list after leaving it, or a deadline passed. bb's list is drawn as
 *   is.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

/** How long a settle draws as settled while bb's row is still active. */
export const SETTLE_MASK_MS = 10_000;
/** How long a removed thread is drawn before its archive page must have it. */
export const SETTLE_BRIDGE_MS = 30_000;
/** How long a settle bb asks about is watched: bb's confirmation may sit open. */
export const SETTLE_AWAIT_MS = 5 * 60_000;

export interface PendingSettle {
  rootId: string;
  /** The root and every listed descendant: bb archives the whole tree. */
  threadIds: readonly string[];
  /** Each thread as listed at the click, drawn once bb removes it. */
  snapshots: ReadonlyMap<string, PluginSidebarThread>;
  /** The click, standing in for bb's `archivedAt` until the real one lands. */
  settledAt: number;
  /** True when bb may ask before archiving: a parent, with confirmation on or unknown. */
  asksFirst: boolean;
  /** When bb's Archive was started; null while the settle waits its turn. */
  startedAt: number | null;
  /**
   * The root has left the active list. Back on it afterwards means bb rolled
   * the archive back or the user restored it, and the settle is over.
   */
  left: boolean;
  /** Threads un-settled before the archive landed; each is restored once it does. */
  undoIds: readonly string[];
}

export type SettlePhase = "queued" | "masked" | "awaiting" | "bridging" | "done";

export type Listing = ReadonlyMap<string, PluginSidebarThread>;

export function listThreads(threads: readonly PluginSidebarThread[]): Listing {
  return new Map(threads.map((thread) => [thread.id, thread]));
}

/**
 * A settle for `rootId` and its listed subtree, as the list has them now.
 * `confirms` is bb's "confirm before archiving" setting, or null while it is
 * unknown; bb asks only about a thread with children.
 */
export function beginSettle(
  threads: readonly PluginSidebarThread[],
  rootId: string,
  now: number,
  confirms: boolean | null,
): PendingSettle | null {
  const root = threads.find((thread) => thread.id === rootId);
  if (root === undefined || root.isArchived) return null;
  const childrenOf = new Map<string, PluginSidebarThread[]>();
  for (const thread of threads) {
    if (thread.parentThreadId === null || thread.isArchived) continue;
    const children = childrenOf.get(thread.parentThreadId) ?? [];
    children.push(thread);
    childrenOf.set(thread.parentThreadId, children);
  }
  // A Map visits entries added while it is iterated, so this walks the tree.
  const snapshots = new Map<string, PluginSidebarThread>([[root.id, root]]);
  for (const thread of snapshots.values()) {
    for (const child of childrenOf.get(thread.id) ?? []) snapshots.set(child.id, child);
  }
  return {
    rootId,
    threadIds: [...snapshots.keys()],
    snapshots,
    settledAt: now,
    asksFirst: snapshots.size > 1 && confirms !== false,
    startedAt: null,
    left: false,
    undoIds: [],
  };
}

function isActive(thread: PluginSidebarThread | undefined): boolean {
  return thread !== undefined && !thread.isArchived;
}

/** How long after its start a settle is watched at all. */
function watchMs(settle: PendingSettle): number {
  return settle.asksFirst ? SETTLE_AWAIT_MS : SETTLE_BRIDGE_MS;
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
  if (settle.left && isActive(listing.get(settle.rootId))) return "done";
  if (settle.startedAt === null) return settle.asksFirst ? "queued" : "masked";
  const running = now - settle.startedAt;
  if (running >= watchMs(settle)) return "done";
  if (!isActive(listing.get(settle.rootId))) return "bridging";
  return !settle.asksFirst && running < SETTLE_MASK_MS ? "masked" : "awaiting";
}

// workaround:gtd-sidebar/archive-plan-abort (manual removal; see workarounds.json)
/**
 * Whether bb may still be planning this settle's archive. bb drops a pending
 * plan when another archive starts, so the next settle waits for this one to
 * leave the active list, or for the mask's deadline.
 */
export function isPlanningSettle(settle: PendingSettle, listing: Listing, now: number): boolean {
  if (settle.startedAt === null) return false;
  return isActive(listing.get(settle.rootId)) && now - settle.startedAt < SETTLE_MASK_MS;
}

/**
 * Marks each settle whose root is no longer active. Returns `settles` itself
 * when none changed, so a render can apply it and settle in one pass.
 */
export function markLeftSettles(
  settles: readonly PendingSettle[],
  listing: Listing,
): readonly PendingSettle[] {
  let changed = false;
  const next = settles.map((settle) => {
    if (settle.left || isActive(listing.get(settle.rootId))) return settle;
    changed = true;
    return { ...settle, left: true };
  });
  return changed ? next : settles;
}

/**
 * Adds a settle unless one already draws the thread. A settle drawn as active
 * (a parent's cancelled confirmation, a failed plan) is replaced, so settling
 * again runs bb's Archive again.
 */
export function addSettle(
  settles: readonly PendingSettle[],
  settle: PendingSettle,
  listing: Listing,
  now: number,
): readonly PendingSettle[] {
  const existing = settles.find((entry) => entry.threadIds.includes(settle.rootId));
  if (existing === undefined) return [...settles, settle];
  if (settlePhase(existing, listing, now) !== "awaiting") return settles;
  return [...settles.filter((entry) => entry !== existing), settle];
}

/** The settles still drawing or waiting; returns `settles` itself when none ended. */
export function pruneSettles(
  settles: readonly PendingSettle[],
  listing: Listing,
  now: number,
): readonly PendingSettle[] {
  const live = settles.filter((settle) => settlePhase(settle, listing, now) !== "done");
  return live.length === settles.length ? settles : live;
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
  for (const settle of settles) {
    if (settle.startedAt === null) continue;
    for (const at of [settle.startedAt + SETTLE_MASK_MS, settle.startedAt + watchMs(settle)]) {
      if (at > now && (soonest === null || at < soonest)) soonest = at;
    }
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
