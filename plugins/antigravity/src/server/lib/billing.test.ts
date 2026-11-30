import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginSettingValue } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { billingGetMethod, billingSetMethod } from "./billing.ts";

const hosts: { lifecycle: { dispose(): Promise<void> } }[] = [];
after(async () => {
  for (const harness of hosts.splice(0)) await harness.lifecycle.dispose();
});

async function loaded(settings?: Record<string, PluginSettingValue>) {
  const host = createFakePluginHost({
    pluginId: "antigravity",
    ...(settings === undefined ? {} : { settings }),
  });
  hosts.push(host.harness);
  await plugin(host.bb);
  const [provider] = host.harness.inspection.registrations.providerRegistrations;
  assert.ok(provider, "expected antigravity provider registration");
  return { ...host, provider };
}

test("deriveProviderOptions bills a Google Cloud project only when it is on and has a project", async () => {
  const { provider } = await loaded();
  const derive = (settings: Readonly<Record<string, PluginSettingValue | undefined>>) =>
    provider.deriveProviderOptions?.({
      threadId: "thr_1",
      projectId: "proj_1",
      model: "gemini-4-neon",
      permissionMode: "auto",
      settings,
    });

  assert.deepEqual(derive({ googleCloudProject: "example-ai" }), {});
  assert.deepEqual(derive({ googleCloudBilling: true }), {});
  assert.deepEqual(derive({ googleCloudBilling: true, googleCloudProject: "  " }), {});
  assert.deepEqual(
    derive({ googleCloudBilling: true, googleCloudProject: " example-ai " }),
    {
      acpLaunchSpec: {
        displayName: "Antigravity",
        command: "agy",
        args: ["acp"],
        env: {
          AGY_ADC_AUTH: "true",
          GOOGLE_CLOUD_PROJECT: "example-ai",
          GOOGLE_CLOUD_LOCATION: "global",
        },
      },
    },
  );
  assert.deepEqual(
    (
      derive({
        googleCloudBilling: true,
        googleCloudProject: "example-ai",
        googleCloudLocation: "us",
      }) as { acpLaunchSpec: { env: Record<string, string> } }
    ).acpLaunchSpec.env.GOOGLE_CLOUD_LOCATION,
    "us",
  );
});

test("billing RPC reads and flips Google Cloud billing", async () => {
  const unset = await loaded();
  assert.deepEqual(await unset.harness.behavior.callRpc(billingGetMethod, {}), {
    enabled: false,
    project: "",
    location: "global",
  });
  await assert.rejects(
    unset.harness.behavior.callRpc(billingSetMethod, { enabled: true }),
    /Set a Google Cloud project/,
  );

  const { harness } = await loaded({ googleCloudProject: "example-ai" });
  assert.deepEqual(await harness.behavior.callRpc(billingSetMethod, { enabled: true }), {
    enabled: true,
    project: "example-ai",
    location: "global",
  });
  assert.equal(
    ((await harness.behavior.callRpc(billingGetMethod, {})) as { enabled: boolean }).enabled,
    true,
  );
  assert.equal(
    ((await harness.behavior.callRpc(billingSetMethod, { enabled: false })) as { enabled: boolean })
      .enabled,
    false,
  );
});
