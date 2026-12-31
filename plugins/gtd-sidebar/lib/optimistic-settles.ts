/**
 * Settles drawn ahead of bb, for plain threads only.
 *
 * A plain thread is one whose archive touches it alone. The sidebar's list
 * rules most threads out at once (a parent, a lifecycle owner, or anything
 * listed whose archive follows it); bb's own data has the last word
 * (`bbSaysPlain`), since the list omits hidden threads. Only then may the
 * sidebar send bb's archive itself and draw the row settled while it is on
 * its way. Every other settle runs bb's own Archive, with nothing drawn.
 *
 * Each row draws bb's answer (lib/settle-owner): the request in flight, then
 * bb's reply, until bb's list sends a newer snapshot of the thread.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";

function isActive(thread: PluginSidebarThread | undefined): boolean {
  return thread !== undefined && !thread.isArchived;
}

/** The threads whose archive takes `thread` along, as bb's server walks it. */
function archiveOwners(thread: PluginSidebarThread): string[] {
  return [
    thread.parentThreadId,
    thread.lifecycleOwnerThreadId,
    thread.isHidden ? thread.sourceThreadId : null,
  ].filter((id) => id !== null);
}

function followsArchiveOf(thread: PluginSidebarThread, ownerId: string): boolean {
  return archiveOwners(thread).includes(ownerId);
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
  return archiveCascades(threads)(rootId);
}

/** `archiveCascade` for many roots: the list is walked once, here. */
export function archiveCascades(
  threads: readonly PluginSidebarThread[],
): (rootId: string) => readonly string[] {
  const followers = new Map<string, PluginSidebarThread[]>();
  for (const thread of threads) {
    for (const ownerId of new Set(archiveOwners(thread))) {
      const known = followers.get(ownerId);
      if (known) known.push(thread);
      else followers.set(ownerId, [thread]);
    }
  }
  return (rootId) => {
    const seen = new Set<string>([rootId]);
    const ids: string[] = [];
    // A Set visits entries added while it is iterated, so this walks the graph.
    for (const ownerId of seen) {
      for (const thread of followers.get(ownerId) ?? []) {
        if (seen.has(thread.id)) continue;
        seen.add(thread.id);
        if (isActive(thread) && !thread.isHidden) ids.push(thread.id);
      }
    }
    return ids;
  };
}

/**
 * Whether bb's Archive may ask before archiving `rootId`: it asks about a
 * thread whose archive takes others with it, when confirmation is on. The
 * sidebar does not keep that setting, so it assumes bb may ask.
 */
export function archiveAsksFirst(threads: readonly PluginSidebarThread[], rootId: string): boolean {
  return archiveCascade(threads, rootId).length > 0;
}

/** Whether the sidebar's list rules `threadId` out of an instant settle; bb has the last word. */
export function isPlainThread(threads: readonly PluginSidebarThread[], threadId: string): boolean {
  const thread = threads.find((entry) => entry.id === threadId);
  if (thread === undefined || thread.isArchived || thread.isHidden) return false;
  if (thread.parentThreadId !== null || thread.lifecycleOwnerThreadId !== null) return false;
  return !threads.some((entry) => entry.id !== threadId && followsArchiveOf(entry, threadId));
}

/**
 * Whether bb's own data says archiving `threadId` touches it alone: no parent
 * or lifecycle owner of its own (bb's word, which a stale list may predate),
 * nothing in its archive cascade, no child of any state or visibility, and no
 * thread sourced from it. Anything else, or an unreadable answer, is not plain.
 */
export function bbSaysPlain(
  threadId: string,
  answers: {
    /** The thread as bb has it now: a parent or lifecycle owner makes it family. */
    thread: { parentThreadId: string | null; lifecycleOwnerThreadId: string | null };
    cascade: readonly { threadId: string; cascadeThreadIds: readonly string[] }[];
    descendants: readonly { threadId: string; descendantIds: readonly string[] }[];
    sourced: readonly { id: string }[];
  },
): boolean {
  if (answers.thread.parentThreadId !== null || answers.thread.lifecycleOwnerThreadId !== null) {
    return false;
  }
  const cascade = answers.cascade.find((entry) => entry.threadId === threadId);
  const descendants = answers.descendants.find((entry) => entry.threadId === threadId);
  if (cascade === undefined || descendants === undefined) return false;
  return (
    cascade.cascadeThreadIds.length === 0 &&
    descendants.descendantIds.length === 0 &&
    answers.sourced.every((thread) => thread.id === threadId)
  );
}

export type SettleState = "archived" | "active";

export interface SettleEntry {
  threadId: string;
  /**
   * `checking` while the setting and bb's data are read (nothing drawn),
   * `sending` while bb's archive or unarchive is on its way, `answered`
   * once bb has replied.
   */
  phase: "checking" | "sending" | "answered";
  /** What the row draws: the request in flight, then bb's answer. */
  draw: SettleState;
  /** The click, standing in for bb's `archivedAt` until bb's own lands. */
  settledAt: number;
  /**
   * bb's list entry for the thread when the request went out, or when bb was
   * last asked. bb keeps an entry's object until the thread changes, so
   * another object is news from bb's list, which bb's archived state then
   * confirms (lib/settle-owner `prune`).
   */
  baseline: PluginSidebarThread | undefined;
  /** bb's list sent an entry that disagrees with bb's answer; bb is being asked. */
  rechecking?: boolean;
}

/** Whether the row still draws `entry` rather than bb's list entry `listed`. */
export function drawsEntry(entry: SettleEntry, listed: PluginSidebarThread | undefined): boolean {
  if (entry.phase === "checking") return false;
  return entry.phase === "sending" || listed === entry.baseline;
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
 * bb's list with each settle drawn as bb last answered, or as the request on
 * its way asks. `listed` gives bb's own entry for a thread, the object a
 * settle's baseline is compared with. Returns `threads` itself when no
 * settle changes it.
 */
export function drawSettles(
  threads: readonly PluginSidebarThread[],
  settles: ReadonlyMap<string, SettleEntry>,
  listed: (threadId: string) => PluginSidebarThread | undefined = (threadId) =>
    threads.find((thread) => thread.id === threadId),
): readonly PluginSidebarThread[] {
  if (settles.size === 0) return threads;
  let changed = false;
  const drawn = threads.map((thread) => {
    const settle = settles.get(thread.id);
    if (settle === undefined || !drawsEntry(settle, listed(thread.id))) return thread;
    if (settle.draw === "archived" && !thread.isArchived) {
      changed = true;
      return settledCopy(thread, settle.settledAt);
    }
    if (settle.draw === "active" && thread.isArchived) {
      changed = true;
      return activeCopy(thread);
    }
    return thread;
  });
  return changed ? drawn : threads;
}
