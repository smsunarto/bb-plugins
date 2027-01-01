import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { buildInboxTree, createShelfArrivals, visibleInboxRows } from "../lib/inbox-tree.ts";
import { isLongLivedThread } from "../lib/long-lived.ts";
import { activeSectionFor, childrenOf, nextThreadIdAfterSettle, parentOf } from "../lib/inbox.ts";
import { makeSidebarThread } from "./helpers.ts";

function thread(overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return makeSidebarThread({
    projectId: "proj_1",
    title: "A thread",
    ...overrides,
  });
}

describe("active sections", () => {
  it("puts quiet work with the user and live work in waiting", () => {
    assert.equal(activeSectionFor(thread()), "next-action");
    assert.equal(activeSectionFor(thread({ indicator: "runtime" })), "waiting");
  });

  it("returns a finished turn to Next Action while its command continues", () => {
    const activity = { ...thread().activity, backgroundCommands: 1 };
    const idle = thread({ activity, indicator: "background-command" });
    assert.equal(activeSectionFor(idle), "next-action");
    assert.equal(
      activeSectionFor({ ...idle, indicator: "unread-success", isUnread: true }),
      "next-action",
    );
    assert.equal(activeSectionFor({ ...idle, indicator: "working-draft" }), "next-action");
    for (const runtimeStatus of ["active", "starting", "provisioning", "stopping"] as const) {
      assert.equal(
        activeSectionFor({ ...idle, runtimeStatus, indicator: "working-draft" }),
        "waiting",
      );
    }
    for (const state of [
      { queuedWork: "waiting" },
      { status: "pending", runtimeStatus: "pending" },
      { status: "active", runtimeStatus: "waiting-for-host" },
    ] as const) {
      assert.equal(activeSectionFor(thread(state)), "next-action");
      assert.equal(activeSectionFor({ ...idle, ...state }), "next-action");
    }
    for (const other of [{ backgroundAgents: 1 }, { workflows: 1 }, { planMode: 1 }]) {
      assert.equal(activeSectionFor({ ...idle, activity: { ...activity, ...other } }), "waiting");
    }
  });

  it("puts a pending interaction in next action even with live work", () => {
    assert.equal(
      activeSectionFor(
        thread({
          hasPendingInteraction: true,
          activity: {
            workflows: 1,
            backgroundAgents: 0,
            backgroundCommands: 0,
            planMode: 0,
          },
        }),
      ),
      "next-action",
    );
  });
});

describe("nextThreadIdAfterSettle", () => {
  const section = [thread({ id: "a" }), thread({ id: "b" }), thread({ id: "c" })];

  it("moves a focused thread to the row below it", () => {
    assert.equal(nextThreadIdAfterSettle(section, "b", "b"), "c");
  });

  it("falls back to the row above when settling the final row", () => {
    assert.equal(nextThreadIdAfterSettle(section, "c", "c"), "b");
  });

  it("does not move focus when settling an unfocused thread", () => {
    assert.equal(nextThreadIdAfterSettle(section, "b", "a"), null);
  });

  it("returns no target when the section has no adjacent row", () => {
    assert.equal(nextThreadIdAfterSettle([thread({ id: "only" })], "only", "only"), null);
  });
});

describe("child threads", () => {
  it("lists a thread's children oldest first", () => {
    const children = childrenOf(
      [
        thread({ id: "parent" }),
        thread({ id: "b", parentThreadId: "parent", createdAt: 20 }),
        thread({ id: "a", parentThreadId: "parent", createdAt: 10 }),
        thread({ id: "other", parentThreadId: "elsewhere" }),
      ],
      "parent",
    );
    assert.deepEqual(
      children.map((t) => t.id),
      ["a", "b"],
    );
  });
});

describe("parentOf", () => {
  // The list hides an archived parent, but the child's header must still get
  // it back — otherwise the child is a dead end.
  it("finds a parent the inbox filters out", () => {
    const parent = parentOf(
      [
        thread({ id: "parent", isArchived: true, projectId: "other" }),
        thread({ id: "child", parentThreadId: "parent" }),
      ],
      "child",
    );
    assert.equal(parent?.id, "parent");
  });

  it("returns null for a root thread", () => {
    assert.equal(parentOf([thread({ id: "root" })], "root"), null);
  });

  it("returns null when the parent row is gone", () => {
    const threads = [thread({ id: "child", parentThreadId: "deleted" })];
    assert.equal(parentOf(threads, "child"), null);
  });
});

describe("inbox families", () => {
  const active = () => "active" as const;
  const ids = (rows: ReturnType<typeof visibleInboxRows>) => rows.map((row) => row.node.thread.id);

  it("renders nested preorder and only advances through expanded rows", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root" }),
        thread({ id: "child", parentThreadId: "root", createdAt: 101 }),
        thread({ id: "grandchild", parentThreadId: "child" }),
        thread({ id: "sibling", parentThreadId: "root", createdAt: 102 }),
      ],
      active,
    );
    const open = visibleInboxRows(tree, new Set());
    assert.deepEqual(ids(open), ["root", "child", "grandchild", "sibling"]);
    assert.deepEqual(
      open.map((row) => row.depth),
      [0, 1, 2, 1],
    );
    assert.deepEqual(
      open.map((row) => [row.guides, row.lastChild]),
      [
        ["", false],
        ["", false],
        ["1", true],
        ["", true],
      ],
    );
    const collapsed = visibleInboxRows(tree, new Set(["child"]));
    assert.deepEqual(ids(collapsed), ["root", "child", "sibling"]);
    assert.equal(
      nextThreadIdAfterSettle(
        collapsed.map((row) => row.node.thread),
        "child",
        "child",
      ),
      "sibling",
    );
  });

  it("detaches parked children and active children of parked parents", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root" }),
        thread({ id: "snoozed", parentThreadId: "root" }),
        thread({ id: "settled", parentThreadId: "root", isArchived: true }),
        thread({ id: "active-child", parentThreadId: "settled" }),
      ],
      (item) => (item.id === "snoozed" ? "snoozed" : "active"),
    );
    assert.equal(tree.length, 4);
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.lifecycle]),
      [
        ["active-child", "active"],
        ["root", "active"],
        ["snoozed", "snoozed"],
        ["settled", "settled"],
      ],
    );
  });

  it("keeps snoozed descendants nested on the Snoozed shelf", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root" }),
        thread({ id: "child", parentThreadId: "root" }),
        thread({ id: "grandchild", parentThreadId: "child" }),
        thread({ id: "active", parentThreadId: "root" }),
      ],
      (item) => (item.id === "active" ? "active" : "snoozed"),
    );
    const snoozed = tree.filter((node) => node.shelf === "snoozed");
    assert.deepEqual(ids(visibleInboxRows(snoozed, new Set())), ["root", "child", "grandchild"]);
    assert.deepEqual(
      visibleInboxRows(snoozed, new Set()).map((row) => row.parentId),
      [null, "root", "child"],
    );
    assert.equal(tree.find((node) => node.thread.id === "active")?.lifecycle, "active");
  });

  it("keeps settled descendants nested on the Settled shelf", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root", isArchived: true, archivedAt: 100 }),
        thread({ id: "child", parentThreadId: "root", isArchived: true, archivedAt: 100 }),
        thread({ id: "grandchild", parentThreadId: "child", isArchived: true, archivedAt: 100 }),
        thread({ id: "later", isArchived: true, archivedAt: 50 }),
        thread({ id: "active" }),
        thread({
          id: "settled-child",
          parentThreadId: "active",
          isArchived: true,
          archivedAt: 200,
        }),
      ],
      active,
    );
    const settled = tree.filter((node) => node.shelf === "settled");
    const rows = visibleInboxRows(settled, new Set());
    assert.deepEqual(ids(rows), ["settled-child", "root", "child", "grandchild", "later"]);
    assert.deepEqual(
      rows.map((row) => row.parentId),
      [null, null, "root", "child", null],
    );
    assert.deepEqual(ids(visibleInboxRows(settled, new Set(["root"]))), [
      "settled-child",
      "root",
      "later",
    ]);
  });

  it("nests a settled thread under its nearest settled ancestor", () => {
    const settled = (id: string, archivedAt: number, parentThreadId: string | null = null) =>
      thread({ id, parentThreadId, isArchived: true, archivedAt });
    const offShelf = [
      thread({ id: "aged-out", parentThreadId: "root", isArchived: true, archivedAt: 1 }),
      thread({ id: "fork", parentThreadId: "root", originKind: "fork" }),
    ];
    const listed = [
      settled("root", 100),
      thread({ id: "open", parentThreadId: "root" }),
      thread({ id: "open-below", parentThreadId: "open" }),
      settled("under-open", 100, "open-below"),
      settled("under-aged-out", 100, "aged-out"),
      settled("deeper", 100, "under-aged-out"),
      settled("under-fork", 90, "fork"),
      settled("under-unread", 80, "nobody-read-this"),
      // A loop through an open thread has no ancestor to nest under.
      settled("looped", 70, "loop"),
      thread({ id: "loop", parentThreadId: "looped" }),
    ];
    const all = new Map([...listed, ...offShelf].map((entry) => [entry.id, entry]));
    const tree = buildInboxTree(listed, active, { lineage: (id) => all.get(id) });
    const rows = visibleInboxRows(
      tree.filter((node) => node.shelf === "settled"),
      new Set(),
    );
    assert.deepEqual(
      rows.map((row) => [row.node.thread.id, row.parentId, row.depth]),
      [
        ["root", null, 0],
        ["under-aged-out", "root", 1],
        ["deeper", "under-aged-out", 2],
        ["under-open", "root", 1],
        ["under-fork", null, 0],
        ["under-unread", null, 0],
        ["looped", null, 0],
      ],
    );
    // Active threads keep to a parent on their own shelf.
    assert.deepEqual(
      visibleInboxRows(
        tree.filter((node) => node.lifecycle === "active"),
        new Set(),
      ).flatMap((row) => (row.parentId === null ? [] : [[row.node.thread.id, row.parentId]])),
      [["open-below", "open"]],
    );
  });

  it("sorts settled families by the newest settle anywhere in them", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "alone", isArchived: true, archivedAt: 200 }),
        thread({ id: "family", isArchived: true, archivedAt: 100 }),
        thread({ id: "child", parentThreadId: "family", isArchived: true, archivedAt: 150 }),
        thread({ id: "grandchild", parentThreadId: "child", isArchived: true, archivedAt: 300 }),
        thread({ id: "newest", isArchived: true, archivedAt: 400 }),
      ],
      active,
    );
    assert.deepEqual(
      tree.map((node) => node.thread.id),
      ["newest", "family", "alone"],
    );
  });

  it("keeps forks and orphans reachable and breaks cycles", () => {
    const input = [
      thread({ id: "root" }),
      thread({ id: "fork", originKind: "fork", parentThreadId: "root" }),
      thread({ id: "orphan", parentThreadId: "missing" }),
      thread({ id: "a", parentThreadId: "b" }),
      thread({ id: "b", parentThreadId: "a" }),
      thread({ id: "self", parentThreadId: "self" }),
    ];
    const tree = buildInboxTree(input, active);
    const rows = visibleInboxRows(tree, new Set());
    assert.equal(rows.length, input.length);
    assert.equal(new Set(ids(rows)).size, input.length);
    assert.equal(rows.find((row) => row.node.thread.id === "fork")?.depth, 0);
    assert.equal(parentOf(input, "fork"), null);
    assert.deepEqual(childrenOf(input, "root"), []);
    for (const order of [input, [...input].reverse()]) {
      const repaired = visibleInboxRows(buildInboxTree(order, active), new Set());
      assert.equal(repaired.find((row) => row.node.thread.id === "a")?.parentId, null);
      assert.equal(repaired.find((row) => row.node.thread.id === "b")?.parentId, "a");
    }
  });

  it("keeps a working family in waiting even with unread descendants", () => {
    const root = thread({ id: "root", indicator: "runtime" });
    const child = thread({
      id: "child",
      parentThreadId: "root",
      indicator: "runtime",
      isUnread: true,
    });
    const tree = buildInboxTree([root, child], active);
    assert.equal(tree[0]?.shelf, "waiting");
    assert.equal(visibleInboxRows(tree, new Set(["root"]))[0]?.statusThread, root);
    assert.equal(visibleInboxRows(tree, new Set(["root"]))[0]?.isUnread, true);
    assert.equal(visibleInboxRows(tree, new Set())[0]?.statusThread, root);
    assert.equal(tree[0]?.lifecycle, "active");
  });

  it("suppresses unread dots on Captain parents and expanded crew rows alike", () => {
    for (const crewOrigin of ["scott-tasks", "captain"] as const) {
      const captain = thread({ id: "captain", originPluginId: "captain", isUnread: false });
      const crew = thread({
        id: "crew",
        parentThreadId: "captain",
        originPluginId: crewOrigin,
        isUnread: true,
      });
      const grandchild = thread({
        id: "grandchild",
        parentThreadId: "crew",
        originPluginId: crewOrigin,
        isUnread: true,
      });
      const threads = [captain, crew, grandchild];
      const captainIds = new Set(threads.filter(isLongLivedThread).map((t) => t.id));
      const tree = buildInboxTree(threads, active, { captainIds });
      // Only the root Captain lands on Captains; crew nests under it even when captain-origin.
      assert.deepEqual(
        tree.map((node) => [node.thread.id, node.shelf]),
        [["captain", "captains"]],
      );
      // Collapsed Captain row: no unread dot from crew.
      assert.equal(visibleInboxRows(tree, new Set(["captain"]))[0]?.isUnread, false);
      // Expanded Captain row: neither Captain nor its crew descendants show unread dots.
      const expanded = visibleInboxRows(tree, new Set());
      assert.deepEqual(
        expanded.map((row) => [row.node.thread.id, row.isUnread]),
        [
          ["captain", false],
          ["crew", false],
          ["grandchild", false],
        ],
      );

      // When the Captain itself has an unread response, it still shows unread while crew stay quiet.
      const unreadCaptain = thread({ id: "captain", originPluginId: "captain", isUnread: true });
      const unreadTree = buildInboxTree([unreadCaptain, crew], active, { captainIds });
      assert.equal(visibleInboxRows(unreadTree, new Set(["captain"]))[0]?.isUnread, true);
      assert.deepEqual(
        visibleInboxRows(unreadTree, new Set()).map((row) => [row.node.thread.id, row.isUnread]),
        [
          ["captain", true],
          ["crew", false],
        ],
      );

      // Live crew status (waiting-for-input, working) still rolls up to the Captain.
      const blockedCrew = thread({
        id: "crew",
        parentThreadId: "captain",
        originPluginId: crewOrigin,
        hasPendingInteraction: true,
        indicator: "waiting-for-input",
      });
      const blockedTree = buildInboxTree([captain, blockedCrew], active, { captainIds });
      assert.equal(
        visibleInboxRows(blockedTree, new Set(["captain"]))[0]?.statusThread,
        blockedCrew,
      );
    }
  });

  it("lets a working child take priority over a parent's running command", () => {
    const root = thread({
      id: "root",
      activity: { ...thread().activity, backgroundCommands: 1 },
      indicator: "background-command",
    });
    const child = thread({ id: "child", parentThreadId: "root", indicator: "runtime" });
    const [family] = buildInboxTree([root, child], active);
    assert.equal(family?.shelf, "waiting");
    assert.equal(family?.statusThread, child);
    const [finished] = buildInboxTree([root, { ...child, indicator: "draft" }], active);
    assert.equal(finished?.shelf, "nextAction");
    assert.equal(finished?.statusThread, root);
  });

  it("moves a quiet family into waiting while any subthread is working", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root" }),
        thread({ id: "idle", parentThreadId: "root", isUnread: true }),
        thread({ id: "mid", parentThreadId: "root" }),
        thread({ id: "deep", parentThreadId: "mid", indicator: "runtime" }),
      ],
      active,
    );
    assert.equal(tree[0]?.shelf, "waiting");
    assert.equal(tree[0]?.children.find((node) => node.thread.id === "mid")?.shelf, "waiting");
    assert.equal(tree[0]?.children.find((node) => node.thread.id === "idle")?.shelf, "nextAction");
  });

  it("brings a working family back when any member raises a hand", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "root" }),
        thread({ id: "busy", parentThreadId: "root", indicator: "runtime" }),
        thread({ id: "asking", parentThreadId: "root", hasPendingInteraction: true }),
      ],
      active,
    );
    assert.equal(tree[0]?.shelf, "nextAction");
  });

  it("shelves SlopCop's threads apart, after Waiting, with their subthreads", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "mine" }),
        thread({ id: "busy", indicator: "runtime" }),
        thread({ id: "review", originPluginId: "slopcop", latestAttentionAt: 900 }),
        thread({ id: "helper", parentThreadId: "review", indicator: "runtime" }),
        thread({ id: "pinned-review", originPluginId: "slopcop", isPinned: true }),
        thread({ id: "snoozed-review", originPluginId: "slopcop" }),
        thread({ id: "other-plugin", originPluginId: "html" }),
      ],
      (item) => (item.id === "snoozed-review" ? "snoozed" : "active"),
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["pinned-review", "pinned"],
        ["mine", "nextAction"],
        ["other-plugin", "nextAction"],
        ["busy", "waiting"],
        ["review", "slopcop"],
        ["snoozed-review", "snoozed"],
      ],
    );
    assert.deepEqual(
      tree[4]?.children.map((node) => node.thread.id),
      ["helper"],
    );
  });

  it("shelves Automation threads after SlopCop, with their subthreads", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "mine" }),
        thread({ id: "review", originPluginId: "slopcop" }),
        thread({ id: "converter", latestAttentionAt: 900 }),
        thread({ id: "converter-helper", parentThreadId: "converter", indicator: "runtime" }),
        thread({ id: "busy-poller", indicator: "runtime" }),
        thread({ id: "asking-poller", hasPendingInteraction: true }),
        thread({ id: "pinned-poller", isPinned: true }),
        thread({ id: "nested-poller", parentThreadId: "mine" }),
      ],
      active,
      {
        automationIds: new Set([
          "converter",
          "busy-poller",
          "asking-poller",
          "pinned-poller",
          "nested-poller",
        ]),
      },
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["pinned-poller", "pinned"],
        ["asking-poller", "nextAction"],
        ["mine", "nextAction"],
        ["review", "slopcop"],
        ["converter", "automation"],
        ["busy-poller", "automation"],
      ],
    );
    assert.deepEqual(
      tree.find((node) => node.thread.id === "converter")?.children.map((node) => node.thread.id),
      ["converter-helper"],
    );
  });

  it("keeps Game Studio workers on Automation until the family needs input", () => {
    const studio = { originPluginId: "game-studio" };
    const tree = buildInboxTree(
      [
        thread({ ...studio, id: "idle" }),
        thread({ ...studio, id: "running", indicator: "runtime" }),
        thread({ ...studio, id: "asking", hasPendingInteraction: true }),
        thread({ ...studio, id: "parent", indicator: "runtime" }),
        thread({ id: "child", parentThreadId: "parent", hasPendingInteraction: true }),
      ],
      active,
    );
    assert.deepEqual(Object.fromEntries(tree.map((node) => [node.thread.id, node.shelf])), {
      idle: "automation",
      running: "automation",
      asking: "nextAction",
      parent: "nextAction",
    });
  });

  it("leaves a SlopCop thread that needs the user in Next Action", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "asking", originPluginId: "slopcop", hasPendingInteraction: true }),
        thread({ id: "running", originPluginId: "slopcop", indicator: "runtime" }),
      ],
      active,
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["asking", "nextAction"],
        ["running", "slopcop"],
      ],
    );
  });

  it("counts a SlopCop thread nested under the user's work like any child", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "idle-root" }),
        thread({
          id: "working-review",
          parentThreadId: "idle-root",
          originPluginId: "slopcop",
          indicator: "runtime",
        }),
        thread({ id: "busy-root", indicator: "runtime" }),
        thread({
          id: "asking-review",
          parentThreadId: "busy-root",
          originPluginId: "slopcop",
          hasPendingInteraction: true,
        }),
      ],
      active,
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["busy-root", "nextAction"],
        ["idle-root", "waiting"],
      ],
    );
  });

  it("lifts a SlopCop review to the top of its shelf when it finishes", () => {
    const arrivals = createShelfArrivals();
    const build = (now: number, aWorking: boolean) =>
      buildInboxTree(
        [
          thread({
            id: "a",
            originPluginId: "slopcop",
            indicator: aWorking ? "runtime" : "none",
            updatedAt: 100,
          }),
          thread({ id: "b", originPluginId: "slopcop", updatedAt: 200, latestAttentionAt: 200 }),
        ],
        active,
        { arrivals, now },
      ).map((node) => node.thread.id);
    assert.deepEqual(build(1_000, true), ["b", "a"]);
    assert.deepEqual(build(2_000, false), ["a", "b"]);
  });

  it("keeps a family pinned when a descendant is pinned", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "other", latestAttentionAt: 900 }),
        thread({ id: "root", indicator: "runtime" }),
        thread({ id: "child", parentThreadId: "root", isPinned: true }),
      ],
      active,
    );
    assert.deepEqual(ids(visibleInboxRows(tree, new Set())), ["root", "child", "other"]);
    assert.equal(tree[0]?.shelf, "pinned");
    assert.equal(tree[0]?.thread.isPinned, false);
  });

  it("keeps stable creation and id ties without mutating the roster", () => {
    for (const indicator of ["none", "runtime"] as const) {
      const input = Object.freeze([
        Object.freeze(thread({ id: "b", createdAt: 1, indicator })),
        Object.freeze(thread({ id: "c", createdAt: 2, indicator })),
        Object.freeze(thread({ id: "a", createdAt: 1, indicator })),
      ]);
      const tree = buildInboxTree(input, active);
      assert.deepEqual(ids(visibleInboxRows(tree, new Set())), ["c", "a", "b"]);
      assert.deepEqual(
        input.map((item) => item.id),
        ["b", "c", "a"],
      );
    }
  });

  it("seeds a first build from each shelf's arrival clock", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "waiting-old", indicator: "runtime", updatedAt: 10, latestAttentionAt: 1000 }),
        thread({ id: "renamed", latestAttentionAt: 10, updatedAt: 900 }),
        thread({ id: "active", latestAttentionAt: 50, updatedAt: 10 }),
        thread({ id: "waiting-new", indicator: "runtime", updatedAt: 20, latestAttentionAt: 1 }),
        thread({ id: "settled-first", isArchived: true, archivedAt: 1 }),
        thread({ id: "settled-second", isArchived: true, archivedAt: 500 }),
      ],
      active,
    );
    assert.deepEqual(
      tree.map((node) => node.thread.id),
      ["active", "renamed", "waiting-new", "waiting-old", "settled-second", "settled-first"],
    );
  });
});

describe("Captains shelf", () => {
  const active = () => "active" as const;

  it("places listed Captain threads on the captains shelf regardless of project, pin, or activity", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "pinned-mine", isPinned: true, pinSortKey: "a" }),
        thread({
          id: "cap-pinned",
          projectId: "proj_captains",
          originPluginId: "captain",
          isPinned: true,
          pinSortKey: "b",
        }),
        thread({
          id: "cap-working",
          projectId: "proj_other",
          originPluginId: "captain",
          indicator: "runtime",
        }),
        thread({
          id: "cap-nested",
          projectId: "proj_other",
          parentThreadId: "mine",
          originPluginId: "captain",
        }),
        thread({ id: "mine", projectId: "proj_other" }),
        thread({
          id: "crew-child",
          projectId: "proj_other",
          parentThreadId: "cap-pinned",
          isPinned: true,
        }),
        thread({ id: "crew-standalone", projectId: "proj_other", indicator: "runtime" }),
      ],
      active,
      { captainIds: new Set(["cap-pinned", "cap-working", "cap-nested"]) },
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["pinned-mine", "pinned"],
        ["cap-pinned", "captains"],
        ["cap-nested", "captains"],
        ["cap-working", "captains"],
        ["mine", "nextAction"],
        ["crew-standalone", "waiting"],
      ],
    );
    // Active crew child stays nested under its Captain without pulling the Captain to Pinned.
    assert.deepEqual(
      tree.find((node) => node.thread.id === "cap-pinned")?.children.map((node) => node.thread.id),
      ["crew-child"],
    );
  });

  it("keeps parked Captains on Snoozed or Settled even while listed by captainIds", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "cap-live", projectId: "proj_captains", originPluginId: "captain" }),
        thread({ id: "cap-snoozed", projectId: "proj_captains", originPluginId: "captain" }),
        thread({
          id: "cap-archived",
          projectId: "proj_captains",
          originPluginId: "captain",
          isArchived: true,
          archivedAt: 500,
        }),
      ],
      (item) => (item.id === "cap-snoozed" ? "snoozed" : "active"),
      { captainIds: new Set(["cap-live", "cap-snoozed", "cap-archived"]) },
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["cap-live", "captains"],
        ["cap-snoozed", "snoozed"],
        ["cap-archived", "settled"],
      ],
    );
  });

  it("lifts a Captain family with a raised hand to Next Action so a folded shelf cannot hide it", () => {
    const tree = buildInboxTree(
      [
        thread({
          id: "cap-asking",
          projectId: "proj_captains",
          originPluginId: "captain",
          hasPendingInteraction: true,
        }),
        thread({
          id: "cap-blocked-crew",
          projectId: "proj_captains",
          originPluginId: "captain",
        }),
        thread({
          id: "crew-waiting-input",
          projectId: "proj_repo",
          parentThreadId: "cap-blocked-crew",
          indicator: "waiting-for-input",
        }),
        thread({
          id: "cap-quiet",
          projectId: "proj_captains",
          originPluginId: "captain",
        }),
        thread({
          id: "crew-working",
          projectId: "proj_repo",
          parentThreadId: "cap-quiet",
          indicator: "runtime",
        }),
      ],
      active,
      { captainIds: new Set(["cap-asking", "cap-blocked-crew", "cap-quiet"]) },
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["cap-quiet", "captains"],
        ["cap-asking", "nextAction"],
        ["cap-blocked-crew", "nextAction"],
      ],
    );
    assert.deepEqual(
      tree.find((node) => node.thread.id === "cap-quiet")?.children.map((node) => node.thread.id),
      ["crew-working"],
    );
    assert.deepEqual(
      tree
        .find((node) => node.thread.id === "cap-blocked-crew")
        ?.children.map((node) => node.thread.id),
      ["crew-waiting-input"],
    );
  });

  it("leaves Captain threads on their ordinary shelves when captainIds is empty", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "cap-pinned", projectId: "proj_captains", isPinned: true }),
        thread({ id: "cap-idle", projectId: "proj_captains" }),
      ],
      active,
    );
    assert.deepEqual(
      tree.map((node) => [node.thread.id, node.shelf]),
      [
        ["cap-pinned", "pinned"],
        ["cap-idle", "nextAction"],
      ],
    );
  });
});

describe("Blocked shelf", () => {
  const active = () => "active" as const;
  const at = (...ids: string[]) => new Map(ids.map((id, i) => [id, { markedAt: 1_000 - i }]));
  const shelves = (
    threads: PluginSidebarThread[],
    sort: Partial<Parameters<typeof buildInboxTree>[2]> = {},
  ) => buildInboxTree(threads, active, sort as never).map((node) => [node.thread.id, node.shelf]);

  it("stands above Next Action, newest first, whichever way the threads are listed", () => {
    const threads = ["old", "free", "new"].map((id) => thread({ id }));
    for (const listed of [threads, [...threads].reverse()])
      assert.deepEqual(shelves(listed, { blocked: at("new", "old") }), [
        ["new", "blocked"],
        ["old", "blocked"],
        ["free", "nextAction"],
      ]);
  });

  it("orders by the end of the turn that marked, for a turn that went on past its mark", () => {
    const threads = [
      thread({ id: "early", latestAttentionAt: 5_000 }),
      thread({ id: "late", latestAttentionAt: 2_000 }),
    ];
    assert.deepEqual(shelves(threads, { blocked: at("late", "early") }), [
      ["early", "blocked"],
      ["late", "blocked"],
    ]);
  });

  it("keeps a marked thread in Waiting while anything of it works, itself or a subthread", () => {
    const working = thread({ id: "a", indicator: "runtime", runtimeStatus: "active" });
    assert.deepEqual(shelves([working], { blocked: at("a") }), [["a", "waiting"]]);
    const family = [
      thread({ id: "a" }),
      thread({ id: "child", parentThreadId: "a", indicator: "runtime" }),
    ];
    assert.deepEqual(shelves(family, { blocked: at("a") }), [["a", "waiting"]]);
  });

  it("gives a thread that asks the user something to Next Action, mark or no mark", () => {
    for (const asks of [
      { hasPendingInteraction: true },
      { indicator: "waiting-for-input" },
    ] as const) {
      const family = [
        thread({ id: "a" }),
        thread({ id: "child", parentThreadId: "a", ...asks }),
        thread({ id: "own", ...asks }),
      ];
      assert.deepEqual(
        new Map(shelves(family, { blocked: at("a", "own") }) as never),
        new Map([
          ["a", "nextAction"],
          ["own", "nextAction"],
        ]) as never,
      );
    }
  });

  it("leaves a pinned thread in Pinned, a Captain in Captains, and a parked one parked", () => {
    const threads = [
      thread({ id: "pin", isPinned: true }),
      thread({ id: "parent" }),
      thread({ id: "pinned-child", parentThreadId: "parent", isPinned: true }),
      thread({ id: "cap", originPluginId: "captain" }),
      thread({ id: "snoozed" }),
      thread({ id: "settled", isArchived: true, archivedAt: 5 }),
    ];
    const tree = buildInboxTree(threads, ({ id }) => (id === "snoozed" ? "snoozed" : "active"), {
      captainIds: new Set(["cap"]),
      blocked: at(...threads.map(({ id }) => id)),
    });
    assert.deepEqual(Object.fromEntries(tree.map((node) => [node.thread.id, node.shelf])), {
      pin: "pinned",
      parent: "pinned",
      cap: "captains",
      snoozed: "snoozed",
      settled: "settled",
    });
  });

  it("moves a family only when its parent marks itself", () => {
    const family = [thread({ id: "a" }), thread({ id: "child", parentThreadId: "a" })];
    assert.deepEqual(shelves(family, { blocked: at("child") }), [["a", "nextAction"]]);
    assert.deepEqual(shelves(family, { blocked: at("a") }), [["a", "blocked"]]);
  });

  it("shows a blocked SlopCop or Automation thread, which a folded shelf would hide", () => {
    const threads = [
      thread({ id: "slop", originPluginId: "slopcop" }),
      thread({ id: "auto" }),
      thread({ id: "quiet" }),
    ];
    assert.deepEqual(
      shelves(threads, {
        automationIds: new Set(["auto", "quiet"]),
        blocked: at("slop", "auto"),
      }),
      [
        ["slop", "blocked"],
        ["auto", "blocked"],
        ["quiet", "automation"],
      ],
    );
  });
});

describe("shelf arrival order", () => {
  const active = () => "active" as const;
  const ids = (tree: ReturnType<typeof buildInboxTree>) => tree.map((node) => node.thread.id);

  it("keeps a row's place while its clocks bump inside one shelf", () => {
    const arrivals = createShelfArrivals();
    const first = buildInboxTree(
      [
        thread({ id: "a", latestAttentionAt: 300 }),
        thread({ id: "b", latestAttentionAt: 200 }),
        thread({ id: "w", indicator: "runtime", updatedAt: 100 }),
      ],
      active,
      { arrivals },
    );
    assert.deepEqual(ids(first), ["a", "b", "w"]);

    // Reading b and a rename on w bump both clocks. Same shelf, same place.
    const bumped = buildInboxTree(
      [
        thread({ id: "a", latestAttentionAt: 300 }),
        thread({ id: "b", latestAttentionAt: 9_999, updatedAt: 9_999 }),
        thread({ id: "w", indicator: "runtime", updatedAt: 8_888 }),
      ],
      active,
      { arrivals },
    );
    assert.deepEqual(ids(bumped), ["a", "b", "w"]);

    // Without session memory the same bump would re-sort b to the top.
    const cold = buildInboxTree(
      [
        thread({ id: "a", latestAttentionAt: 300 }),
        thread({ id: "b", latestAttentionAt: 9_999, updatedAt: 9_999 }),
        thread({ id: "w", indicator: "runtime", updatedAt: 8_888 }),
      ],
      active,
    );
    assert.deepEqual(ids(cold), ["b", "a", "w"]);
  });

  it("re-enters a shelf at the top after leaving it", () => {
    const arrivals = createShelfArrivals();
    buildInboxTree(
      [
        thread({ id: "a", latestAttentionAt: 100 }),
        thread({ id: "b", indicator: "runtime", updatedAt: 200 }),
      ],
      active,
      { arrivals },
    );
    // a starts a new turn: nextAction -> waiting is a shelf move, so it lands
    // on top of the waiting b arrived in earlier.
    const tree = buildInboxTree(
      [
        thread({ id: "a", indicator: "runtime", latestAttentionAt: 100, updatedAt: 400 }),
        thread({ id: "b", indicator: "runtime", updatedAt: 900 }),
      ],
      active,
      { arrivals, now: 1_000 },
    );
    assert.deepEqual(ids(tree), ["a", "b"]);
    assert.equal(tree[0]?.shelf, "waiting");
  });

  it("sorts snoozed by when the snooze was set, re-snooze included", () => {
    const arrivals = createShelfArrivals();
    const snoozedAt: Record<string, number> = { s1: 100, s2: 200 };
    const sort = {
      arrivals,
      snoozedAtFor: (item: PluginSidebarThread) => snoozedAt[item.id] ?? null,
    };
    const snoozeAll = () => "snoozed" as const;
    const tree = buildInboxTree([thread({ id: "s1" }), thread({ id: "s2" })], snoozeAll, sort);
    assert.deepEqual(ids(tree), ["s2", "s1"]);

    // A re-snooze rewrites snoozedAt, and the live key lands the row on top.
    snoozedAt["s1"] = 300;
    const resnoozed = buildInboxTree([thread({ id: "s1" }), thread({ id: "s2" })], snoozeAll, sort);
    assert.deepEqual(ids(resnoozed), ["s1", "s2"]);
  });

  it("sorts settled by when it settled, not by input order", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "old", isArchived: true, archivedAt: 10 }),
        thread({ id: "new", isArchived: true, archivedAt: 30 }),
        thread({ id: "mid", isArchived: true, archivedAt: 20 }),
      ],
      active,
    );
    assert.deepEqual(ids(tree), ["new", "mid", "old"]);
  });

  it("sorts a family by the root's arrival — a busier child never pulls it up", () => {
    const arrivals = createShelfArrivals();
    const tree = buildInboxTree(
      [
        thread({ id: "a", latestAttentionAt: 200 }),
        thread({ id: "f", latestAttentionAt: 100 }),
        thread({
          id: "f-child",
          parentThreadId: "f",
          latestAttentionAt: 9_999,
          updatedAt: 9_999,
        }),
      ],
      active,
      { arrivals },
    );
    assert.deepEqual(ids(tree), ["a", "f"]);
  });
});

describe("pinned order", () => {
  const active = () => "active" as const;
  const ids = (tree: ReturnType<typeof buildInboxTree>) => tree.map((node) => node.thread.id);

  it("orders pinned rows by bb's pin sort key, not their arrival", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "a", isPinned: true, pinSortKey: "key-b", latestAttentionAt: 9_999 }),
        thread({ id: "b", isPinned: true, pinSortKey: "key-a", latestAttentionAt: 1 }),
      ],
      active,
    );
    assert.deepEqual(ids(tree), ["b", "a"]);
  });

  it("positions a family at its most prominent pinned member", () => {
    // The child's key ranks first in bb's order, so the family leads the
    // pinned shelf even though its root is unpinned.
    const tree = buildInboxTree(
      [
        thread({ id: "other", isPinned: true, pinSortKey: "b" }),
        thread({ id: "root" }),
        thread({ id: "child", parentThreadId: "root", isPinned: true, pinSortKey: "a" }),
      ],
      active,
    );
    assert.deepEqual(ids(tree), ["root", "other"]);
  });

  it("lets a pinned root's own key shadow its pinned descendants", () => {
    // bb's pinned sidebar never lists a thread under a pinned ancestor, so
    // the child's better key cannot pull the family above "other".
    const tree = buildInboxTree(
      [
        thread({ id: "other", isPinned: true, pinSortKey: "b" }),
        thread({ id: "root", isPinned: true, pinSortKey: "c" }),
        thread({ id: "child", parentThreadId: "root", isPinned: true, pinSortKey: "a" }),
      ],
      active,
    );
    assert.deepEqual(ids(tree), ["other", "root"]);
  });

  it("keeps arrival order for pinned rows bb reports without a key", () => {
    const tree = buildInboxTree(
      [
        thread({ id: "new", isPinned: true, latestAttentionAt: 200 }),
        thread({ id: "old", isPinned: true, latestAttentionAt: 100 }),
        thread({ id: "keyed", isPinned: true, pinSortKey: "key-a", latestAttentionAt: 50 }),
      ],
      active,
    );
    assert.deepEqual(ids(tree), ["keyed", "new", "old"]);
  });
});
