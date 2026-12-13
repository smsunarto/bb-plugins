import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, onTestFinished } from "vitest";
import { selectTasksClient } from "../captain/src/server/tasks-v2";
import { contract } from "./shared/v2-contract";
import methods from "./shared/v2-fixtures/methods.json";
import versions from "./shared/v2-fixtures/version.json";
import plugin from "./server";

async function setup() {
  const { bb, harness } = createFakePluginHost({ pluginId: "scott-tasks" });
  onTestFinished(() => harness.lifecycle.dispose());
  await plugin(bb);
  const call = (method: string, input: unknown) =>
    harness.callRpc(method, input, {
      experimental_caller: { kind: "plugin", pluginId: "captain" },
    });
  return { call, harness };
}

test("version is plugin-only and reads the current backend", async () => {
  const { call, harness } = await setup();
  await expect(harness.callRpc("version", {})).rejects.toMatchObject({ code: "forbidden" });
  expect(await call("version", {})).toEqual(versions[0].output);
  await harness.behavior.setSettings({ backend: "linear" });
  expect(await call("version", {})).toMatchObject({
    ok: false,
    error: { code: "unavailable", outcome: "no_write", retryAfterMs: null },
  });
  await harness.behavior.setSettings({ backend: "local" });
  expect(await call("version", {})).toEqual(versions[0].output);
});

test("Captain refuses a v2 write after negotiating with the real major-1 handler", async () => {
  const { call } = await setup();
  const calls: string[] = [];
  const captain = createFakePluginHost({
    pluginId: "captain",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          expect(pluginId).toBe("scott-tasks");
          calls.push(method);
          return outputSchema.parse(await call(method, input));
        },
      },
    },
  });
  onTestFinished(() => captain.harness.lifecycle.dispose());
  // Captain pins an older SDK with different environment APIs. Only plugins.callRpc crosses here.
  const client = selectTasksClient(captain.bb as Parameters<typeof selectTasksClient>[0], "v2");
  const create = contract.createTask.input.parse(
    methods.find((f) => f.method === "createTask")?.input,
  );
  expect(await client.createTask(create)).toMatchObject({
    ok: false,
    error: { code: "incompatible", outcome: "no_write" },
  });
  expect(calls).toEqual(["version"]);
});
