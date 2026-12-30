/**
 * Pure domain helpers for cross-project thread groups: icon catalog, urgency
 * summaries for collapsed headers, and merging custom groups into shelf groups.
 */
import type { InboxShelf, InboxThreadNode, VisibleInboxRow } from "./inbox-tree.ts";
import type { ProjectGroup } from "./project-groups.ts";
import type { ThreadGroupRecord } from "./rpc-contract.ts";
import { heldReason } from "./held.ts";
import { isThreadWorking } from "./lifecycle.ts";
import { isLongLivedThread } from "./long-lived.ts";

/** Curated icon names supported for thread groups (must exist in `components/hugeicon.tsx`). */
export const THREAD_GROUP_ICONS = [
  "Folder",
  "Layers",
  "Globe",
  "Home",
  "Bot",
  "Anchor",
  "Clock",
  "Archive",
  "Settings",
  "Pin",
] as const;

export type ThreadGroupIconName = (typeof THREAD_GROUP_ICONS)[number];

const ICON_SET: ReadonlySet<string> = new Set(THREAD_GROUP_ICONS);

export function normalizeGroupIcon(icon: string | undefined | null): ThreadGroupIconName {
  if (icon && ICON_SET.has(icon)) return icon as ThreadGroupIconName;
  return "Folder";
}

/** Urgent / working summary for a custom group header (especially when collapsed). */
export interface CustomGroupUrgency {
  /** Families needing user input/approval or with an unread error. */
  urgentCount: number;
  /** Families with unread replies or status needing attention. A reply waits while the next turn is held. */
  attentionCount: number;
  /** True when at least one member is actively working. */
  hasWorking: boolean;
  /** Most urgent tone for the collapsed indicator. */
  tone: "error" | "attention" | "working" | "none";
}

export interface CustomGroupMeta {
  group: ThreadGroupRecord;
  urgency: CustomGroupUrgency;
  /** All active root thread IDs in this group (across projects/machines). */
  memberThreadIds: readonly string[];
}

/** A reply for the user in the node's own thread, or with its children folded in anywhere under it. */
function hasOpenReply({ thread, children }: InboxThreadNode, folded: boolean): boolean {
  if (thread.isUnread && heldReason(thread) === undefined) return true;
  // A Captain's crew reports to the Captain, not to the user (`aggregateFamilies`).
  if (!folded || isLongLivedThread(thread)) return false;
  return children.some((child) => hasOpenReply(child, true));
}

export function computeCustomGroupUrgency(rows: readonly VisibleInboxRow[]): CustomGroupUrgency {
  let urgentCount = 0;
  let attentionCount = 0;
  let hasError = false;
  let hasWorking = false;

  for (const row of rows) {
    if (row.depth !== 0) continue;
    const status = row.statusThread;
    const isError = status.indicator === "unread-error";
    const isWaitingInput = status.hasPendingInteraction || status.indicator === "waiting-for-input";
    if (isError) hasError = true;
    if (isError || isWaitingInput) {
      urgentCount += 1;
      attentionCount += 1;
    } else if (hasOpenReply(row.node, !row.expanded) || status.indicator === "unread-success") {
      attentionCount += 1;
    }
    if (isThreadWorking(row.node.statusThread)) hasWorking = true;
  }

  const tone: CustomGroupUrgency["tone"] = hasError
    ? "error"
    : urgentCount > 0 || attentionCount > 0
      ? "attention"
      : hasWorking
        ? "working"
        : "none";

  return { urgentCount, attentionCount, hasWorking, tone };
}

const ACTIVE_SHELF_PRIORITY: readonly InboxShelf[] = [
  "pinned",
  "captains",
  "nextAction",
  "waiting",
  "slopcop",
  "automation",
  // Last, so a group stands in Blocked only when each of its threads put itself there.
  "blocked",
];

function highestPriorityShelf(shelves: ReadonlySet<InboxShelf>): InboxShelf {
  for (const shelf of ACTIVE_SHELF_PRIORITY) {
    if (shelves.has(shelf)) return shelf;
  }
  return "nextAction";
}

/**
 * Partitions active shelf rows into:
 * 1. Cross-project custom thread groups (kept together across projects and
 *    machines on the highest-priority active shelf of their members).
 * 2. Remaining ungrouped rows per shelf (which then pass into normal project
 *    grouping).
 *
 * Snoozed and Settled shelves stay on their own shelves so parking a thread
 * still moves it out of active work.
 */
export function partitionCustomGroups(
  shelves: Readonly<Record<InboxShelf, readonly VisibleInboxRow[]>>,
  groups: readonly ThreadGroupRecord[],
): {
  customGroupsByShelf: Record<InboxShelf, ProjectGroup[]>;
  remainingShelves: Record<InboxShelf, VisibleInboxRow[]>;
} {
  const customGroupsByShelf: Record<InboxShelf, ProjectGroup[]> = {
    pinned: [],
    captains: [],
    blocked: [],
    nextAction: [],
    waiting: [],
    slopcop: [],
    automation: [],
    snoozed: [],
    settled: [],
    archived: [],
  };
  const remainingShelves: Record<InboxShelf, VisibleInboxRow[]> = {
    pinned: [],
    captains: [],
    blocked: [],
    nextAction: [],
    waiting: [],
    slopcop: [],
    automation: [],
    snoozed: [...shelves.snoozed],
    settled: [...shelves.settled],
    archived: [...shelves.archived],
  };

  if (groups.length === 0) {
    for (const shelf of ACTIVE_SHELF_PRIORITY) {
      remainingShelves[shelf] = [...shelves[shelf]];
    }
    return { customGroupsByShelf, remainingShelves };
  }

  const groupByThreadId = new Map<string, ThreadGroupRecord>();
  for (const group of groups) {
    for (const threadId of group.threadIds) {
      groupByThreadId.set(threadId, group);
    }
  }

  // Collect families belonging to each custom group across active shelves.
  const collected = new Map<
    string,
    { group: ThreadGroupRecord; rows: VisibleInboxRow[]; shelvesSeen: Set<InboxShelf> }
  >();

  for (const shelf of ACTIVE_SHELF_PRIORITY) {
    const rows = shelves[shelf];
    let currentGroupId: string | null = null;
    for (const row of rows) {
      if (row.depth === 0) {
        const group = groupByThreadId.get(row.node.thread.id) ?? null;
        currentGroupId = group?.id ?? null;
        if (group !== null) {
          let bucket = collected.get(group.id);
          if (bucket === undefined) {
            bucket = { group, rows: [], shelvesSeen: new Set() };
            collected.set(group.id, bucket);
          }
          bucket.shelvesSeen.add(shelf);
        }
      }
      if (currentGroupId !== null) {
        collected.get(currentGroupId)!.rows.push(row);
      } else {
        remainingShelves[shelf].push(row);
      }
    }
  }

  // Place each non-empty custom group on its highest-priority active shelf,
  // preserving group creation order.
  for (const group of groups) {
    const bucket = collected.get(group.id);
    if (bucket === undefined || bucket.rows.length === 0) continue;
    const targetShelf = highestPriorityShelf(bucket.shelvesSeen);
    const urgency = computeCustomGroupUrgency(bucket.rows);
    const rootRows = bucket.rows.filter((r) => r.depth === 0);
    customGroupsByShelf[targetShelf].push({
      projectId: group.id,
      rows: bucket.rows,
      families: rootRows.length,
      attention: urgency.attentionCount,
      customGroup: {
        group,
        urgency,
        memberThreadIds: rootRows.map((r) => r.node.thread.id),
      },
    });
  }

  return { customGroupsByShelf, remainingShelves };
}
