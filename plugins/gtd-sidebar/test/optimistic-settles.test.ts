import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import {
  SETTLE_BRIDGE_MS,
  SETTLE_PLAN_MS,
  addSettle,
  archiveAsksFirst,
  archiveCascade,
  beginSettle,
  holdsQueue,
  listThreads,
  nextRunnable,
  reconcileSettles,
  settlePhase,
  unsettlePending,
  type PendingSettle,
} from "../lib/optimistic-settles.ts";

function thread(id: string, overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return {
    id,
    projectId: "proj_1",
    title: id,
    titleFallback: null,
    parentNotifications: "auto",
    parentThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: { workflows: 0, backgroundAgents: 0, backgroundCommands: 0, planMode: 0 },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    environment: null,
    host: null,
    displayTitle: id,
    lifecycleOwnerThreadId: null,
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    archivedAt: null,
    href: "",
    isHidden: false,
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    latestAttentionAt: 100,
    ...overrides,
  };
}

function archived(id: string, overrides: Partial<PluginSidebarThread> = {}) {
  return thread(id, { isArchived: true, archivedAt: 50, ...overrides });
}

function settleOf(
  threads: readonly PluginSidebarThread[],
  rootId: string,
  confirms: boolean | null = null,
): PendingSettle {
  const settle = beginSettle(threads, rootId, 0, confirms);
  assert.ok(settle);
  return settle;
}

describe("archiveCascade", () => {
  it("walks children, forks, lifecycle-owned dependents and hidden sources", () => {
    const threads = [
      thread("root"),
      thread("child", { parentThreadId: "root" }),
      thread("fork", { parentThreadId: "root", originKind: "fork" }),
      thread("crew", { lifecycleOwnerThreadId: "root", projectId: "proj_2" }),
      thread("helper", { isHidden: true, sourceThreadId: "root" }),
      thread("under-helper", { parentThreadId: "helper" }),
      // A visible thread sourced from the root is not archived with it.
      thread("sourced", { sourceThreadId: "root" }),
    ];
    const { ids, unsure } = archiveCascade(threads, "root");
    assert.deepEqual([...ids].sort(), ["child", "crew", "fork", "under-helper"]);
    assert.equal(unsure, false);
  });

  it("reaches through an archived intermediate and skips archived threads", () => {
    const threads = [
      thread("root"),
      archived("old", { parentThreadId: "root" }),
      thread("grandchild", { parentThreadId: "old" }),
    ];
    assert.deepEqual(archiveCascade(threads, "root").ids, ["grandchild"]);
  });

  it("is unsure when an active thread links to one the list does not hold", () => {
    const threads = [thread("root"), thread("orphan", { parentThreadId: "unloaded" })];
    assert.deepEqual(archiveCascade(threads, "root"), { ids: [], unsure: true });
  });
});

describe("archiveAsksFirst", () => {
  const threads = [
    thread("parent"),
    thread("child", { parentThreadId: "parent" }),
    thread("owner"),
    thread("owned", { lifecycleOwnerThreadId: "owner" }),
    thread("alone"),
  ];

  it("expects bb's confirmation for a cascade while confirmation is on or unknown", () => {
    for (const confirms of [true, null]) {
      assert.equal(archiveAsksFirst(threads, "parent", confirms), true);
      assert.equal(archiveAsksFirst(threads, "owner", confirms), true);
      assert.equal(archiveAsksFirst(threads, "alone", confirms), false);
      assert.equal(archiveAsksFirst(threads, "child", confirms), false);
    }
  });

  it("never expects it with confirmation off", () => {
    assert.equal(archiveAsksFirst(threads, "parent", false), false);
  });
});

describe("settle queue", () => {
  it("holds the queue from the start until the root leaves, however long the mask has run", () => {
    const threads = [thread("a"), thread("b")];
    const listing = listThreads(threads);
    const a = { ...settleOf(threads, "a"), startedAt: 0 };
    const b = settleOf(threads, "b");
    assert.equal(nextRunnable([a, b], listing, SETTLE_PLAN_MS - 1), undefined);
    assert.equal(nextRunnable([a, b], listThreads([thread("b")]), 1), b);
    // The plan deadline returns the row and lets the next run.
    assert.equal(settlePhase(a, listing, SETTLE_PLAN_MS), "done");
    assert.equal(nextRunnable([a, b], listing, SETTLE_PLAN_MS), b);
  });

  it("never holds it again once the root was seen leaving", () => {
    const a = { ...settleOf([thread("a")], "a"), startedAt: 0, leftAt: 5 };
    assert.equal(holdsQueue(a, listThreads([thread("a")]), 10), false);
  });

  it("stamps a leaving root, drops ended settles and queued ones with nothing to archive", () => {
    const threads = [thread("a"), thread("b"), thread("c")];
    const a = { ...settleOf(threads, "a"), startedAt: 0 };
    const b = settleOf(threads, "b");
    const c = { ...settleOf(threads, "c"), startedAt: 0 };
    const { settles: left } = reconcileSettles(
      [a, b, c],
      listThreads([archived("b"), thread("c")]),
      7,
    );
    assert.deepEqual(
      left.map((entry) => [entry.rootId, entry.leftAt]),
      [
        ["a", 7],
        ["c", null],
      ],
    );
    // Archived then deleted: the settle ended when the archive showed.
    const { settles: done } = reconcileSettles(left, listThreads([archived("a"), thread("c")]), 8);
    assert.deepEqual(
      done.map((entry) => entry.rootId),
      ["c"],
    );
    const same = reconcileSettles(done, listThreads([thread("c")]), 9);
    assert.equal(same.settles, done);
    assert.deepEqual(same.expired, []);
  });

  it("names a masked settle whose write never came by the plan deadline", () => {
    const threads = [thread("a"), thread("b", { parentThreadId: "x" }), thread("x")];
    const listing = listThreads(threads);
    const a = { ...settleOf(threads, "a"), startedAt: 0 };
    const x = { ...settleOf(threads, "x"), startedAt: 0 };
    assert.equal(x.asksFirst, true);
    const { settles, expired } = reconcileSettles([a, x], listing, SETTLE_PLAN_MS);
    assert.deepEqual(
      expired.map((entry) => entry.rootId),
      ["a"],
    );
    assert.deepEqual(
      settles.map((entry) => entry.rootId),
      ["x"],
    );
  });

  it("stops bridging a removed thread after the bridge deadline", () => {
    const a = { ...settleOf([thread("a")], "a"), startedAt: 0, leftAt: 10 };
    const gone = listThreads([]);
    assert.equal(settlePhase(a, gone, 10 + SETTLE_BRIDGE_MS - 1), "bridging");
    assert.equal(settlePhase(a, gone, 10 + SETTLE_BRIDGE_MS), "done");
  });

  it("lets the last click win: settling again takes back an early un-settle", () => {
    const threads = [thread("a")];
    const listing = listThreads(threads);
    const started = [{ ...settleOf(threads, "a"), startedAt: 0 }];
    const undone = unsettlePending(started, "a");
    assert.ok(undone);
    assert.deepEqual(undone[0]!.undoIds, ["a"]);
    const again = addSettle(undone, settleOf(threads, "a"), listing, 1);
    assert.equal(again.length, 1);
    assert.deepEqual(again[0]!.undoIds, []);
    assert.equal(again[0]!.startedAt, 0);
  });

  it("masks a cascade only when bb's confirmation is off", () => {
    const threads = [thread("a"), thread("b", { lifecycleOwnerThreadId: "a" })];
    const listing = listThreads(threads);
    assert.equal(settlePhase(settleOf(threads, "a", null), listing, 0), "queued");
    assert.equal(settlePhase(settleOf(threads, "a", true), listing, 0), "queued");
    const off = settleOf(threads, "a", false);
    assert.equal(settlePhase(off, listing, 0), "masked");
    assert.deepEqual(off.threadIds, ["a", "b"]);
  });
});
