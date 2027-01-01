import assert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { type GtdPluginHost, withGtdPlugin } from "./helpers.ts";

type Harness = GtdPluginHost["harness"];

const withPlugin = (run: (harness: Harness) => Promise<void>) =>
  withGtdPlugin(
    {
      sdk: {
        threads: {
          list: async () => [],
          get: async ({ threadId }: { threadId: string }) => {
            if (threadId === "thr_missing") throw new Error("thread not found");
            return makeThreadResponse({ id: threadId, title: "Intake converter" });
          },
        },
      },
    },
    ({ harness }) => run(harness),
  );

const shelved = (harness: Harness) => harness.behavior.callRpc("listAutomationThreads", {});
const shelve = (harness: Harness, threadId: string, shelf: string) =>
  harness.behavior.runCli(["shelve", threadId, "--shelf", shelf]);

describe("bb gtd-sidebar shelve", () => {
  it("shelves a thread on Automation and back, refreshing every window's read", async () => {
    await withPlugin(async (harness) => {
      assert.deepEqual(await shelved(harness), { threadIds: [] });
      const before = harness.inspection.experimental_rpcInvalidations.length;
      const moved = await shelve(harness, "thr_conv", "automation");
      assert.equal(moved.exitCode, 0);
      assert.equal(moved.stdout, 'Moved "Intake converter" to the Automation shelf.\n');
      assert.deepEqual(harness.inspection.experimental_rpcInvalidations.slice(before), [
        ["automation"],
      ]);
      assert.deepEqual(await shelved(harness), { threadIds: ["thr_conv"] });
      // Shelving twice changes nothing.
      await shelve(harness, "thr_conv", "automation");
      assert.deepEqual(await shelved(harness), { threadIds: ["thr_conv"] });
      assert.equal((await shelve(harness, "thr_conv", "default")).exitCode, 0);
      assert.deepEqual(await shelved(harness), { threadIds: [] });
    });
  });
});
