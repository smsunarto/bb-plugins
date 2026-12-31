import type { InboxShelf, VisibleInboxRow } from "./inbox-tree.ts";
import { groupCollapseKey, type ProjectGroup } from "./project-groups.ts";
// Shared by the independently mounted navigation header and thread list.
export const grid = 4;
export const shelfInset = 8 * grid;
export const compactShelfInset = 10 * grid;
export const depthStep = 4 * grid;

/**
 * The list as the window sees it: every shelf header, project header and row
 * in the order they draw, flattened. Headers always mount; only rows are
 * windowed. The flat order is what the virtualizer measures and places, so
 * the render must walk the same shelves, groups and rows in the same order.
 */
export type InboxWindowItem =
  | { kind: "shelf"; key: string; shelf: InboxShelf }
  | { kind: "group"; key: string }
  | { kind: "row"; key: string; row: VisibleInboxRow; shelf: InboxShelf };

/** One shelf as the list draws it. */
export interface InboxShelfLayout {
  shelf: InboxShelf;
  /** False folds the shelf to its header. */
  expanded: boolean;
  groups: readonly ProjectGroup[];
}

export interface InboxWindowLayout {
  items: readonly InboxWindowItem[];
  /** A shelf's or a group's header index, keyed by `shelfKey` or `groupCollapseKey`. */
  headerIndex: ReadonlyMap<string, number>;
  /** The index of the first row under a group, or under an ungrouped shelf. */
  rowsStart: ReadonlyMap<string, number>;
  /**
   * The threads a selection can hold: every one on an open shelf in list
   * order. A folded group's are in it, since its header stands for them; a
   * folded Shelved's are not, since that header selects nothing.
   */
  threadIds: readonly string[];
}

export function shelfKey(shelf: InboxShelf): string {
  return `shelf:${shelf}`;
}

/**
 * How a shelf's groups draw: flat, every group but Shelved folds into the
 * shelf's own row list, ahead of Shelved, which keeps its header either way.
 */
function drawnGroups(groups: readonly ProjectGroup[], grouped: boolean): readonly ProjectGroup[] {
  if (grouped) return groups;
  const custom = groups.filter((group) => group.customGroup !== undefined);
  const flat = groups.filter((group) => group.shelved !== true && group.customGroup === undefined);
  const flatRows = flat.flatMap((group) => group.rows);
  return [
    ...custom,
    ...(flatRows.length > 0 || custom.length === 0
      ? [
          {
            projectId: "",
            rows: flatRows,
            families: 0,
            attention: 0,
            ungrouped: true,
          },
        ]
      : []),
    ...groups.filter((group) => group.shelved === true),
  ];
}

export function buildInboxWindow(
  shelves: readonly InboxShelfLayout[],
  grouped: boolean,
  groupExpanded: (key: string) => boolean,
): InboxWindowLayout {
  const items: InboxWindowItem[] = [];
  const headerIndex = new Map<string, number>();
  const rowsStart = new Map<string, number>();
  const threadIds: string[] = [];
  const pushRows = (shelf: InboxShelf, key: string, rows: readonly VisibleInboxRow[]) => {
    rowsStart.set(key, items.length);
    for (const row of rows) {
      items.push({ kind: "row", key: `row:${row.node.thread.id}`, row, shelf });
    }
  };
  const pushGroup = (shelf: InboxShelf, group: ProjectGroup) => {
    if (group.shelved !== true || groupExpanded(groupCollapseKey(shelf, group.projectId))) {
      for (const row of group.rows) threadIds.push(row.node.thread.id);
    }
    if (group.ungrouped) {
      pushRows(shelf, shelfKey(shelf), group.rows);
      return;
    }
    const key = groupCollapseKey(shelf, group.projectId);
    headerIndex.set(key, items.length);
    items.push({ kind: "group", key });
    if (groupExpanded(key)) pushRows(shelf, key, group.rows);
  };
  for (const { shelf, expanded, groups } of shelves) {
    // Archived's header always draws: what is in it is not known until it opens.
    if (groups.length === 0 && shelf !== "archived") continue;
    headerIndex.set(shelfKey(shelf), items.length);
    items.push({ kind: "shelf", key: shelfKey(shelf), shelf });
    if (!expanded) continue;
    for (const group of drawnGroups(groups, grouped)) pushGroup(shelf, group);
  }
  return { items, headerIndex, rowsStart, threadIds };
}

/**
 * A container's rows as they draw: each row mounted or standing in a
 * one-row placeholder, and each run of rows with nothing mounted folded into
 * one placeholder. `from` and `to` are offsets into the container, `to`
 * exclusive.
 */
export type InboxWindowSegment =
  | {
      kind: "row";
      offset: number;
      /** False draws a one-row placeholder: only rows in its family mount. */
      mounted: boolean;
      /**
       * The row's children, which draw in their own sliding panel so a
       * family folds the way a group does. Null for a row without children;
       * empty while the family is folded.
       */
      family: InboxWindowSegment[] | null;
    }
  | { kind: "placeholder"; from: number; to: number };

/**
 * Splits a container's rows, flat from index `start` in tree order, into the
 * nested segments they draw as. `depths` holds each row's depth; a row's
 * family is the rows after it that sit deeper. A placeholder never reaches
 * into a family with a mounted row, so DOM order stays the flat order bb's
 * next/previous-thread keys walk.
 */
export function windowSegments(
  start: number,
  depths: readonly number[],
  hasFamily: (offset: number) => boolean,
  mounted: ReadonlySet<number>,
): InboxWindowSegment[] {
  const count = depths.length;
  // ends[i]: the offset just past row i's family.
  const ends = Array.from({ length: count }, () => count);
  const open: number[] = [];
  for (let offset = 0; offset < count; offset += 1) {
    while (open.length && depths[open.at(-1)!]! >= depths[offset]!) ends[open.pop()!] = offset;
    open.push(offset);
  }
  // mountedBefore[i]: mounted rows among the first i.
  const mountedBefore = [0];
  for (let offset = 0; offset < count; offset += 1) {
    mountedBefore.push(mountedBefore[offset]! + (mounted.has(start + offset) ? 1 : 0));
  }
  const level = (from: number, to: number): InboxWindowSegment[] => {
    const segments: InboxWindowSegment[] = [];
    let run: { kind: "placeholder"; from: number; to: number } | null = null;
    for (let offset = from; offset < to; offset = ends[offset]!) {
      const end = ends[offset]!;
      if (mountedBefore[end] === mountedBefore[offset]) {
        if (run) run.to = end;
        else segments.push((run = { kind: "placeholder", from: offset, to: end }));
        continue;
      }
      run = null;
      segments.push({
        kind: "row",
        offset,
        mounted: mounted.has(start + offset),
        family: hasFamily(offset) ? level(offset + 1, end) : null,
      });
    }
    return segments;
  };
  return level(0, count);
}

/**
 * bb's next/previous-thread keys walk the mounted row anchors and, for rows a
 * window leaves out, the `data-sidebar-windowed-nav` placeholders between
 * them: space-separated `threadId:projectId` pairs in list order.
 */
export function encodeWindowedNav(rows: readonly VisibleInboxRow[]): string {
  return rows.map(({ node }) => `${node.thread.id}:${node.thread.projectId}`).join(" ");
}

/**
 * bb numbers its jump keys over the first nine mounted row anchors in DOM
 * order. Keeping the list's first nine rows mounted keeps ⌘1–⌘9 on the same
 * threads they reach with every row mounted, wherever the list is scrolled.
 */
export const JUMP_KEY_ROWS = 9;

/**
 * Rows that stay mounted outside the window: the jump-key rows, and any the
 * user is working with (the open thread, the row being dragged, the row that
 * holds focus, such as an open rename).
 */
export function pinnedRowIndexes(
  items: readonly InboxWindowItem[],
  threadIds: readonly (string | null | undefined)[],
): number[] {
  const wanted = new Set(threadIds.filter((id): id is string => typeof id === "string"));
  const pinned: number[] = [];
  let rows = 0;
  items.forEach((item, index) => {
    if (item.kind !== "row") return;
    if (rows < JUMP_KEY_ROWS || wanted.has(item.row.node.thread.id)) pinned.push(index);
    rows += 1;
  });
  return pinned;
}

/** The viewport facts an item's height depends on. */
/**
 * Whether a shelf's header folds it. Pinned and Next Action always show
 * (thread-inbox.tsx useShelfWindow); every other shelf folds.
 */
export function shelfFolds(shelf: InboxShelf): boolean {
  return shelf !== "pinned" && shelf !== "nextAction";
}

export interface InboxItemSizeContext {
  /** bb's compact (phone-width) sidebar layout. */
  isCompactViewport: boolean;
  /** `(pointer: coarse)`: rows, project headers and folding shelf toggles grow to 44px, at every width. */
  isCoarsePointer: boolean;
}

/**
 * A first guess at an item's height, margin included, for rows that have not
 * mounted yet. The numbers mirror the stylesheet (app.css, the row
 * components); a mounted item is measured and its real height replaces this.
 */
export function estimateInboxItemSize(
  item: InboxWindowItem,
  { isCompactViewport, isCoarsePointer }: InboxItemSizeContext,
): number {
  const gap = grid;
  // Compact rows always have the same tap target, including with a paired mouse.
  const rowHeight = isCompactViewport || isCoarsePointer ? 44 : 32;

  switch (item.kind) {
    case "shelf":
      if (isCompactViewport) return 44 + gap;
      // 8px above the section row: a folding shelf's toggle is a target, a
      // plain label stays 32px.
      return 8 + (shelfFolds(item.shelf) ? rowHeight : 32);
    case "group":
    case "row":
      return rowHeight + gap;
  }
}
