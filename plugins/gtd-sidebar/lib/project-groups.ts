import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { arrayMove } from "@dnd-kit/sortable";
import type { InboxShelf, InboxThreadNode, VisibleInboxRow } from "./inbox-tree.ts";
import { heldReason } from "./held.ts";
import { isLongLivedThread } from "./long-lived.ts";
import type { CustomGroupMeta } from "./thread-groups.ts";

export interface ProjectGroup {
  projectId: string;
  rows: VisibleInboxRow[];
  /** Root families in the group, whatever their children's projects. */
  families: number;
  /** Families whose status asks for the user. */
  attention: number;
  /** True when these rows draw flat on the shelf with no project folder header. */
  ungrouped?: boolean;
  /**
   * True for the Captains shelf's Shelved group: the Captains the user hid,
   * under their own header whether or not the list groups by project.
   */
  shelved?: boolean;
  /** Present for a user-created cross-project thread group. */
  customGroup?: CustomGroupMeta;
}

/** The Shelved group's id in its shelf; never a bb project id, which starts `proj_`. */
export const SHELVED_GROUP_ID = "shelved";

/** True for a group under a project's own header: neither drawn flat, custom, nor Shelved. */
export function isProjectGroup(group: ProjectGroup): boolean {
  return group.ungrouped !== true && group.shelved !== true && group.customGroup === undefined;
}

/** A shelf's groups drawn flat: custom groups keep their headers, remaining rows flatten ahead of Shelved. */
export function splitShelvedGroup(groups: readonly ProjectGroup[]): {
  custom: ProjectGroup[];
  flat: VisibleInboxRow[];
  shelved: ProjectGroup | undefined;
} {
  const custom: ProjectGroup[] = [];
  const flat: VisibleInboxRow[] = [];
  let shelved: ProjectGroup | undefined;
  for (const group of groups) {
    if (group.customGroup !== undefined) custom.push(group);
    else if (group.shelved === true) shelved = group;
    else flat.push(...group.rows);
  }
  return { custom, flat, shelved };
}

/**
 * The hidden Captains the Shelved group holds: those whose last confirmed
 * Needs you count is 0. One with an item, or whose count is not known yet,
 * stays in the main list, so hiding never buries something waiting on the
 * user and an unanswered count never moves a row.
 */
export function shelvedCaptainIds(
  hiddenIds: ReadonlySet<string>,
  confirmedNeedsYou: Readonly<Record<string, number>>,
): ReadonlySet<string> {
  if (hiddenIds.size === 0) return hiddenIds;
  const shelved = [...hiddenIds].filter((id) => confirmedNeedsYou[id] === 0);
  return shelved.length === hiddenIds.size ? hiddenIds : new Set(shelved);
}

/**
 * The confirmed Needs you count of each hidden Captain: Captain's answer
 * where it has one, else the last confirmed count. Returns `previous` when
 * nothing changed, so a render that changes no count keeps its identity.
 */
export function confirmNeedsYou(
  previous: Readonly<Record<string, number>>,
  answered: Readonly<Record<string, number>> | undefined,
  hiddenIds: ReadonlySet<string>,
): Readonly<Record<string, number>> {
  const next: Record<string, number> = {};
  for (const id of hiddenIds) {
    const count = answered?.[id] ?? previous[id];
    if (typeof count === "number") next[id] = count;
  }
  const keys = Object.keys(next);
  const same =
    keys.length === Object.keys(previous).length && keys.every((id) => previous[id] === next[id]);
  return same ? previous : next;
}

/**
 * Moves the families whose root the user hid out of a shelf's rows into one
 * trailing Shelved group, counted the way a project group is. Returns the
 * rows left to show, and the group, null when nothing is hidden.
 */
export function shelveHiddenFamilies(
  rows: readonly VisibleInboxRow[],
  hiddenIds: ReadonlySet<string>,
): { shown: VisibleInboxRow[]; shelved: ProjectGroup | null } {
  const shown: VisibleInboxRow[] = [];
  const hidden: VisibleInboxRow[] = [];
  let into = shown;
  for (const row of rows) {
    if (row.depth === 0) into = hiddenIds.has(row.node.thread.id) ? hidden : shown;
    into.push(row);
  }
  if (hidden.length === 0) return { shown, shelved: null };
  return {
    shown,
    shelved: {
      projectId: SHELVED_GROUP_ID,
      rows: hidden,
      families: hidden.filter((row) => row.depth === 0).length,
      // Its header counts Captains: unread replies are not Needs you.
      attention: 0,
      shelved: true,
    },
  };
}

/** True when the row's status glyph says the user is needed. */
export function needsUser(thread: PluginSidebarThread): boolean {
  return (
    thread.hasPendingInteraction ||
    thread.isUnread ||
    thread.indicator === "waiting-for-input" ||
    thread.indicator === "unread-error" ||
    thread.indicator === "unread-success"
  );
}

/**
 * True when a root family needs the user while its project group is folded.
 * Long-lived parents (Captains) ignore crew `isUnread` so a running crew child
 * with a stale recovered-error unread flag does not inflate the group count.
 */
function familyNeedsUser(node: InboxThreadNode): boolean {
  const status = node.statusThread;
  const reader = isLongLivedThread(node.thread) ? node.thread : status;
  return (
    status.hasPendingInteraction ||
    status.indicator === "waiting-for-input" ||
    status.indicator === "unread-error" ||
    status.indicator === "unread-success" ||
    // A thread whose next turn is held in line waits, whatever it left unread.
    (reader.isUnread && heldReason(reader) === undefined)
  );
}

/**
 * One group per root project, in bb's project order: the `projects` array the
 * host hands the sidebar is already sorted by each project's `sortKey`, so
 * every shelf — and `bb project list` — agrees on one canonical order and a
 * reorder made from any group header lands identically everywhere. Rows
 * inside a group keep the shelf's own sort, and children follow their root
 * whatever project they belong to.
 *
 * Threads without a real project (bb files them under the implicit personal
 * project) are the exception: their group always trails the project groups,
 * and bb will not reorder the personal project, so nothing can move it.
 * A project missing from the order — a stale thread view, mostly — sorts
 * after every known project and before the personal one.
 */
function ensureNamedGroup(groups: Map<string, ProjectGroup>, projectId: string): ProjectGroup {
  let group = groups.get(projectId);
  if (group === undefined) {
    group = { projectId, rows: [], families: 0, attention: 0 };
    groups.set(projectId, group);
  }
  return group;
}

export function groupRowsByProject(
  rows: readonly VisibleInboxRow[],
  projectOrder: readonly string[] = [],
  isProjectless: (projectId: string) => boolean = () => false,
  isUngrouped: (projectId: string) => boolean = () => false,
): ProjectGroup[] {
  const groups = new Map<string, ProjectGroup>();
  let ungrouped: ProjectGroup | null = null;
  let current: ProjectGroup | null = null;
  for (const row of rows) {
    if (row.depth === 0 || current === null) {
      const projectId = row.node.thread.projectId;
      if (isUngrouped(projectId)) {
        ungrouped ??= { projectId: "", rows: [], families: 0, attention: 0, ungrouped: true };
        current = ungrouped;
      } else {
        current = ensureNamedGroup(groups, projectId);
      }
      current.families += 1;
      // The family's loudest status, not the root's own: the count shows while
      // the group is folded, where the whole family is out of sight.
      if (familyNeedsUser(row.node)) current.attention += 1;
    }
    current.rows.push(row);
  }
  const rank = new Map(projectOrder.map((projectId, index) => [projectId, index]));
  // Stable, so projects missing from the order keep their row order.
  const ordered = [...groups.values()].sort(
    (a, b) =>
      (rank.get(a.projectId) ?? projectOrder.length) -
      (rank.get(b.projectId) ?? projectOrder.length),
  );
  return [
    ...(ungrouped === null ? [] : [ungrouped]),
    ...ordered.filter((group) => !isProjectless(group.projectId)),
    ...ordered.filter((group) => isProjectless(group.projectId)),
  ];
}

export type ProjectMoveDirection = "up" | "down";

/**
 * `bb.sdk.projects.reorder` arguments for moving a project past the group
 * next to it in one shelf.
 *
 * The neighbour is the adjacent group in the shelf, so one click is one
 * visible move; the anchors come from bb's full project order, so the write
 * lands the same no matter which shelf it was made from. Null when the move
 * cannot run: no group on that side, or either project is missing from bb's
 * order — the personal project is never in it, which is what keeps it pinned
 * to the bottom and immovable.
 */
export function projectReorderArgs(
  projectId: string,
  direction: ProjectMoveDirection,
  shelfOrder: readonly string[],
  projectOrder: readonly string[],
): { previousProjectId: string | null; nextProjectId: string | null } | null {
  if (!projectOrder.includes(projectId)) return null;
  const at = shelfOrder.indexOf(projectId);
  const neighbourId =
    at < 0 ? undefined : direction === "up" ? shelfOrder[at - 1] : shelfOrder[at + 1];
  if (neighbourId === undefined) return null;
  const to = projectOrder.indexOf(neighbourId);
  if (to < 0) return null;
  // `at` and `to` order the same way — shelf order is project order filtered
  // to the groups it shows — so the moved id can never sit on the picked side
  // of the neighbour.
  return direction === "up"
    ? { previousProjectId: projectOrder[to - 1] ?? null, nextProjectId: neighbourId }
    : { previousProjectId: neighbourId, nextProjectId: projectOrder[to + 1] ?? null };
}

export type ProjectDropEdge = "before" | "after";

/**
 * Which side of the drop target the dragged group lands on. In a vertical
 * sortable list `arrayMove` seats the dragged item at the target's index, so
 * dropping onto a group below it lands after that group and onto one above
 * lands before it. Null when either index is unknown or the drop is on the
 * dragged group itself.
 */
export function projectDropEdge(activeIndex: number, overIndex: number): ProjectDropEdge | null {
  if (activeIndex < 0 || overIndex < 0 || activeIndex === overIndex) return null;
  return activeIndex < overIndex ? "after" : "before";
}

/**
 * `bb.sdk.projects.reorder` arguments for a group header dropped onto another
 * group in a shelf — the drag counterpart of `projectReorderArgs`.
 *
 * `edge` is the side of `overProjectId` the header lands on, and the anchors
 * come from bb's full project order, so a project the shelf does not show is
 * jumped identically from every shelf. Null when the drop cannot run: either
 * project missing from bb's order (the personal project is never in it), the
 * header dropped on itself, or the spot it would land is the one it already
 * holds.
 */
export function projectDropReorderArgs(
  projectId: string,
  overProjectId: string,
  edge: ProjectDropEdge,
  projectOrder: readonly string[],
): { previousProjectId: string | null; nextProjectId: string | null } | null {
  const from = projectOrder.indexOf(projectId);
  const to = projectOrder.indexOf(overProjectId);
  if (from < 0 || to < 0 || from === to) return null;
  const without = projectOrder.filter((id) => id !== projectId);
  const at = to > from ? to - 1 : to;
  const insertAt = edge === "before" ? at : at + 1;
  // insertAt in the shortened order is also the dragged project's own slot,
  // so equality means the drop asks for the place it already has.
  if (insertAt === from) return null;
  return {
    previousProjectId: without[insertAt - 1] ?? null,
    nextProjectId: without[insertAt] ?? null,
  };
}

/**
 * The order a resolved drop predicts: the dragged project moved to the slot
 * the anchors describe. Drawn in place of bb's order until the host's
 * project-order-changed publish lands — the prediction every shelf mirrors —
 * and dropped the moment the real order arrives.
 */
export function applyProjectMove(
  projectOrder: readonly string[],
  projectId: string,
  args: { previousProjectId: string | null; nextProjectId: string | null },
): string[] {
  const without = projectOrder.filter((id) => id !== projectId);
  const insertAt =
    args.nextProjectId === null ? without.length : without.indexOf(args.nextProjectId);
  return arrayMove([...projectOrder], projectOrder.indexOf(projectId), insertAt);
}

/**
 * Settle one optimistic project move from bb's authoritative response. The
 * identity check keeps a slower response from replacing a newer drag.
 */
export function settleProjectOrderOverride(
  current: readonly string[] | null,
  optimistic: readonly string[],
  canonical: readonly string[] | null,
): readonly string[] | null {
  return current === optimistic ? canonical : current;
}

/**
 * A dropped group's predicted order, made against bb's order at the time of
 * the drop. It stands in for bb's order until bb republishes `projects`.
 */
export interface ProjectOrderOverride {
  readonly base: readonly string[];
  readonly order: readonly string[];
}

/** The order to draw: the override while bb's order is the one it was made against. */
export function overriddenProjectOrder(
  override: ProjectOrderOverride | null,
  projectOrder: readonly string[],
): readonly string[] {
  return override?.base === projectOrder ? override.order : projectOrder;
}

/**
 * Settle the drop made against `base` from bb's response. An override made
 * against another order, or by a newer drop, is left alone.
 */
export function settleProjectOrderDrop(
  current: ProjectOrderOverride | null,
  base: readonly string[],
  optimistic: readonly string[],
  canonical: readonly string[] | null,
): ProjectOrderOverride | null {
  if (current?.base !== base) return current;
  const settled = settleProjectOrderOverride(current.order, optimistic, canonical);
  if (settled === current.order) return current;
  return settled === null ? null : { base, order: settled };
}

export function groupCollapseKey(shelf: InboxShelf, projectId: string): string {
  return `${shelf}\0${projectId}`;
}

/** Extracts the project or custom group id from a `groupCollapseKey`. */
export function groupIdFromCollapseKey(key: string): string | null {
  const sep = key.indexOf("\0");
  return sep === -1 ? null : key.slice(sep + 1);
}

/**
 * Only the Captains shelf's Shelved group starts folded: hiding a Captain is
 * asking not to see it.
 */
export function groupStartsCollapsed(key: string): boolean {
  return key === groupCollapseKey("captains", SHELVED_GROUP_ID);
}

const NO_UNGROUPED_PROJECTS: ReadonlySet<string> = new Set();

/** Group headers earn their space only once a second grouped project shows up. */
export function shouldGroupByProject(
  shelves: Readonly<Record<InboxShelf, readonly VisibleInboxRow[]>>,
  ungroupedProjectIds: ReadonlySet<string> = NO_UNGROUPED_PROJECTS,
): boolean {
  const projectIds = new Set<string>();
  for (const [shelf, rows] of Object.entries(shelves)) {
    // Captains and Captain-holding projects draw flat without folder headers,
    // so they never earn group headers for the remaining shelves.
    // Archived is flat too, and opening it must not regroup the shelves above.
    if (shelf === "captains" || shelf === "archived") continue;
    for (const row of rows) {
      if (row.depth === 0 && !ungroupedProjectIds.has(row.node.thread.projectId)) {
        projectIds.add(row.node.thread.projectId);
      }
      if (projectIds.size > 1) return true;
    }
  }
  return false;
}
