import assert from "node:assert/strict";
import { join } from "node:path";
import { onTestFinished, test } from "vite-plus/test";
import {
  createFakePluginHost,
  experimental_scanPublicSdkOnly as scan,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import nanocode from "./server.ts";
import { parseModels } from "../shared/models.ts";

test("the provider depends only on public bb APIs", () => {
  const report = scan(join(import.meta.dirname, "../.."), {
    allow: [/^@bb-plugins\/(?:instructions|testing)$/],
  });
  assert.ok(report.files.includes(join("src", "host", "host.ts")));
  const unexpected = report.violations.filter(
    ({ file, reason, specifier }) =>
      !(
        file === "vite.config.ts" &&
        reason === "outside-package" &&
        specifier === "../../vite.package.config.ts"
      ) &&
      !(
        file.includes(".test.") &&
        reason === "outside-allowlist" &&
        specifier === "vite-plus/test"
      ),
  );
  assert.deepEqual(unexpected, []);
  assert.deepEqual(report.privateDependencies, []);
});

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

test("catalog recognizes Nanocode 1.0 thinking, speed, gateways and custom defaults", () => {
  const list = parseModels(
    `Codex
  gpt-6.3-astra  thinking low/medium/high/xhigh/max/ultra/persistent default low    fast
  gpt-6.2-sol    thinking low/high/ultra default high    fast · ultrafast
  gpt-6.2-sol    thinking low default low
  invalid        thinking none default high
Claude
  claude-opus-5-5 thinking low/medium/xhigh default medium fast
  claude-haiku-4-5 thinking none default none
  not a model
Antigravity
  gemini-4-neon thinking low/medium/high/xhigh default high
Tempo · paid
  tempo/costly  thinking low/high default low
`,
    "model    claude-opus-5-5  built-in\nthinking xhigh  built-in",
  );
  assert.deepEqual(
    list.map((m) => m.displayName),
    ["GPT-6.3 Astra", "GPT-6.2 Sol", "Claude Opus 5.5", "Claude Haiku 4.5", "Gemini 4 Neon"],
  );
  assert.deepEqual(
    list.filter((m) => m.isDefault).map((m) => m.defaultReasoningEffort),
    ["xhigh"],
  );
  assert.equal(list[0]?.supportedReasoningEfforts.at(-1)?.reasoningEffort, "persistent");
  assert.deepEqual(
    list[1]?.supportedServiceTiers?.map((v) => v.id),
    ["fast", "ultrafast"],
  );
  assert.deepEqual(list[3]?.supportedServiceTiers, []);
  assert.deepEqual(
    list[1]?.sessionOptions?.map((v) => v.id),
    ["delegation", "orchestration"],
  );
  assert.deepEqual(
    list[2]?.sessionOptions?.map((v) => v.id),
    ["delegation"],
  );
});
