import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import {
  archiveAsksFirst,
  archiveCascade,
  bbSaysPlain,
  drawSettles,
  isPlainThread,
  type SettleEntry,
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
    experimental_statusChangedAt: 100,
    experimental_workEnvironmentIds: [],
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

describe("bbSaysPlain", () => {
  const plain = {
    thread: { parentThreadId: null, lifecycleOwnerThreadId: null },
    cascade: [{ threadId: "a", cascadeThreadIds: [] }],
    descendants: [{ threadId: "a", descendantIds: [] }],
    sourced: [],
  };

  it("is plain only when bb's cascade, children and sourced threads are all empty", () => {
    assert.equal(bbSaysPlain("a", plain), true);
    assert.equal(
      bbSaysPlain("a", { ...plain, cascade: [{ threadId: "a", cascadeThreadIds: ["crew"] }] }),
      false,
    );
    // A hidden or archived child the sidebar's list never shows.
    assert.equal(
      bbSaysPlain("a", { ...plain, descendants: [{ threadId: "a", descendantIds: ["helper"] }] }),
      false,
    );
    assert.equal(bbSaysPlain("a", { ...plain, sourced: [{ id: "review" }] }), false);
  });

  it("is not plain when bb has given the thread a parent or lifecycle owner", () => {
    const moved = { parentThreadId: "p", lifecycleOwnerThreadId: null };
    assert.equal(bbSaysPlain("a", { ...plain, thread: moved }), false);
    const owned = { parentThreadId: null, lifecycleOwnerThreadId: "o" };
    assert.equal(bbSaysPlain("a", { ...plain, thread: owned }), false);
  });

  it("is not plain when bb leaves the thread out of an answer", () => {
    assert.equal(bbSaysPlain("a", { ...plain, cascade: [] }), false);
    assert.equal(bbSaysPlain("a", { ...plain, descendants: [] }), false);
  });
});

function entry(overrides: Partial<SettleEntry> = {}): SettleEntry {
  return {
    threadId: "a",
    phase: "sending",
    draw: "archived",
    settledAt: 7,
    baseline: undefined,
    ...overrides,
  };
}

describe("drawSettles", () => {
  it("draws the request on its way, and nothing while bb's data is read", () => {
    const threads = [thread("a"), thread("b")];
    const drawn = drawSettles(threads, new Map([["a", entry()]]));
    assert.deepEqual(
      drawn.map((row) => [row.id, row.isArchived, row.archivedAt]),
      [
        ["a", true, 7],
        ["b", false, null],
      ],
    );
    assert.equal(drawSettles(threads, new Map([["a", entry({ phase: "checking" })]])), threads);
    assert.equal(drawSettles(threads, new Map()), threads);
  });

  it("draws bb's answer until bb's list sends a newer entry for the thread", () => {
    const listed = thread("a");
    const answered = entry({ phase: "answered", baseline: listed });
    assert.equal(drawSettles([listed], new Map([["a", answered]]))[0]!.isArchived, true);
    // Another client restored it: bb's newer entry wins.
    const restored = thread("a");
    assert.equal(drawSettles([restored], new Map([["a", answered]]))[0], restored);
  });

  it("draws an un-settle active over bb's archived entry", () => {
    const restoring = new Map([["a", entry({ draw: "active" })]]);
    assert.equal(drawSettles([archived("a")], restoring)[0]!.isArchived, false);
  });
});
