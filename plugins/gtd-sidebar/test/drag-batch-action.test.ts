import { describe, expect, test } from "vite-plus/test";
import { computeContiguousSelection } from "../lib/drag-batch-action.ts";
import { pickNextActionThreadId } from "../lib/inbox.ts";
import { buildInboxTree, visibleInboxRows, type InboxShelf } from "../lib/inbox-tree.ts";
import {
  computeCustomGroupUrgency,
  normalizeGroupIcon,
  partitionCustomGroups,
} from "../lib/thread-groups.ts";
import type { ThreadGroupRecord } from "../lib/rpc-contract.ts";
import { makeSidebarThread } from "./helpers.ts";

describe("computeContiguousSelection", () => {
  const ordered = ["a", "b", "c", "d", "e"];
  const allEligible = new Set(ordered);

  test("selects forward contiguous range inclusive", () => {
    expect(computeContiguousSelection(ordered, "b", "d", allEligible)).toEqual(["b", "c", "d"]);
  });

  test("selects upward contiguous range in display order", () => {
    expect(computeContiguousSelection(ordered, "d", "b", allEligible)).toEqual(["b", "c", "d"]);
  });

  test("skips ineligible rows inside the dragged range", () => {
    const eligible = new Set(["a", "b", "d", "e"]); // c is e.g. a long-lived Captain
    expect(computeContiguousSelection(ordered, "a", "e", eligible)).toEqual(["a", "b", "d", "e"]);
  });

  test("falls back to anchor alone if current is absent", () => {
    expect(computeContiguousSelection(ordered, "b", "missing", allEligible)).toEqual(["b"]);
  });
});

describe("pickNextActionThreadId", () => {
  test("picks the thread after excludeThreadId, falls back to previous on last, or first if absent", () => {
    expect(pickNextActionThreadId(["a", "b", "c"])).toBe("a");
    expect(pickNextActionThreadId(["a", "b", "c"], "a")).toBe("b");
    expect(pickNextActionThreadId(["a", "b", "c"], "b")).toBe("c");
    expect(pickNextActionThreadId(["a", "b", "c"], "c")).toBe("b");
    expect(pickNextActionThreadId(["a", "b", "c"], "other")).toBe("a");
    expect(pickNextActionThreadId(["only"], "only")).toBeNull();
    expect(pickNextActionThreadId([])).toBeNull();
  });
});

describe("cross-project thread groups pure partitioning & urgency", () => {
  test("groups threads across projects and machines on the highest-priority active shelf", () => {
    const threads = [
      makeSidebarThread("thr_api", {
        projectId: "proj_api",
        host: { id: "host_linux", name: "Dev PC", experimental_icon: "laptop" },
        latestAttentionAt: 300,
      }),
      makeSidebarThread("thr_web", {
        projectId: "proj_web",
        host: { id: "host_mac", name: "Mac", experimental_icon: "laptop" },
        indicator: "runtime",
        latestAttentionAt: 200,
      }),
      makeSidebarThread("thr_ungrouped", {
        projectId: "proj_api",
        latestAttentionAt: 100,
      }),
    ];
    const tree = buildInboxTree(threads, () => "active");
    const shelves: Record<InboxShelf, ReturnType<typeof visibleInboxRows>> = {
      pinned: [],
      blocked: [],
      captains: [],
      nextAction: visibleInboxRows(
        tree.filter((n) => n.shelf === "nextAction"),
        new Set(),
      ),
      waiting: visibleInboxRows(
        tree.filter((n) => n.shelf === "waiting"),
        new Set(),
      ),
      slopcop: [],
      automation: [],
      snoozed: [],
      settled: [],
      archived: [],
    };
    const group: ThreadGroupRecord = {
      id: "grp_auth",
      name: "Auth",
      icon: "Layers",
      collapsed: true,
      createdAt: 1,
      updatedAt: 1,
      threadIds: ["thr_api", "thr_web"],
    };

    const { customGroupsByShelf, remainingShelves } = partitionCustomGroups(shelves, [group]);
    expect(customGroupsByShelf.nextAction).toHaveLength(1);
    expect(customGroupsByShelf.waiting).toHaveLength(0);
    expect(customGroupsByShelf.nextAction[0]!.rows.map((r) => r.node.thread.id)).toEqual([
      "thr_api",
      "thr_web",
    ]);
    expect(remainingShelves.nextAction.map((r) => r.node.thread.id)).toEqual(["thr_ungrouped"]);
    expect(remainingShelves.waiting).toEqual([]);
  });

  test("a group stands in Blocked only when each of its threads is blocked", () => {
    const threads = ["thr_a", "thr_b"].map((id) => makeSidebarThread(id));
    const group: ThreadGroupRecord = {
      id: "grp",
      name: "Auth",
      icon: "Layers",
      collapsed: false,
      createdAt: 1,
      updatedAt: 1,
      threadIds: ["thr_a", "thr_b"],
    };
    const placed = (...blockedIds: string[]) => {
      const blocked = new Map(blockedIds.map((id) => [id, { markedAt: 1 }]));
      const rows = visibleInboxRows(
        buildInboxTree(threads, () => "active", { blocked }),
        new Set(),
      );
      const on = (shelf: InboxShelf) => rows.filter(({ node }) => node.shelf === shelf);
      const { customGroupsByShelf } = partitionCustomGroups(
        {
          pinned: [],
          captains: [],
          blocked: on("blocked"),
          nextAction: on("nextAction"),
          waiting: [],
          slopcop: [],
          automation: [],
          snoozed: [],
          settled: [],
          archived: [],
        },
        [group],
      );
      return Object.entries(customGroupsByShelf).flatMap(([shelf, groups]) =>
        groups.map(({ rows }) => [shelf, rows.length]),
      );
    };
    expect(placed("thr_a")).toEqual([["nextAction", 2]]);
    expect(placed("thr_a", "thr_b")).toEqual([["blocked", 2]]);
  });

  test("computes urgent count and tone for collapsed headers", () => {
    const threads = [
      makeSidebarThread("thr_err", { indicator: "unread-error", isUnread: true }),
      makeSidebarThread("thr_input", { hasPendingInteraction: true }),
      makeSidebarThread("thr_work", { indicator: "runtime" }),
    ];
    const tree = buildInboxTree(threads, () => "active");
    const rows = visibleInboxRows(tree, new Set());
    const urgency = computeCustomGroupUrgency(rows);
    expect(urgency.urgentCount).toBe(2);
    expect(urgency.hasWorking).toBe(true);
    expect(urgency.tone).toBe("error");
    expect(normalizeGroupIcon("UnknownIcon")).toBe("Folder");
    expect(normalizeGroupIcon("Layers")).toBe("Layers");
  });
});
