import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { type GtdPluginHost, withGtdPlugin } from "./helpers.ts";

type Harness = GtdPluginHost["harness"];

const withPlugin = (run: (harness: Harness) => Promise<void>) =>
  withGtdPlugin({ sdk: { threads: { list: async () => [] } } }, ({ harness }) => run(harness));

const collapsed = (harness: Harness, familyIds: string[]) =>
  harness.behavior.callRpc("listCollapsedThreads", { familyIds });

const fold = (harness: Harness, threadId: string, isCollapsed: boolean) =>
  harness.behavior.callRpc("setThreadCollapsed", { threadId, collapsed: isCollapsed });

describe("family folds", () => {
  it("folds every family until it is opened, and refreshes fold reads on each change", async () => {
    await withPlugin(async (harness) => {
      assert.deepEqual(await collapsed(harness, ["a", "b"]), { threadIds: ["a", "b"] });
      const before = harness.inspection.experimental_rpcInvalidations.length;
      assert.deepEqual(await fold(harness, "a", false), { expandedThreadIds: ["a"] });
      assert.deepEqual(harness.inspection.experimental_rpcInvalidations.slice(before), [
        ["collapsed"],
      ]);
      assert.deepEqual(await collapsed(harness, ["a", "b"]), { threadIds: ["b"] });
      assert.deepEqual(await fold(harness, "a", true), { expandedThreadIds: [] });
      assert.deepEqual(await collapsed(harness, ["a", "b"]), { threadIds: ["a", "b"] });
    });
  });

  it("keeps both of two overlapping toggles from different windows", async () => {
    await withPlugin(async (harness) => {
      await Promise.all([fold(harness, "a", false), fold(harness, "b", false)]);
      assert.deepEqual(await collapsed(harness, ["a", "b"]), { threadIds: [] });
    });
  });

  it("forgets an opened family once its parent is deleted", async () => {
    await withPlugin(async (harness) => {
      await fold(harness, "a", false);
      await fold(harness, "b", false);
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "a" }),
      });
      assert.deepEqual(await fold(harness, "b", false), { expandedThreadIds: ["b"] });
    });
  });
});
