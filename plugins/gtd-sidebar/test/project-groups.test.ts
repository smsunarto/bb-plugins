import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { buildInboxTree, visibleInboxRows } from "../lib/inbox-tree.ts";
import {
  applyProjectMove,
  groupRowsByProject,
  needsUser,
  projectDropEdge,
  projectDropReorderArgs,
  settleProjectOrderDrop,
  settleProjectOrderOverride,
  shelvedCaptainIds,
} from "../lib/project-groups.ts";
import { makeSidebarThread } from "./helpers.ts";

const thread = (id: string, overrides: Partial<PluginSidebarThread> = {}) =>
  makeSidebarThread(id, { displayTitle: "", ...overrides });

function rows(
  threads: PluginSidebarThread[],
  shelf = "nextAction",
  captainIds?: ReadonlySet<string>,
) {
  const tree = buildInboxTree(threads, () => "active", { captainIds }).filter(
    (node) => node.shelf === shelf,
  );
  return visibleInboxRows(tree, new Set());
}

const ids = (group: { rows: { node: { thread: { id: string } } }[] }) =>
  group.rows.map((row) => row.node.thread.id);

describe("project groups", () => {
  it("keeps a child under its root whatever project the child belongs to", () => {
    const groups = groupRowsByProject(
      rows([
        thread("root"),
        thread("child", { parentThreadId: "root", projectId: "two" }),
        thread("other", { projectId: "two", latestAttentionAt: 50 }),
      ]),
    );
    assert.deepEqual(
      groups.map((group) => [group.projectId, ids(group), group.families]),
      [
        ["one", ["root", "child"], 1],
        ["two", ["other"], 1],
      ],
    );
  });

  describe("the Captains shelf's Shelved group", () => {
    it("shelves a hidden Captain only on a confirmed Needs you count of 0", () => {
      const hidden = new Set(["cap_b", "cap_c"]);
      assert.equal(shelvedCaptainIds(hidden, { cap_b: 0, cap_c: 0, cap_a: 3 }), hidden);
      assert.deepEqual([...shelvedCaptainIds(hidden, { cap_b: 2, cap_c: 0 })], ["cap_c"]);
      // An unknown count never shelves: it keeps the Captain where it is.
      assert.deepEqual([...shelvedCaptainIds(hidden, { cap_c: 0 })], ["cap_c"]);
      assert.equal(shelvedCaptainIds(new Set(), {}).size, 0);
    });
  });

  it("treats every raised-hand status as needing the user", () => {
    assert.equal(needsUser(thread("a")), false);
    assert.equal(needsUser(thread("a", { indicator: "runtime" })), false);
    assert.equal(needsUser(thread("a", { isUnread: true })), true);
    assert.equal(needsUser(thread("a", { hasPendingInteraction: true })), true);
    assert.equal(needsUser(thread("a", { indicator: "waiting-for-input" })), true);
    assert.equal(needsUser(thread("a", { indicator: "unread-error" })), true);
  });
});

describe("projectDropEdge", () => {
  it("lands after a lower target and before a higher one", () => {
    // In a vertical sortable the dragged item takes the target's index, so
    // dragging down ends below the target and dragging up ends above it.
    assert.equal(projectDropEdge(0, 2), "after");
    assert.equal(projectDropEdge(2, 0), "before");
    assert.equal(projectDropEdge(0, 1), "after");
    assert.equal(projectDropEdge(1, 0), "before");
  });
});

describe("projectDropReorderArgs", () => {
  it("jumps projects the shelf does not show, anchored in bb's full order", () => {
    // The shelf only renders ["one", "three"] but bb's order carries
    // "hidden" between them; dropping "one" after "three" lands it at the
    // end of bb's order, past the hidden project too.
    const full = ["one", "hidden", "three"];
    assert.deepEqual(projectDropReorderArgs("one", "three", "after", full), {
      previousProjectId: "three",
      nextProjectId: null,
    });
    // And dropping "three" before "one" jumps it ahead of "hidden" as well.
    assert.deepEqual(projectDropReorderArgs("three", "one", "before", full), {
      previousProjectId: null,
      nextProjectId: "one",
    });
  });
});

describe("applyProjectMove", () => {
  const order = ["one", "two", "three"];

  it("predicts the order the resolved anchors describe", () => {
    assert.deepEqual(
      applyProjectMove(order, "three", { previousProjectId: null, nextProjectId: "one" }),
      ["three", "one", "two"],
    );
    assert.deepEqual(
      applyProjectMove(order, "one", { previousProjectId: "three", nextProjectId: null }),
      ["two", "three", "one"],
    );
    assert.deepEqual(
      applyProjectMove(order, "one", { previousProjectId: "two", nextProjectId: "three" }),
      ["two", "one", "three"],
    );
  });
});

describe("settleProjectOrderOverride", () => {
  it("does not let an older response replace a newer drag", () => {
    const first = ["beta", "alpha", "gamma"];
    const second = ["gamma", "beta", "alpha"];

    assert.equal(settleProjectOrderOverride(second, first, ["alpha", "beta", "gamma"]), second);
  });
});

describe("project order override", () => {
  const base = ["alpha", "beta", "gamma"];
  const optimistic = ["beta", "alpha", "gamma"];

  it("settles a drop to bb's answer, or drops it when bb refuses", () => {
    const canonical = ["beta", "alpha", "gamma"];
    assert.deepEqual(
      settleProjectOrderDrop({ base, order: optimistic }, base, optimistic, canonical),
      {
        base,
        order: canonical,
      },
    );
    assert.equal(settleProjectOrderDrop({ base, order: optimistic }, base, optimistic, null), null);
  });
});
