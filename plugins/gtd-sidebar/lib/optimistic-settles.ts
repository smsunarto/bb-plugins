/**
 * Settles drawn from the click, for plain threads only.
 *
 * A plain thread has no parent, no lifecycle owner, and nothing in bb's list
 * whose archive follows it (children, lifecycle-owned threads, hidden helper
 * threads). Its archive touches it alone, so the sidebar can send bb's
 * archive request itself and draw the row settled while it is on its way.
 * Every other settle runs bb's own Archive at bb's speed, with nothing drawn
 * ahead of it.
 *
 * Each settle keeps the user's last choice (`intent`) and what bb last
 * reported for the thread (`reported`). One request is in flight at a time;
 * when its answer leaves the two apart, the next request goes out, so
 * Un-settle and Settle in any order end where the last click asked. The draw
 * ends once bb has answered for the last choice and its list shows it.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

export type Listing = ReadonlyMap<string, PluginSidebarThread>;

export function listThreads(threads: readonly PluginSidebarThread[]): Listing {
  return new Map(threads.map((thread) => [thread.id, thread]));
}

function isActive(thread: PluginSidebarThread | undefined): boolean {
  return thread !== undefined && !thread.isArchived;
}

/** Whether `thread`'s archive follows `ownerId`'s, as bb's server walks it. */
function followsArchiveOf(thread: PluginSidebarThread, ownerId: string): boolean {
  return (
    thread.parentThreadId === ownerId ||
    thread.lifecycleOwnerThreadId === ownerId ||
    (thread.isHidden && thread.sourceThreadId === ownerId)
  );
}

/**
 * Listed, visible, active threads bb's archive of `rootId` takes with it:
 * children, lifecycle-owned dependents and hidden threads sourced from it,
 * walked through archived and hidden intermediates.
 */
export function archiveCascade(
  threads: readonly PluginSidebarThread[],
  rootId: string,
): readonly string[] {
  const seen = new Set<string>([rootId]);
  const ids: string[] = [];
  // A Set visits entries added while it is iterated, so this walks the graph.
  for (const ownerId of seen) {
    for (const thread of threads) {
      if (seen.has(thread.id) || !followsArchiveOf(thread, ownerId)) continue;
      seen.add(thread.id);
      if (isActive(thread) && !thread.isHidden) ids.push(thread.id);
    }
  }
  return ids;
}

/**
 * Whether bb's Archive may ask before archiving `rootId`: it asks about a
 * thread whose archive takes others with it, when confirmation is on. The
 * sidebar does not keep that setting, so it assumes bb may ask.
 */
export function archiveAsksFirst(threads: readonly PluginSidebarThread[], rootId: string): boolean {
  return archiveCascade(threads, rootId).length > 0;
}

/** Whether `threadId` is a plain thread whose archive the sidebar may draw ahead of bb. */
export function isPlainThread(threads: readonly PluginSidebarThread[], threadId: string): boolean {
  const thread = threads.find((entry) => entry.id === threadId);
  if (thread === undefined || thread.isArchived || thread.isHidden) return false;
  if (thread.parentThreadId !== null || thread.lifecycleOwnerThreadId !== null) return false;
  return !threads.some((entry) => entry.id !== threadId && followsArchiveOf(entry, threadId));
}

export type SettleState = "archived" | "active";

export interface PendingSettle {
  threadId: string;
  /** The click, standing in for bb's `archivedAt` until bb's own lands. */
  settledAt: number;
  /** The user's last choice. */
  intent: SettleState;
  /** What bb last reported: active until it answers an archive. */
  reported: SettleState;
  /** A request is on its way; its answer sets `reported`. */
  sending: boolean;
}

/** The request that brings bb to the user's last choice, if one is due. */
export function nextRequest(settle: PendingSettle): "archive" | "unarchive" | null {
  if (settle.sending || settle.reported === settle.intent) return null;
  return settle.intent === "archived" ? "archive" : "unarchive";
}

/** Whether bb has answered for the last choice and its list shows it, so the draw can end. */
export function isSettled(settle: PendingSettle, listing: Listing): boolean {
  if (settle.sending || settle.reported !== settle.intent) return false;
  const thread = listing.get(settle.threadId);
  return settle.intent === "archived" ? thread?.isArchived === true : isActive(thread);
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

/**
 * bb's list with each pending settle drawn as the user last chose: settled or
 * active. Returns `threads` itself when no settle changes it.
 */
export function drawSettles(
  threads: readonly PluginSidebarThread[],
  settles: ReadonlyMap<string, PendingSettle>,
): readonly PluginSidebarThread[] {
  if (settles.size === 0) return threads;
  let changed = false;
  const drawn = threads.map((thread) => {
    const settle = settles.get(thread.id);
    if (settle === undefined) return thread;
    if (settle.intent === "archived" && !thread.isArchived) {
      changed = true;
      return settledCopy(thread, settle.settledAt);
    }
    if (settle.intent === "active" && thread.isArchived) {
      changed = true;
      return activeCopy(thread);
    }
    return thread;
  });
  return changed ? drawn : threads;
}
