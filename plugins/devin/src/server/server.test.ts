import { afterAll, test } from "vite-plus/test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { PluginAgentConfigurationContext } from "@get-bb/plugin-sdk";
import { fixture } from "../../test/cloud-fixture.ts";
import plugin from "./server.ts";
import { CLOUD_INTENT_TTL_MS } from "./lib/targets.ts";

const hosts: { lifecycle: { dispose(): Promise<void> } }[] = [];
afterAll(async () => {
  for (const harness of hosts.splice(0)) await harness.lifecycle.dispose();
});

const configuration = (
  threadId: string,
  providerId = "devin",
): PluginAgentConfigurationContext => ({
  pluginMetadata: {},
  thread: { id: threadId, title: null, parentThreadId: null, sourceThreadId: null },
  project: {
    id: "proj_1",
    kind: "standard",
    name: "bb-plugins",
    gitRemoteUrl: "https://github.com/smsunarto/bb-plugins",
  },
  environment: {
    id: "env_1",
    name: null,
    path: "/Users/me/git/bb-plugins",
    branchName: "scott/devin-plugin",
    workspaceProvisionType: null,
  },
  host: { id: "host_1", name: "laptop" },
  provider: {
    id: providerId,
    model: "swe-2-high",
    capabilities: { supportsNativeUserQuestion: false },
  },
  origin: { kind: null, pluginId: null },
});

async function loaded() {
  const host = createFakePluginHost({ pluginId: "devin" });
  Object.defineProperty(host.bb.providers, "experimental_supportsExternalSessions", {
    value: false,
  });
  // Disposed after the file's tests; disposing removes the fake host's storage dir.
  hosts.push(host.harness);
  await plugin(host.bb);
  const [provider] = host.harness.inspection.registrations.providerRegistrations;
  assert.ok(provider);
  const derive = (threadId: string) =>
    provider.deriveProviderOptions?.({
      threadId,
      projectId: "proj_1",
      model: "swe-2-high",
      permissionMode: "accept-edits",
      settings: {},
    });
  return { ...host, provider, derive };
}

/** An armed intent reports how long it has left, at most the 10-minute TTL. */
function assertArmed(intent: unknown) {
  const { armed, expiresInMs } = intent as { armed: boolean; expiresInMs: number | null };
  assert.equal(armed, true);
  assert.ok(expiresInMs !== null && expiresInMs > 0 && expiresInMs <= CLOUD_INTENT_TTL_MS);
}

test("the Cloud toggle launches the next thread on Devin Cloud, and only that one", async () => {
  const { harness, derive } = await loaded();
  assertArmed(await harness.callRpc("setCloudIntent", { armed: true }));
  assertArmed(await harness.callRpc("cloudIntent"));

  const cloud = {
    acpLaunchSpec: {
      displayName: "Devin Cloud",
      command: "devin",
      args: ["acp", "--cloud"],
      env: {},
    },
  };
  assert.deepEqual(derive("thr_cloud"), cloud);
  assert.deepEqual(derive("thr_cloud"), cloud);
  assert.deepEqual(await harness.callRpc("cloudIntent"), { armed: false, expiresInMs: null });
  assert.deepEqual(derive("thr_local"), {});
});

test("the Cloud banner shows the session once the bridge reports it", async () => {
  const { harness, derive } = await loaded();
  await harness.callRpc("setCloudIntent", { armed: true });
  derive("thr_cloud");
  derive("thr_local");
  const events: unknown[] = [];
  harness.sdk.stub("threads.get", ({ threadId }: { threadId: string }) => ({
    providerId: threadId === "thr_codex" ? "codex" : "devin",
  }));
  harness.sdk.stub("threads.events.list", () => events);

  // Hidden is final; unclaimed can still become Cloud at the first command.
  assert.deepEqual(await harness.callRpc("cloudSession", { threadId: "thr_local" }), {
    state: "hidden",
  });
  assert.deepEqual(await harness.callRpc("cloudSession", { threadId: "thr_codex" }), {
    state: "hidden",
  });
  assert.deepEqual(await harness.callRpc("cloudSession", { threadId: "thr_new" }), {
    state: "unclaimed",
  });
  assert.deepEqual(await harness.callRpc("cloudSession", { threadId: "thr_cloud" }), {
    state: "starting",
  });
  events.push({
    type: "thread/identity",
    data: { providerThreadId: "devin-118de5960fdb40e0a6f497b55554e7ce" },
  });
  assert.deepEqual(await harness.callRpc("cloudSession", { threadId: "thr_cloud" }), {
    state: "active",
    sessionId: "devin-118de5960fdb40e0a6f497b55554e7ce",
    url: "https://app.devin.ai/sessions/118de5960fdb40e0a6f497b55554e7ce",
    attachCommand: "devin --cloud -r devin-118de5960fdb40e0a6f497b55554e7ce",
  });
});

test("a Cloud thread opens with the project's repository, a local thread with nothing", async () => {
  const { harness, derive } = await loaded();
  const empty = { tools: [], skills: [], instructions: null };
  await harness.callRpc("setCloudIntent", { armed: true });

  // Another provider's thread neither consumes the armed toggle nor gets the note.
  assert.deepEqual(
    await harness.resolveAgentConfiguration(configuration("thr_other", "codex")),
    empty,
  );
  assertArmed(await harness.callRpc("cloudIntent"));

  // Resolving the configuration pins the thread, so the launch that follows agrees with it.
  assert.deepEqual(await harness.resolveAgentConfiguration(configuration("thr_cloud")), {
    ...empty,
    instructions:
      "Repository: https://github.com/smsunarto/bb-plugins. Work there; clone it first if it is not on this machine.",
  });
  assert.deepEqual(derive("thr_cloud")?.acpLaunchSpec, {
    displayName: "Devin Cloud",
    command: "devin",
    args: ["acp", "--cloud"],
    env: {},
  });
  assert.deepEqual(await harness.resolveAgentConfiguration(configuration("thr_local")), empty);
});

test("a native host registers one local provider and a server sibling without ever claiming the global switch", async () => {
  const { bb, harness } = createFakePluginHost({ pluginId: "devin" });
  hosts.push(harness);
  Object.defineProperty(bb.providers, "experimental_supportsExternalSessions", { value: true });
  await plugin(bb);
  const registrations = harness.inspection.registrations.providerRegistrations;
  assert.deepEqual(
    registrations.map((p) => p.id),
    ["devin", "devin-cloud"],
  );
  assert.equal(registrations[1]?.experimental_placement, "server");
  assert.deepEqual(await harness.callRpc("cloudIntent"), {
    armed: false,
    expiresInMs: null,
    native: true,
  });
  await assert.rejects(
    harness.callRpc("setCloudIntent", { armed: true }),
    /individual composer draft/,
  );
  const attach = registrations[1]?.experimental_serverBridge;
  assert.ok(attach);
  const unavailable = async () => {
    for (const [method, input] of [
      ["cloudStatus", null],
      ["refreshCloud", null],
      ["synchronized", { threadId: "thr_test" }],
      ["resolveArchive", { operationId: "pending", action: "undo" }],
      ["acknowledgeDelivery", { threadId: "thr_test" }],
    ] as const) {
      await assert.rejects(harness.callRpc(method, input), /bridge is unavailable/);
    }
  };
  await unavailable();
  const f = await fixture();
  try {
    const { externalSessions, ...noPort } = f.host;
    const missing = attach(noPort);
    await unavailable();
    await missing.dispose?.();
    const ownerHost = {
      ...f.host,
      externalSessions: {
        ...externalSessions,
        assertOwner(id?: string) {
          if (id !== "usr_fake_owner") throw new Error("Not the owner");
        },
      },
    };
    const attached = attach(ownerHost);
    const status = await harness.callRpc("cloudStatus");
    assert.ok(
      typeof status === "object" &&
        status !== null &&
        "online" in status &&
        status.online === false,
    );
    assert.ok(!JSON.stringify(status).includes("cloudToken"));
    assert.equal(await harness.callRpc("synchronized", { threadId: "thr_test" }), null);
    await assert.rejects(
      harness.callRpc(
        "synchronized",
        { threadId: "thr_test" },
        { experimental_user: { id: "other" } },
      ),
      /Not the owner/,
    );
    await attached.dispose?.();
    await unavailable();
  } finally {
    await f.close();
  }
});

test("a legacy BB can read Cloud capability without access to native sessions", async () => {
  const { harness } = await loaded();
  const status = await harness.callRpc("cloudStatus");
  assert.ok(
    typeof status === "object" &&
      status !== null &&
      "supported" in status &&
      status.supported === false,
  );
  await assert.rejects(
    harness.callRpc("synchronized", { threadId: "thr_test" }),
    /bridge is unavailable/,
  );
});
