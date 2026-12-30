import { describe, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { makePluginAgentConfigurationContext } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { withGtdPlugin } from "./helpers.ts";

describe("public feature opt-ins", () => {
  test("new installs keep optional enhancements off", async () => {
    await withGtdPlugin({ agentSkillIds: ["configure-gtd-naming"] }, async ({ harness }) => {
      const descriptors = harness.inspection.registrations.settingsDescriptors;
      for (const key of ["mobileHaptics", "automaticallyNameThreads"]) {
        assert.equal(descriptors[key]?.default, false, key);
      }
      assert.equal(descriptors.gitButlerBranches, undefined);
      assert.equal(
        harness.inspection.registrations.rpcMethods.includes("listEnvironmentBranches"),
        false,
      );
      const config = await harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext(),
      );
      assert.deepEqual(
        config.tools.map(({ name }) => name),
        ["mark_blocked"],
      );
      assert.equal(harness.inspection.sdk.callsTo("environments.get").length, 0);
      assert.equal(harness.inspection.sdk.callsTo("threads.spawn").length, 0);
    });
  });

  test("saved Projects opt-ins cannot restore the removed feature after reload", async () => {
    await withGtdPlugin(
      {
        agentSkillIds: ["configure-gtd-naming"],
        settings: { projectsEnabled: true, subscriptionsEnabled: true },
      },
      async ({ harness: initial }) => {
        let harness = initial;
        for (let reload = 0; reload < 2; reload++) {
          const registrations = harness.inspection.registrations;
          for (const key of ["projectsEnabled", "subscriptionsEnabled", "slackBotToken"]) {
            assert.equal(registrations.settingsDescriptors[key], undefined);
          }
          assert.deepEqual(
            registrations.agentTools.map(({ name }) => name),
            ["mark_blocked"],
          );
          assert.equal(registrations.rpcMethods.includes("listInitiatives"), false);
          assert.equal(registrations.rpcMethods.includes("createInitiative"), false);
          assert.equal(registrations.rpcMethods.includes("runSubscriptionNow"), false);
          assert.equal(
            registrations.services.some((service) => service.name === "initiative-subscriptions"),
            false,
          );
          const config = await harness.behavior.resolveAgentConfiguration(
            makePluginAgentConfigurationContext(),
          );
          assert.deepEqual(
            config.tools.map(({ name }) => name),
            ["mark_blocked"],
          );
          if (reload === 0) ({ harness } = await harness.lifecycle.reload(plugin));
        }
      },
    );
  });
});
