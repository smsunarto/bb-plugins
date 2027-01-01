import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import plugin from "./server";
import { MAX_STARRED_MODELS } from "../contract/starred-models";

const opus = { providerId: "claude-code", model: "claude-opus-5-5" };
const sol = { providerId: "codex", model: "gpt-6.1-sol" };

async function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "t3-composer" });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  return harness;
}

describe("starred models storage", () => {
  it("changes nothing when a change is repeated", async () => {
    const harness = await host();
    const change = { add: [opus], remove: [sol] };
    const first = await harness.behavior.callRpc("changeStarredModels", change);
    expect(await harness.behavior.callRpc("changeStarredModels", change)).toEqual(first);
    expect(first).toEqual({ models: [opus] });
  });

  it("refuses a list longer than the limit and keeps the stored one", async () => {
    const harness = await host();
    const many = Array.from({ length: MAX_STARRED_MODELS }, (_, index) => ({
      providerId: "codex",
      model: `model-${index}`,
    }));
    await harness.behavior.callRpc("changeStarredModels", { add: many, remove: [] });
    await expect(
      harness.behavior.callRpc("changeStarredModels", { add: [opus], remove: [] }),
    ).rejects.toThrow(/up to 200 models/u);
    const stored = (await harness.behavior.callRpc("starredModels", null)) as { models: unknown[] };
    expect(stored.models).toHaveLength(MAX_STARRED_MODELS);
  });
});
