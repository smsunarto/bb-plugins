import assert from "node:assert/strict";
import { onTestFinished, test } from "vite-plus/test";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import nanocode from "./server.ts";

test("the picker advertises only enforced modes and gives each model real controls", async () => {
  const { bb, harness } = createFakePluginHost({
    pluginId: "nanocode",
    experimental_hostEntry: true,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  nanocode(bb);
  const [provider] = harness.inspection.registrations.providerRegistrations;
  assert.ok(provider);
  assert.equal(provider.id, "nanocode");
  assert.equal(provider.models.scope, "host");
  assert.deepEqual(provider.capabilities.permissionModes, ["full"]);
  assert.equal(provider.capabilities.fork, "none");
  const levels = provider.reasoningLevels?.map((level) => level.id);
  assert.deepEqual(levels, [...provider.capabilities.reasoningLevels, "persistent"]);
  assert.equal(provider.maintenance.installation, true);
  const ctx = (id: string) => makePluginAgentConfigurationContext({ provider: { id } });
  const included = await harness.behavior.resolveAgentConfiguration(ctx("nanocode"));
  const excluded = await harness.behavior.resolveAgentConfiguration(ctx("codex"));
  assert.match(included.instructions ?? "", /tool_search/);
  assert.ok(!excluded.instructions);
});
