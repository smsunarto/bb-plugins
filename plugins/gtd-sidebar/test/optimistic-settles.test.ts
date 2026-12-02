import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import {
  archiveAsksFirst,
  archiveCascade,
  beginRestore,
  beginSettle,
  drawSettles,
  dueUnarchives,
  listThreads,
  pruneSettles,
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

function settleOf(threads: readonly PluginSidebarThread[], rootId: string): PendingSettle {
  const settle = beginSettle(threads, rootId, 7);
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

describe("settles", () => {
  it("draws a root and its cascade settled from the click", () => {
    const threads = [thread("a"), thread("b", { lifecycleOwnerThreadId: "a" }), thread("c")];
    const settle = settleOf(threads, "a");
    assert.deepEqual(settle.threadIds, ["a", "b"]);
    const drawn = drawSettles(threads, [settle]);
    assert.deepEqual(
      drawn.map((entry) => [entry.id, entry.isArchived, entry.archivedAt]),
      [
        ["a", true, 7],
        ["b", true, 7],
        ["c", false, null],
      ],
    );
    assert.equal(drawSettles(threads, []), threads);
  });

  it("holds the draw until bb answers and its list stops showing the root active", () => {
    const threads = [thread("a")];
    const sending = settleOf(threads, "a");
    // bb's list moving first does not end a settle bb has not answered.
    assert.deepEqual(pruneSettles([sending], listThreads([archived("a")])), [sending]);
    const answered = { ...sending, archived: true };
    assert.deepEqual(pruneSettles([answered], listThreads(threads)), [answered]);
    assert.deepEqual(pruneSettles([answered], listThreads([archived("a")])), []);
    // Archived, then deleted: nothing left to draw.
    assert.deepEqual(pruneSettles([answered], listThreads([])), []);
  });

  it("draws a restore active until bb's unarchive returns and its list shows the root", () => {
    const restoring = beginRestore("a", ["a"], 7);
    const listedArchived = listThreads([archived("a")]);
    assert.equal(drawSettles([archived("a")], [restoring])[0]!.isArchived, false);
    assert.deepEqual(pruneSettles([restoring], listedArchived), [restoring]);
    // Its unarchive is due once bb's list shows the archive it undoes.
    assert.deepEqual(dueUnarchives([restoring], listThreads([thread("a")])), []);
    assert.deepEqual(dueUnarchives([restoring], listedArchived), [restoring]);
    assert.deepEqual(dueUnarchives([{ ...restoring, unarchiveSent: true }], listedArchived), []);
    const restored = { ...restoring, restored: true };
    assert.deepEqual(pruneSettles([restored], listedArchived), [restored]);
    assert.deepEqual(pruneSettles([restored], listThreads([thread("a")])), []);
  });

  it("settles nothing for a thread that is not active", () => {
    assert.equal(beginSettle([archived("a")], "a", 0), null);
    assert.equal(beginSettle([], "a", 0), null);
  });
});
