import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import {
  archiveAsksFirst,
  archiveCascade,
  drawSettles,
  isPlainThread,
  isSettled,
  listThreads,
  nextRequest,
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
    assert.deepEqual([...archiveCascade(threads, "root")].sort(), [
      "child",
      "crew",
      "fork",
      "under-helper",
    ]);
  });

  it("reaches through an archived intermediate and skips archived threads", () => {
    const threads = [
      thread("root"),
      archived("old", { parentThreadId: "root" }),
      thread("grandchild", { parentThreadId: "old" }),
    ];
    assert.deepEqual(archiveCascade(threads, "root"), ["grandchild"]);
  });
});

describe("isPlainThread", () => {
  it("is a root nothing follows into the archive", () => {
    const threads = [thread("a"), thread("sourced", { sourceThreadId: "a" })];
    assert.equal(isPlainThread(threads, "a"), true);
    assert.equal(isPlainThread(threads, "sourced"), true);
  });

  it("excludes a parent, a child, a lifecycle owner, an owned thread and a helper's source", () => {
    const threads = [
      thread("parent"),
      thread("child", { parentThreadId: "parent" }),
      thread("owner"),
      thread("owned", { lifecycleOwnerThreadId: "owner" }),
      thread("source"),
      thread("helper", { isHidden: true, sourceThreadId: "source" }),
      thread("old-parent"),
      archived("old-child", { parentThreadId: "old-parent" }),
    ];
    for (const id of ["parent", "child", "owner", "owned", "source", "old-parent"]) {
      assert.equal(isPlainThread(threads, id), false, id);
    }
  });

  it("is not swayed by an unrelated thread linking to one the list does not hold", () => {
    const threads = [thread("a"), thread("orphan", { parentThreadId: "unloaded" })];
    assert.equal(isPlainThread(threads, "a"), true);
  });

  it("is never an archived, hidden or unknown thread", () => {
    assert.equal(isPlainThread([archived("a")], "a"), false);
    assert.equal(isPlainThread([thread("a", { isHidden: true })], "a"), false);
    assert.equal(isPlainThread([], "a"), false);
  });
});

describe("archiveAsksFirst", () => {
  it("expects bb may ask for a thread whose archive takes others with it", () => {
    const threads = [
      thread("parent"),
      thread("child", { parentThreadId: "parent" }),
      thread("owner"),
      thread("owned", { lifecycleOwnerThreadId: "owner" }),
      thread("alone"),
    ];
    assert.equal(archiveAsksFirst(threads, "parent"), true);
    assert.equal(archiveAsksFirst(threads, "owner"), true);
    assert.equal(archiveAsksFirst(threads, "alone"), false);
    assert.equal(archiveAsksFirst(threads, "child"), false);
  });
});

function settle(overrides: Partial<PendingSettle> = {}): PendingSettle {
  return {
    threadId: "a",
    settledAt: 7,
    intent: "archived",
    reported: "active",
    sending: false,
    ...overrides,
  };
}

describe("pending settles", () => {
  it("asks bb for the last choice, one request at a time", () => {
    assert.equal(nextRequest(settle()), "archive");
    assert.equal(nextRequest(settle({ sending: true })), null);
    assert.equal(nextRequest(settle({ reported: "archived" })), null);
    assert.equal(nextRequest(settle({ intent: "active", reported: "archived" })), "unarchive");
  });

  it("ends only once bb answered for the last choice and its list shows it", () => {
    const archivedList = listThreads([archived("a")]);
    assert.equal(isSettled(settle({ sending: true, reported: "archived" }), archivedList), false);
    assert.equal(isSettled(settle({ reported: "archived" }), listThreads([thread("a")])), false);
    // The gap between leaving the active list and reaching the archive page
    // is not the end of a settle.
    assert.equal(isSettled(settle({ reported: "archived" }), listThreads([])), false);
    assert.equal(isSettled(settle({ reported: "archived" }), archivedList), true);
    const restore = settle({ intent: "active", reported: "active" });
    assert.equal(isSettled(restore, archivedList), false);
    assert.equal(isSettled(restore, listThreads([thread("a")])), true);
  });

  it("draws the last choice over bb's list", () => {
    const threads = [thread("a"), thread("b")];
    const drawn = drawSettles(threads, new Map([["a", settle()]]));
    assert.deepEqual(
      drawn.map((entry) => [entry.id, entry.isArchived, entry.archivedAt]),
      [
        ["a", true, 7],
        ["b", false, null],
      ],
    );
    const restoring = new Map([["a", settle({ intent: "active", reported: "archived" })]]);
    assert.equal(drawSettles([archived("a")], restoring)[0]!.isArchived, false);
    assert.equal(drawSettles(threads, new Map()), threads);
  });
});
