import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test } from "vite-plus/test";
import { loadModels } from "../src/server/models.ts";

const NEON = { providerId: "acp-antigravity", model: "gemini-4-neon", reasoningLevel: "high" };
const FABLE = { providerId: "claude-code", model: "claude-fable-5-2", reasoningLevel: "high" };

function host() {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-advisor" });
  onTestFinished(() => harness.lifecycle.dispose());
  return bb;
}

test("Codex and Claude Code start with an advisor, other agents without", async () => {
  const models = await loadModels(host());
  expect(models.all()).toEqual({ "claude-code": FABLE, codex: NEON });
  expect(models.of("devin")).toBeNull();
  // A name every object has is not an agent.
  expect(models.of("constructor")).toBeNull();
});

test("picks and turned-off advisors survive a reload", async () => {
  const bb = host();
  const models = await loadModels(bb);
  await models.set("devin", FABLE);
  expect(await models.set("codex", null)).toEqual({ "claude-code": FABLE, devin: FABLE });
  expect((await loadModels(bb)).all()).toEqual({ "claude-code": FABLE, devin: FABLE });
});

test("unreadable stored picks fall back to the defaults", async () => {
  const bb = host();
  await bb.storage.kv.set("models", { codex: { model: 4 } });
  expect((await loadModels(bb)).of("codex")).toEqual(NEON);
});
