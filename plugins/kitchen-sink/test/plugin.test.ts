import { expect, onTestFinished, test } from "vite-plus/test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";

import plugin from "../src/server/server.ts";
import { WORKSPACE_CHANGED_CHANNEL } from "../src/shared/contract.ts";

test("publishes completion signals only when a thread becomes idle", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "kitchen-sink" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const thread = makeThreadResponse({ id: "thread-9" });

  await harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: null });
  await harness.emitThreadEvent("thread.failed", { thread, error: "boom" });
  await harness.emitThreadEvent("thread.archived", { thread });
  await harness.emitThreadEvent("thread.deleted", { thread });
  await harness.emitThreadEvent("thread.active", { thread });

  expect(
    harness.realtimeSignals.filter((entry) => entry.channel === WORKSPACE_CHANGED_CHANNEL),
  ).toEqual([
    {
      channel: WORKSPACE_CHANGED_CHANNEL,
      payload: { threadId: "thread-9", parentThreadId: null, reason: "idle" },
    },
  ]);
});
