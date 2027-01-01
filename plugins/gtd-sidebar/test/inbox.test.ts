import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { buildInboxTree, visibleInboxRows } from "../lib/inbox-tree.ts";
import { childrenOf, parentOf } from "../lib/inbox.ts";
import { makeSidebarThread } from "./helpers.ts";

function thread(overrides: Partial<PluginSidebarThread> = {}): PluginSidebarThread {
  return makeSidebarThread({
    projectId: "proj_1",
    title: "A thread",
    ...overrides,
  });
}

describe("parentOf", () => {
  it("returns null when the parent row is gone", () => {
    const threads = [thread({ id: "child", parentThreadId: "deleted" })];
    assert.equal(parentOf(threads, "child"), null);
  });
});

describe("inbox families", () => {
  const active = () => "active" as const;
  const ids = (rows: ReturnType<typeof visibleInboxRows>) => rows.map((row) => row.node.thread.id);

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
});
