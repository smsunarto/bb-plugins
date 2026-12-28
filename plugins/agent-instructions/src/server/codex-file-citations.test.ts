import { expect, onTestFinished, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
} from "@get-bb/plugin-sdk/testing";
import plugin from "./server.ts";

const DIRECTIVE = ":codex-file-citation{";

async function load(rules: { id: string; instructions: string }[] = []) {
  const dataDir = await mkdtemp(join(tmpdir(), "codex-citations-test-"));
  const { bb, harness } = createFakePluginHost({ pluginId: "agent-instructions", dataDir });
  onTestFinished(async () => {
    await harness.lifecycle.dispose();
    await rm(dataDir, { recursive: true, force: true });
  });
  await plugin(bb);
  const when = { hosts: [], providers: [], models: [], projects: [] };
  const { revision } = (await harness.callRpc("rules")) as { revision: number };
  await harness.callRpc("saveRules", {
    rules: rules.map((rule) => ({ ...rule, name: "", enabled: true, when })),
    revision,
  });
  return async (provider: string) =>
    (
      await harness.resolveAgentConfiguration(
        makePluginAgentConfigurationContext({ provider: { id: provider, model: "any" } }),
      )
    ).instructions;
}

test("a Codex thread is told to link files instead of writing the directive", async () => {
  const text = await (await load())("codex");
  expect(text).toContain(DIRECTIVE);
  expect(text).toContain("Never write that directive");
  expect(text).toContain("[Report.pdf](/absolute/path/Report.pdf)");
});

test("the text follows the user's rules", async () => {
  const text = await (await load([{ id: "mine", instructions: "My rule." }]))("codex");
  expect(text).toStartWith("My rule.\n\n## File citations\n");
});

test("other agents get only the user's rules", async () => {
  const instructionsFor = await load([{ id: "mine", instructions: "My rule." }]);
  expect(await instructionsFor("claude-code")).toBe("My rule.");
  expect(await (await load())("claude-code")).toBeNull();
});
