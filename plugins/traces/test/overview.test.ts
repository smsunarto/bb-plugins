import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "../src/server/server.ts";

function host(id: string, phase: string) {
  return { id, name: id, status: "connected", lifecycle: { phase } };
}

async function overviewFor(environmentHostId: string) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "traces",
    sdk: {
      hosts: {
        list: async () => [
          host("host_live", "active"),
          host("host_removing", "removing"),
          host("host_gone", "destroyed"),
        ],
      },
      threads: {
        get: async () =>
          makeThreadResponse({ id: "thr_1", environmentId: "env_1", providerId: "claude" }),
        events: { list: async () => [] },
      },
      environments: { get: async () => ({ hostId: environmentHostId }) },
    },
  });
  await plugin(bb);
  const result = await harness.callRpc("overview", { threadId: "thr_1" });
  await harness.lifecycle.dispose();
  return result;
}

test("a thread on a removed machine falls back to the listed machines", async () => {
  for (const hostId of ["host_removing", "host_gone", "host_unlisted"]) {
    assert.deepEqual(await overviewFor(hostId), {
      hosts: [{ id: "host_live", name: "host_live", online: true }],
      context: null,
    });
  }
});

test("a thread on a live machine keeps its trace context", async () => {
  assert.deepEqual(await overviewFor("host_live"), {
    hosts: [{ id: "host_live", name: "host_live", online: true }],
    context: {
      hostId: "host_live",
      provider: "claude-code",
      nativeId: null,
      title: "Untitled thread",
    },
  });
});

test("host RPC methods forward payloads to the targeted host without hostId", async () => {
  const statusResponse = {
    schemaVersion: 1 as const,
    providers: [],
    roots: [],
    sessions: 0,
    events: 0,
    scanning: false,
    lastScanAt: null,
    lastError: null,
    revision: 0,
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "traces",
    experimental_callHostRpc: ({ method }) => {
      if (method === "sessions") {
        return { schemaVersion: 1, items: [], nextCursor: null, revision: 0 };
      }
      return statusResponse;
    },
  });
  await plugin(bb);
  try {
    assert.deepEqual(await harness.callRpc("status", { hostId: "host_a" }), statusResponse);
    assert.deepEqual(
      await harness.callRpc("scan", { hostId: "host_b", verify: true }),
      statusResponse,
    );
    assert.deepEqual(await harness.callRpc("sessions", { hostId: "host_c", limit: 10 }), {
      schemaVersion: 1,
      items: [],
      nextCursor: null,
      revision: 0,
    });
    assert.deepEqual(
      harness.experimental_hostRpcCalls.map(({ method, input, hostId }) => ({
        method,
        input,
        hostId,
      })),
      [
        { method: "status", input: {}, hostId: "host_a" },
        { method: "scan", input: { verify: true }, hostId: "host_b" },
        { method: "sessions", input: { limit: 10 }, hostId: "host_c" },
      ],
    );
  } finally {
    await harness.lifecycle.dispose();
  }
});
