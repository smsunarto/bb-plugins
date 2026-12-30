import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ThreadGroupRecord } from "../lib/rpc-contract.ts";
import plugin from "../server.ts";
import { withGtdPlugin } from "./helpers.ts";

describe("cross-project thread groups RPCs and lifecycle", () => {
  it("supports group CRUD, membership moves, removals, and ungrouping without deleting threads", async () => {
    await withGtdPlugin(async ({ harness }) => {
      assert.deepEqual(await harness.behavior.callRpc("listGroups", {}), { groups: [] });

      const createdA = (await harness.behavior.callRpc("createGroup", {
        name: "Auth Refactor",
        icon: "Layers",
        threadIds: ["thr_1", "thr_2"],
      })) as { group: ThreadGroupRecord; groups: ThreadGroupRecord[] };

      assert.ok(createdA.group.id.startsWith("grp_"));
      assert.equal(createdA.group.name, "Auth Refactor");
      assert.equal(createdA.group.icon, "Layers");
      assert.equal(createdA.group.collapsed, false);
      assert.deepEqual(createdA.group.threadIds, ["thr_1", "thr_2"]);

      const createdB = (await harness.behavior.callRpc("createGroup", {
        name: "Mobile Polish",
        icon: "Globe",
      })) as { group: ThreadGroupRecord; groups: ThreadGroupRecord[] };
      assert.equal(createdB.groups.length, 2);

      // Update name, icon, collapsed.
      const updated = (await harness.behavior.callRpc("updateGroup", {
        groupId: createdA.group.id,
        name: "Auth v2",
        icon: "Anchor",
        collapsed: true,
      })) as { group: ThreadGroupRecord | null; groups: ThreadGroupRecord[] };
      assert.equal(updated.group?.name, "Auth v2");
      assert.equal(updated.group?.icon, "Anchor");
      assert.equal(updated.group?.collapsed, true);

      // Moving thr_2 to group B removes it from group A atomically.
      const moved = (await harness.behavior.callRpc("addThreadsToGroup", {
        groupId: createdB.group.id,
        threadIds: ["thr_2", "thr_3"],
      })) as { ok: boolean; groups: ThreadGroupRecord[] };
      assert.equal(moved.ok, true);
      assert.deepEqual(moved.groups.find((g) => g.id === createdA.group.id)?.threadIds, ["thr_1"]);
      assert.deepEqual(moved.groups.find((g) => g.id === createdB.group.id)?.threadIds, [
        "thr_2",
        "thr_3",
      ]);

      // Removing thr_3 leaves thr_2 in group B.
      const removed = (await harness.behavior.callRpc("removeThreadsFromGroup", {
        threadIds: ["thr_3"],
      })) as { ok: boolean; groups: ThreadGroupRecord[] };
      assert.equal(removed.ok, true);
      assert.deepEqual(removed.groups.find((g) => g.id === createdB.group.id)?.threadIds, [
        "thr_2",
      ]);

      // Deleting group A ungroups thr_1 without touching threads.delete.
      const deleted = (await harness.behavior.callRpc("deleteGroup", {
        groupId: createdA.group.id,
      })) as { ok: boolean; groups: ThreadGroupRecord[] };
      assert.equal(deleted.ok, true);
      assert.equal(deleted.groups.length, 1);
      assert.equal(deleted.groups[0]?.id, createdB.group.id);
      assert.equal(harness.inspection.sdk.callsTo("threads.delete").length, 0);
      assert.ok(
        harness.inspection.experimental_rpcInvalidations.some(
          (tags) => tags !== null && tags.includes("groups"),
        ),
      );
    });
  });

  it("auto-groups newly created child and forked threads with their parent when enabled", async () => {
    await withGtdPlugin({ settings: { enableThreadGroups: true } }, async ({ harness }) => {
      const { group } = (await harness.behavior.callRpc("createGroup", {
        name: "Release",
        threadIds: ["thr_parent"],
      })) as { group: ThreadGroupRecord };

      // Child thread inherits parent's group.
      await harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({ id: "thr_child", parentThreadId: "thr_parent" }),
      });
      // Forked thread (via sourceThreadId) inherits source parent's group.
      await harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id: "thr_fork",
          originKind: "fork",
          parentThreadId: null,
          sourceThreadId: "thr_parent",
        }),
      });
      // Unrelated thread is not grouped.
      await harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({ id: "thr_other", parentThreadId: null }),
      });

      const { groups } = (await harness.behavior.callRpc("listGroups", {})) as {
        groups: ThreadGroupRecord[];
      };
      assert.deepEqual(groups.find((g) => g.id === group.id)?.threadIds.sort(), [
        "thr_child",
        "thr_fork",
        "thr_parent",
      ]);

      // Deleting thr_child cleans up its membership.
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_child" }),
      });
      const afterDelete = (await harness.behavior.callRpc("listGroups", {})) as {
        groups: ThreadGroupRecord[];
      };
      assert.deepEqual(afterDelete.groups.find((g) => g.id === group.id)?.threadIds.sort(), [
        "thr_fork",
        "thr_parent",
      ]);
    });
  });

  it("does not auto-group child threads when enableThreadGroups is false", async () => {
    await withGtdPlugin({ settings: { enableThreadGroups: false } }, async ({ harness }) => {
      const { group } = (await harness.behavior.callRpc("createGroup", {
        name: "Release",
        threadIds: ["thr_parent"],
      })) as { group: ThreadGroupRecord };

      await harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({ id: "thr_child", parentThreadId: "thr_parent" }),
      });

      const { groups } = (await harness.behavior.callRpc("listGroups", {})) as {
        groups: ThreadGroupRecord[];
      };
      assert.deepEqual(groups.find((g) => g.id === group.id)?.threadIds, ["thr_parent"]);
    });
  });

  it("preserves append-only migrations and stored groups across reload", async () => {
    await withGtdPlugin(async ({ harness: initial }) => {
      const { group } = (await initial.behavior.callRpc("createGroup", {
        name: "Persisted",
        icon: "Clock",
        threadIds: ["thr_1"],
      })) as { group: ThreadGroupRecord };

      const { harness: reloaded } = await initial.lifecycle.reload(plugin);
      const { groups } = (await reloaded.behavior.callRpc("listGroups", {})) as {
        groups: ThreadGroupRecord[];
      };
      assert.equal(groups.length, 1);
      assert.equal(groups[0]?.id, group.id);
      assert.equal(groups[0]?.name, "Persisted");
      assert.deepEqual(groups[0]?.threadIds, ["thr_1"]);
    });
  });
});
