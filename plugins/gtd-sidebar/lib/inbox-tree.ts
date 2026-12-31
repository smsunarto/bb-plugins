import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { heldReason } from "./held.ts";
import { activeSectionFor, asksUser, effectiveParentThreadId } from "./inbox.ts";
import { lineageOf, type LineageLookup } from "./lineage.ts";
import { isLongLivedThread } from "./long-lived.ts";
import { isThreadWorking } from "./lifecycle.ts";

export type InboxLifecycle = "active" | "snoozed" | "settled";
export type InboxShelf =
  | "pinned"
  | "captains"
  /** Marked blocked by its own agent (lib/blocked-marks), and nothing else. */
  | "blocked"
  | "nextAction"
  | "waiting"
  | "slopcop"
  | "automation"
  | "snoozed"
  | "settled"
  /** Settled longer ago than the Settled shelf reaches (use-archived-threads). */
  | "archived";

/** The plugin id bb stamps on threads SlopCop dispatches for its GitHub rules. */
const SLOPCOP_PLUGIN_ID = "slopcop";
const NO_CAPTAINS: ReadonlySet<string> = new Set();
const NO_AUTOMATIONS: ReadonlySet<string> = new Set();
const NO_MARKS: BlockedTimes = new Map();

type BlockedTimes = ReadonlyMap<string, { markedAt: number }>;

export interface InboxThreadNode {
  thread: PluginSidebarThread;
  lifecycle: InboxLifecycle;
  children: InboxThreadNode[];
  shelf: InboxShelf;
  /** When this thread last arrived on the shelf it sits on. Roots sort by it. */
  shelfEnteredAt: number;
  /**
   * The family's place in bb's pinned order: the pin `sortKey` of its
   * shallowest pinned member, matching the root bb's own pinned sidebar
   * would list. Null when no member is pinned or the keys have not loaded.
   */
  pinOrderKey: string | null;
  statusThread: PluginSidebarThread;
  hasUnread: boolean;
}

export interface VisibleInboxRow {
  node: InboxThreadNode;
  depth: number;
  parentId: string | null;
  parentProjectId: string | null;
  expanded: boolean;
  guides: string;
  lastChild: boolean;
  statusThread: PluginSidebarThread;
  isUnread: boolean;
}

/**
 * Whether the thread left a reply for the user to read. While its next turn is
 * held in line it waits, as a running thread does, whatever its last turn left.
 */
export function hasUnreadReply(thread: PluginSidebarThread): boolean {
  return thread.isUnread && heldReason(thread) === undefined;
}

function statusPriority(thread: PluginSidebarThread): number {
  if (asksUser(thread)) return 5;
  if (thread.indicator === "unread-error") return 4;
  // A command left running should never mask a working family member.
  if (
    (thread.indicator === "background-command" ||
      thread.indicator === "working-draft" ||
      thread.indicator === "draft") &&
    !isThreadWorking(thread)
  )
    return 1;
  if (
    thread.queuedWork === "waiting" ||
    (thread.indicator !== "none" && thread.indicator !== "unread-success")
  )
    return 2;
  return 0;
}

function ownShelf(
  thread: PluginSidebarThread,
  lifecycle: InboxLifecycle,
  { captainIds, blocked }: ResolvedSort,
): InboxShelf {
  if (lifecycle !== "active") return lifecycle;
  if (captainIds.has(thread.id)) return "captains";
  if (thread.isPinned) return "pinned";
  if (activeSectionFor(thread) === "waiting") return "waiting";
  return blocked.has(thread.id) && !asksUser(thread) ? "blocked" : "nextAction";
}

/**
 * When each thread last arrived on its current shelf, remembered for the
 * session.
 *
 * bb's own clocks can't answer it: `updatedAt` ticks on renames, pins, and
 * read-state writes, and `latestAttentionAt` on turn ends — neither means
 * "came to rest here". So the first build seeds a thread's stamp from the bb
 * timestamp that fired its arrival (a turn start bumps `updatedAt`; a
 * finished turn or an attention request bumps `latestAttentionAt`), and a
 * shelf move observed between builds restamps it at the caller's clock.
 * While the shelf stays the same the frozen stamp wins, however bb's clocks
 * move.
 *
 * Every node's own shelf is tracked, not every family's: a child promoted to
 * root keeps the stamp it earned while parked under its parent, and a thread
 * that parks and comes back re-enters at the top instead of reclaiming its
 * old place.
 */
export interface ShelfArrivals {
  enteredAt(threadId: string, shelf: InboxShelf, seedAt: number, now: number): number;
}

export function createShelfArrivals(): ShelfArrivals {
  const arrivals = new Map<string, { shelf: InboxShelf; at: number }>();
  return {
    enteredAt(threadId, shelf, seedAt, now) {
      const existing = arrivals.get(threadId);
      if (existing !== undefined && existing.shelf === shelf) return existing.at;
      const at = existing === undefined ? seedAt : now;
      arrivals.set(threadId, { shelf, at });
      return at;
    },
  };
}

export interface InboxSort {
  /**
   * Session memory of shelf arrivals. Pass a persistent one so stamps stay
   * frozen across builds; omitted, every build seeds fresh from bb's clocks.
   */
  arrivals?: ShelfArrivals;
  /** The lifecycle row's `snoozedAt` — the Snoozed shelf's exact arrival. */
  snoozedAtFor?: (thread: PluginSidebarThread) => number | null;
  /** Clock for stamping shelf moves this build observes. */
  now?: number;
  /** Live Captain thread ids from the Captain plugin; empty when Captain is absent. */
  captainIds?: ReadonlySet<string>;
  /** Thread ids the user shelved on Automation (`bb gtd-sidebar shelve`). */
  automationIds?: ReadonlySet<string>;
  /** The threads that marked themselves blocked, and when. */
  blocked?: BlockedTimes;
  /**
   * Threads the list does not draw, so a settled thread can nest under an
   * ancestor beyond a parent that is off the shelf. Omitted, only the listed
   * threads are known.
   */
  lineage?: LineageLookup;
}

interface ResolvedSort {
  arrivals: ShelfArrivals;
  snoozedAtFor(thread: PluginSidebarThread): number | null;
  now: number;
  captainIds: ReadonlySet<string>;
  automationIds: ReadonlySet<string>;
  blocked: BlockedTimes;
}

/** When a thread came to rest blocked: its turn's end, which bb does not stamp on a subthread. */
function blockedAt(thread: PluginSidebarThread, blocked: BlockedTimes): number {
  return Math.max(blocked.get(thread.id)?.markedAt ?? 0, thread.latestAttentionAt);
}

/**
 * The thread's sortable age: when it arrived on the shelf it sits on.
 *
 * Snoozed, Settled and Blocked already record their arrival — the snooze row's
 * `snoozedAt`, bb's `archivedAt` and `blockedAt` — and the key reads them live
 * rather than frozen, so a re-snooze or a second settle lands back on top, and
 * Blocked keeps its order across a restart. The other
 * shelves have no such timestamp, so theirs come from arrival memory: a shelf
 * change re-enters at the top, and anything short of it leaves the row put.
 */
function shelfEnteredAt(
  thread: PluginSidebarThread,
  shelf: InboxShelf,
  sort: ResolvedSort,
): number {
  const exact =
    shelf === "snoozed"
      ? sort.snoozedAtFor(thread)
      : shelf === "settled"
        ? thread.archivedAt
        : shelf === "blocked"
          ? blockedAt(thread, sort.blocked)
          : null;
  const seed =
    exact ??
    (shelf === "nextAction" || shelf === "pinned" || shelf === "captains"
      ? thread.latestAttentionAt
      : thread.updatedAt);
  // Track parked shelves too, so leaving one restamps the next arrival.
  const tracked = sort.arrivals.enteredAt(thread.id, shelf, seed, sort.now);
  return exact ?? tracked;
}

function createInboxNode(
  thread: PluginSidebarThread,
  lifecycleFor: (thread: PluginSidebarThread) => InboxLifecycle,
  sort: ResolvedSort,
): InboxThreadNode {
  const lifecycle = thread.isArchived ? "settled" : lifecycleFor(thread);
  const shelf = ownShelf(thread, lifecycle, sort);
  return {
    thread,
    lifecycle,
    children: [],
    shelf,
    shelfEnteredAt: shelfEnteredAt(thread, shelf, sort),
    // bb's own pinned order, shared with the built-in sidebar's drag order.
    pinOrderKey: thread.isPinned ? thread.pinSortKey : null,
    statusThread: thread,
    hasUnread: hasUnreadReply(thread),
  };
}

// Drop the same edge in every page order, considering only cycle members.
function cycleRoot(parents: ReadonlyMap<string, string>, start: string): string {
  let root = start;
  for (let id = parents.get(start); id && id !== start; id = parents.get(id)) {
    if (id < root) root = id;
  }
  return root;
}

/**
 * Each node's displayed parent. A child shows under its parent only when both
 * share a lifecycle; the threads themselves stay linked in bb. A settled child
 * whose parent is off the Settled shelf shows under its nearest ancestor on
 * it. A Captain thread is always a root on the Captains shelf, never buried
 * under another thread.
 */
function linkedParentIds(
  nodes: ReadonlyMap<string, InboxThreadNode>,
  captainIds: ReadonlySet<string>,
  lineage: LineageLookup,
): Map<string, string> {
  const parents = new Map<string, string>();
  for (const node of nodes.values()) {
    if (node.lifecycle === "active" && captainIds.has(node.thread.id)) continue;
    const parentId =
      node.lifecycle === "settled"
        ? lineageOf(node.thread, lineage).ancestors.find(
            ({ id }) => nodes.get(id)?.lifecycle === "settled",
          )?.id
        : effectiveParentThreadId(node.thread);
    if (
      parentId &&
      parentId !== node.thread.id &&
      nodes.get(parentId)?.lifecycle === node.lifecycle
    ) {
      parents.set(node.thread.id, parentId);
    }
  }
  const resolved = new Set<string>();
  for (const id of nodes.keys()) {
    const path = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor !== undefined && !resolved.has(cursor)) {
      if (path.has(cursor)) {
        parents.delete(cycleRoot(parents, cursor));
        break;
      }
      path.add(cursor);
      cursor = parents.get(cursor);
    }
    for (const entry of path) resolved.add(entry);
  }
  return parents;
}

function aggregateFamilies(roots: readonly InboxThreadNode[]): void {
  const preorder: InboxThreadNode[] = [];
  const stack = [...roots];
  while (stack.length) {
    const node = stack.pop()!;
    node.children.sort(
      (a, b) => a.thread.createdAt - b.thread.createdAt || a.thread.id.localeCompare(b.thread.id),
    );
    preorder.push(node);
    stack.push(...node.children);
  }
  for (let index = preorder.length - 1; index >= 0; index--) {
    const node = preorder[index]!;
    for (const child of node.children) {
      // Long-lived threads (Captains) coordinate crew that report back to them
      // rather than directly to the user; a crew thread left unread by a
      // recovered error (e.g. host restart) must not pin a permanent dot on
      // the Captain row. Live status (working, waiting-for-input) still rolls
      // up via `statusThread`.
      if (!isLongLivedThread(node.thread)) node.hasUnread ||= child.hasUnread;
      if (statusPriority(child.statusThread) > statusPriority(node.statusThread))
        node.statusThread = child.statusThread;
      // A settled family sorts by the newest settle in it.
      if (node.shelf === "settled")
        node.shelfEnteredAt = Math.max(node.shelfEnteredAt, child.shelfEnteredAt);
    }
    // A pinned node's own key already decides the family — bb never lists a
    // thread under a pinned ancestor — so descendants only contribute when
    // the node itself is unpinned, and then their most prominent key wins.
    node.pinOrderKey ??= node.children.reduce<string | null>(
      (best, child) => minPinOrderKey(best, child.pinOrderKey),
      null,
    );
    node.shelf = familyShelf(node);
  }
}

/**
 * The shelf a family started by SlopCop, or put on Automation by the user,
 * keeps to while nobody has to act on it; null for the user's own work. Pass
 * the family's root.
 */
export function unattendedShelf(
  root: Pick<PluginSidebarThread, "id" | "originPluginId">,
  automationIds: ReadonlySet<string>,
): "automation" | "slopcop" | null {
  if (automationIds.has(root.id)) return "automation";
  return root.originPluginId === SLOPCOP_PLUGIN_ID ? "slopcop" : null;
}

/**
 * SlopCop's automated reviews and triages share one shelf, and the threads the
 * user shelved on Automation share another, apart from the user's own work,
 * whether they run or rest. Only the family's root decides: a SlopCop thread
 * nested under the user's work still counts toward that family like any
 * child. A raised hand stays in Next Action and a blocked mark in Blocked,
 * where a folded shelf cannot hide it.
 */
function rootShelf(node: InboxThreadNode, automationIds: ReadonlySet<string>): InboxShelf {
  const shelf = unattendedShelf(node.thread, automationIds);
  if (shelf === null) return node.shelf;
  if (node.shelf === "waiting") return shelf;
  return node.shelf === "nextAction" && statusPriority(node.statusThread) < 5 ? shelf : node.shelf;
}

/** The earlier of two pin sort keys; a null loses to any known key. */
function minPinOrderKey(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return left < right ? left : right;
}

/**
 * A family is one unit of work. Any live descendant keeps the whole family in
 * waiting; only a raised hand somewhere in the family brings it back to the
 * user, and a pinned descendant pins the family. A blocked mark moves the
 * family only when it is the root's own.
 */
function familyShelf(node: InboxThreadNode): InboxShelf {
  // The Captains shelf folds, so a raised hand anywhere in a Captain's family
  // rises to Next Action rather than hiding behind a folded shelf.
  if (node.shelf === "captains") {
    return statusPriority(node.statusThread) >= 5 ? "nextAction" : "captains";
  }
  const blocked = node.shelf === "blocked";
  if (node.shelf !== "nextAction" && node.shelf !== "waiting" && !blocked) {
    return node.children.some((child) => child.shelf === "pinned") ? "pinned" : node.shelf;
  }
  if (node.children.some((child) => child.shelf === "pinned")) return "pinned";
  const needsUser =
    node.thread.hasPendingInteraction ||
    node.children.some(
      (child) => child.shelf === "nextAction" && statusPriority(child.statusThread) >= 5,
    );
  if (needsUser) return "nextAction";
  const working =
    node.shelf === "waiting" || node.children.some((child) => child.shelf === "waiting");
  return working ? "waiting" : blocked ? "blocked" : "nextAction";
}

function familyComparator() {
  const shelfOrder: Record<InboxShelf, number> = {
    pinned: 0,
    captains: 1,
    blocked: 2,
    nextAction: 3,
    waiting: 4,
    slopcop: 5,
    automation: 6,
    snoozed: 7,
    settled: 8,
    archived: 9,
  };
  // One comparator for every shelf: the family's shelf, then its place on
  // it — Pinned and Captains follow bb's pin order when pinned, the rest take
  // most recent arrival first — then creation time and id.
  return (a: InboxThreadNode, b: InboxThreadNode) => {
    const shelfDelta = shelfOrder[a.shelf] - shelfOrder[b.shelf];
    if (shelfDelta !== 0) return shelfDelta;
    if (a.shelf === "pinned" || a.shelf === "captains") {
      const pinDelta = comparePinOrderKeys(a.pinOrderKey, b.pinOrderKey);
      if (pinDelta !== 0) return pinDelta;
    }
    return (
      b.shelfEnteredAt - a.shelfEnteredAt ||
      b.thread.createdAt - a.thread.createdAt ||
      a.thread.id.localeCompare(b.thread.id)
    );
  };
}

/** Known keys first; an unloaded one keeps its arrival place below them. */
function comparePinOrderKeys(a: string | null, b: string | null): number {
  if (a === null) return b === null ? 0 : 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildInboxTree(
  threads: readonly PluginSidebarThread[],
  lifecycleFor: (thread: PluginSidebarThread) => InboxLifecycle,
  sort: InboxSort = {},
): InboxThreadNode[] {
  const resolved: ResolvedSort = {
    arrivals: sort.arrivals ?? createShelfArrivals(),
    snoozedAtFor: sort.snoozedAtFor ?? (() => null),
    now: sort.now ?? Date.now(),
    captainIds: sort.captainIds ?? NO_CAPTAINS,
    automationIds: sort.automationIds ?? NO_AUTOMATIONS,
    blocked: sort.blocked ?? NO_MARKS,
  };
  const nodes = new Map(
    threads.map((thread) => [thread.id, createInboxNode(thread, lifecycleFor, resolved)]),
  );
  const parents = linkedParentIds(
    nodes,
    resolved.captainIds,
    sort.lineage ?? ((id) => nodes.get(id)?.thread),
  );
  const roots: InboxThreadNode[] = [];
  for (const node of nodes.values()) {
    const parentId = parents.get(node.thread.id);
    if (parentId) nodes.get(parentId)!.children.push(node);
    else roots.push(node);
  }
  aggregateFamilies(roots);
  for (const root of roots) root.shelf = rootShelf(root, resolved.automationIds);
  return roots.sort(familyComparator());
}

type PendingInboxRow = Omit<VisibleInboxRow, "expanded" | "statusThread" | "isUnread"> & {
  underLongLived: boolean;
};

/**
 * A row's unread dot. Expanded crew rows match their Captain parent: crew
 * threads left unread by recovered errors do not show one.
 */
function rowIsUnread(node: InboxThreadNode, expanded: boolean, underLongLived: boolean): boolean {
  if (underLongLived) return false;
  return expanded ? hasUnreadReply(node.thread) : node.hasUnread;
}

/** The tree guides a child of `row` draws: one digit per open ancestor. */
function childGuides(row: PendingInboxRow): string {
  if (row.depth === 0) return "";
  return row.guides + (row.lastChild ? "0" : "1");
}

export function visibleInboxRows(
  roots: readonly InboxThreadNode[],
  collapsed: ReadonlySet<string>,
): VisibleInboxRow[] {
  const rows: VisibleInboxRow[] = [];
  const stack = roots
    .map((node) => ({
      node,
      depth: 0,
      parentId: null,
      parentProjectId: null,
      guides: "",
      lastChild: false,
      underLongLived: false,
    }))
    .reverse() as PendingInboxRow[];
  while (stack.length) {
    const row = stack.pop()!;
    const children = row.node.children;
    const expanded = children.length > 0 && !collapsed.has(row.node.thread.id);
    const { underLongLived, ...visibleRow } = row;
    rows.push({
      ...visibleRow,
      expanded,
      statusThread: expanded ? row.node.thread : row.node.statusThread,
      isUnread: rowIsUnread(row.node, expanded, underLongLived),
    });
    if (!expanded) continue;
    const childUnderLongLived = underLongLived || isLongLivedThread(row.node.thread);
    const guides = childGuides(row);
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push({
        underLongLived: childUnderLongLived,
        node: children[index]!,
        depth: row.depth + 1,
        parentId: row.node.thread.id,
        parentProjectId: row.node.thread.projectId,
        guides,
        lastChild: index === children.length - 1,
      });
    }
  }
  return rows;
}

/** Every node in the forest with the id of the node above it, or null at a root. */
function indexTree(
  roots: readonly InboxThreadNode[],
): Map<string, { node: InboxThreadNode; parentId: string | null }> {
  const index = new Map<string, { node: InboxThreadNode; parentId: string | null }>();
  const stack = roots.map((node) => ({ node, parentId: null as string | null }));
  while (stack.length) {
    const entry = stack.pop()!;
    index.set(entry.node.thread.id, entry);
    for (const child of entry.node.children)
      stack.push({ node: child, parentId: entry.node.thread.id });
  }
  return index;
}

/** The ids of every row drawn with children under it. */
export function drawnFamilyIds(roots: readonly InboxThreadNode[]): string[] {
  return [...indexTree(roots).values()].flatMap(({ parentId }) => parentId ?? []);
}

/**
 * Whether dropping `sourceId` onto `targetId` may nest it there: both rows are
 * in the forest and the same project, the source is not a long-lived Captain
 * (Captains stay top-level), the target is not the source, not its current
 * parent (a no-op), and not somewhere inside its family (a cycle).
 */
export function nestDropAllowed(
  roots: readonly InboxThreadNode[],
  sourceId: string,
  targetId: string,
  captainIds: ReadonlySet<string> = NO_CAPTAINS,
): boolean {
  if (sourceId === targetId) return false;
  const index = indexTree(roots);
  const source = index.get(sourceId);
  const target = index.get(targetId);
  if (source === undefined || target === undefined) return false;
  if (isLongLivedThread(source.node.thread) || captainIds.has(sourceId)) return false;
  if (source.node.thread.projectId !== target.node.thread.projectId) return false;
  if (source.parentId === targetId) return false;
  for (
    let cursor = target.parentId;
    cursor !== null;
    cursor = index.get(cursor)?.parentId ?? null
  ) {
    if (cursor === sourceId) return false;
  }
  return true;
}

/**
 * Whether dropping `sourceId` onto the project header for `projectId` may
 * lift it to the top level: it belongs to that project and has a parent.
 */
export function unnestDropAllowed(
  roots: readonly InboxThreadNode[],
  sourceId: string,
  projectId: string,
): boolean {
  const source = indexTree(roots).get(sourceId);
  return (
    source !== undefined && source.parentId !== null && source.node.thread.projectId === projectId
  );
}
