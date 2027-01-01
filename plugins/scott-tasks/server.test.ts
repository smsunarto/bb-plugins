import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { expect, test, onTestFinished, vi } from "vite-plus/test";
import { selectTasksClient } from "../captain/src/server/tasks-v2";
import { contract } from "./shared/v2-contract";
import methods from "./shared/v2-fixtures/methods.json";
import versions from "./shared/v2-fixtures/version.json";
import plugin from "./server";
import { appUrl, fixtures, type Key } from "./test/fixtures";

async function setup() {
  const { bb, harness } = createFakePluginHost({
    pluginId: "scott-tasks",
    agentSkillIds: ["tasks"],
  });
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

test("threads get the tasks skill only on the local backend, which has its commands", async () => {
  const { harness } = await setup();
  const skills = async () =>
    (await harness.resolveAgentConfiguration(makePluginAgentConfigurationContext())).skills;
  expect(await skills()).toEqual(["tasks"]);
  await harness.behavior.setSettings({ backend: "linear" });
  expect(await skills()).toEqual([]);
  await harness.behavior.setSettings({ backend: "local" });
  expect(await skills()).toEqual(["tasks"]);
});

test("Captain refuses a v2 write after negotiating with the real major-1 handler", async () => {
  const { call } = await setup();
  const calls: string[] = [];
  const captain = createFakePluginHost({
    pluginId: "captain",
    sdk: {
      plugins: {
        // Captain's client now asks Linear Agent, so this hands its calls to Tasks.
        callRpc: async ({ method, input, outputSchema }) => {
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

test("linear boot, dispatch and service ticks avoid SQLite, including after a local interval", async () => {
  vi.useFakeTimers();
  const { replies } = fixtures();
  const thread = makeThreadResponse({ id: "thr_a", status: "active" });
  const { bb, harness } = createFakePluginHost({
    pluginId: "scott-tasks",
    settings: { backend: "linear" },
    appUrl,
    sdk: {
      threads: {
        spawn: async () => {
          await harness.emitThreadEvent("thread.created", { thread });
          return { id: thread.id };
        },
        get: async () => thread,
      },
      plugins: {
        callRpc: async ({ method, outputSchema }) => outputSchema.parse(replies[method as Key]),
      },
    },
  });
  onTestFinished(async () => {
    vi.useRealTimers();
    await harness.lifecycle.dispose();
  });
  const open = vi.spyOn(bb.storage, "database").mockImplementation(() => {
    throw Error("SQLite on native boot");
  });
  await plugin(bb);
  const services = ["thread-status-reconcile", "parent-notify-redelivery"].map((name) =>
    harness.runService(name),
  );
  const dispatch = () =>
    harness.runCli(["dispatch", "OPS-1", "--provider", "codex"], { projectId: "p" });
  expect(await dispatch()).toMatchObject({ exitCode: 0 });
  await vi.advanceTimersByTimeAsync(310000);
  expect(open).not.toHaveBeenCalled();
  open.mockRestore();
  await harness.behavior.setSettings({ backend: "local" });
  expect((await harness.runCli(["list", "--json"])).exitCode).toBe(0);
  const sql = vi.spyOn(bb.storage.database(), "prepare");
  await harness.emitThreadEvent("thread.active", { thread });
  expect(sql).toHaveBeenCalled();
  await harness.behavior.setSettings({ backend: "linear" });
  sql.mockClear().mockImplementation(() => {
    throw Error("SQLite after switch");
  });
  for (const event of [
    "thread.active",
    "thread.idle",
    "thread.archived",
    "thread.unarchived",
    "thread.deleted",
  ] as const)
    await harness.emitThreadEvent(event, { thread });
  await harness.emitThreadEvent("thread.failed", { thread, error: "failure" });
  expect(await dispatch()).toMatchObject({ exitCode: 0 });
  await vi.advanceTimersByTimeAsync(310000);
  expect(sql).not.toHaveBeenCalled();
  sql.mockRestore();
  const resumed = vi.spyOn(bb.storage.database(), "prepare");
  await harness.behavior.setSettings({ backend: "local" });
  await vi.advanceTimersByTimeAsync(5);
  const queries = resumed.mock.calls.flat().join(" ");
  expect(queries).toContain("task_threads");
  expect(queries).toContain("parent_notif");
  expect(queries).toContain("attachments");
  for (const service of services) service.controller.abort();
  await Promise.all(services.map((s) => s.done));
});
