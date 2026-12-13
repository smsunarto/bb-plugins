import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, test, onTestFinished } from "vitest";
import { selectTasksClient } from "../captain/src/server/tasks-v2";
import { V2Fake } from "../captain/test/tasks-v2-fake";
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
  const transport = new V2Fake();
  transport.overrides.set("version", () => call("version", {}));
  const captain = transport.host();
  onTestFinished(() => captain.harness.lifecycle.dispose());
  const client = selectTasksClient(captain.bb, "v2");
  const create = contract.createTask.input.parse(
    methods.find((f) => f.method === "createTask")?.input,
  );
  expect(await client.createTask(create)).toMatchObject({
    ok: false,
    error: { code: "incompatible", outcome: "no_write" },
  });
  expect(transport.calls).toEqual(["version"]);
});
