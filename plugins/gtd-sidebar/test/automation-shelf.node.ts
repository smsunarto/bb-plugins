import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";

async function withPlugin(
  run: (harness: ReturnType<typeof createFakePluginHost>["harness"]) => Promise<void>,
) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "gtd-sidebar",
    sdk: {
      subscribe: () => () => {},
      threads: {
        list: async () => [],
        get: async ({ threadId }: { threadId: string }) => {
          if (threadId === "thr_missing") throw new Error("thread not found");
          return makeThreadResponse({ id: threadId, title: "Intake converter" });
        },
      },
    },
  });
  await plugin(bb);
  try {
    await run(harness);
  } finally {
    await harness.lifecycle.dispose();
  }
}

type Harness = Parameters<Parameters<typeof withPlugin>[0]>[0];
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

  it("refuses an unknown shelf or thread with nothing written", async () => {
    await withPlugin(async (harness) => {
      const badShelf = await shelve(harness, "thr_conv", "slopcop");
      assert.equal(badShelf.exitCode, 2);
      assert.match(badShelf.stderr, /--shelf automation or --shelf default/);
      const missing = await shelve(harness, "thr_missing", "automation");
      assert.equal(missing.exitCode, 1);
      assert.match(missing.stderr, /No thread thr_missing/);
      const notAThread = await shelve(harness, "converter", "automation");
      assert.equal(notAThread.exitCode, 2);
      assert.deepEqual(await shelved(harness), { threadIds: [] });
    });
  });

  it("forgets a deleted thread", async () => {
    await withPlugin(async (harness) => {
      await shelve(harness, "thr_a", "automation");
      await shelve(harness, "thr_b", "automation");
      await harness.behavior.emitThreadEvent("thread.deleted", {
        thread: makeThreadResponse({ id: "thr_a" }),
      });
      assert.deepEqual(await shelved(harness), { threadIds: ["thr_b"] });
    });
  });
});
