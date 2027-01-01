/**
 * The task API and `bb linear issue` in the whole plugin, over a Linear kept in
 * memory (stand-in-linear.ts): the real data methods, rate gate and webhooks.
 */
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { selectTasksClient } from "../../captain/src/server/tasks-v2.ts";
import { contract, type Input, type Method } from "../src/server/issues/contract.ts";
import { loadPlugin } from "./fixtures.ts";
import { installStandIn, ORG, standInLinear, TEAM } from "./stand-in-linear.ts";

const APP_URL = "https://bb.example.org";
const scope = { organizationId: ORG, teamId: TEAM };
const args = <M extends Method>(method: M, input: object) =>
  contract[method].input.parse(input) as Input<M>;
type Sdk = NonNullable<Parameters<typeof loadPlugin>[0]["sdk"]>;

async function start(sdk: Sdk = {}) {
  const linear = standInLinear();
  const { harness } = await loadPlugin({
    fetch: linear.fetch,
    appUrl: APP_URL,
    clock: {
      get now() {
        return Date.now();
      },
    },
    settings: { projectMap: "OPS=proj_ops", hookdeckApiKey: "" },
    beforeLoad: (bb) => installStandIn(bb),
    sdk: {
      threads: {
        get: async ({ threadId }: { threadId: string }) =>
          ({ id: threadId, projectId: "proj_ops", status: "idle" }) as never,
        spawn: async () => ({ id: "thr_crew" }) as never,
      },
      hosts: { list: async () => [{ id: "host", name: "Laptop" }] as never },
      files: { read: async () => ({ content: "report", contentEncoding: "utf8" }) as never },
      ...sdk,
    },
  });
  const captain = createFakePluginHost({
    pluginId: "captain",
    sdk: {
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          expect(pluginId).toBe("linear-agent");
          return outputSchema.parse(
            await harness.behavior.callRpc(method, input, {
              experimental_caller: { kind: "plugin", pluginId: "captain" },
            }),
          );
        },
      },
    },
  });
  onTestFinished(async () => {
    await captain.harness.lifecycle.dispose();
    await harness.lifecycle.dispose();
  });
  const run = (...argv: string[]) =>
    harness.behavior.runCli(["issue", ...argv, "--json"], {
      projectId: "proj_ops",
      threadId: "thr_crew",
      cwd: "/work",
    });
  return {
    linear,
    harness,
    client: selectTasksClient(captain.bb as Parameters<typeof selectTasksClient>[0], "v2"),
    run,
    async pass(...argv: string[]) {
      const result = await run(...argv);
      expect(result.exitCode, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    },
  };
}
type Client = Awaited<ReturnType<typeof start>>["client"];

async function stateMap(client: Client) {
  const map = await client.getStateMap(args("getStateMap", { ...scope, consistency: "fresh" }));
  if (!map.ok) throw new Error(map.error.message);
  return map;
}

test("commands and Captain share issues, threads and files", async () => {
  const { client, pass, linear } = await start();
  const { task } = await pass("create", "--title", "From a crew", "--status", "todo");
  const taskId = task.id;
  await pass("comment", task.key, "--body", "Final: done");
  const { attachment } = await pass("attachment", "add", task.key, "--file", "report.md");
  await pass("attach", task.key);
  const fresh = { ...scope, taskId, consistency: "fresh", limit: 50 };
  expect(await client.listComments(args("listComments", fresh))).toMatchObject({
    items: [{ body: "Final: done", actorKind: "bot" }],
  });
  expect(await client.listAttachments(args("listAttachments", fresh))).toMatchObject({
    items: [{ id: attachment.id, fileName: "report.md" }],
  });
  expect(await client.listTaskThreads(args("listTaskThreads", fresh))).toMatchObject({
    items: [{ threadId: "thr_crew", liveStatus: "idle", presetName: null }],
  });
  // What Tasks and older Captains stored for a linked thread, so either plugin reads the other's.
  expect(linear.attachments.find(({ url }) => url.startsWith(APP_URL))).toMatchObject({
    url: `${APP_URL}/projects/proj_ops/threads/thr_crew`,
    title: "bb thread",
    metadata: { bbKind: "thread", bbVersion: 1, bbThreadId: "thr_crew" },
  });
  expect(await pass("list", "--status", "todo")).toMatchObject({
    tasks: expect.arrayContaining([expect.objectContaining({ key: task.key, title: task.title })]),
    nextCursor: null,
  });
});

test("an outage refuses writes as not sent, and the same write works after it", async () => {
  const { client, linear, run, pass } = await start();
  const { mapRevision } = await stateMap(client);
  const row = linear.issues[0]!;
  const update = args("updateTask", {
    ...scope,
    taskId: row.id,
    status: "done",
    expectedStateId: row.state.id,
    mapRevision,
  });
  linear.setOffline(true);
  expect(await client.updateTask(update)).toMatchObject({
    error: { code: "offline", outcome: "no_write" },
  });
  expect(await run("comment", "OPS-1", "--body", "hi")).toMatchObject({
    exitCode: 1,
    stderr: expect.stringContaining("Linear: offline"),
  });
  linear.setOffline(false);
  expect(await client.updateTask(update)).toMatchObject({ ok: true, task: { status: "done" } });
  await pass("comment", "OPS-1", "--body", "hi");
  expect(linear.comments).toHaveLength(1);
});

test("file paths belong to the caller's machine, never the server's", async () => {
  const read = vi.fn<(input: { hostId?: string; path: string }) => Promise<object>>(async () => ({
    content: "bytes",
    contentEncoding: "utf8",
  }));
  const { harness } = await start({
    hosts: {
      list: async () =>
        [
          { id: "host_server", name: "linux-builder" },
          { id: "host_mac", name: "Local Mac" },
        ] as never,
    },
    threads: {
      get: async ({ threadId }: { threadId: string }) =>
        ({
          id: threadId,
          environmentId: threadId === "thr_server" ? "env_server" : null,
        }) as never,
    },
    environments: { get: async () => ({ hostId: "host_server" }) as never },
    files: { read: read as never },
  });
  const add = async (context: { threadId?: string; cwd?: string }, ...argv: string[]) => {
    const command = ["issue", "attachment", "add", "OPS-1", "--json", "--file", ...argv];
    const { stdout } = await harness.behavior.runCli(command, context);
    return JSON.parse(stdout).error;
  };
  const mac = ["--machine", "Local Mac"];
  expect(await add({ cwd: "/Users/me" }, "shot.png")).toEqual({
    code: "machine_required",
    message: "file paths outside a bb thread need --machine <id-or-name>",
    hint: "enrolled machines: linux-builder, Local Mac",
  });
  expect(await add({ threadId: "thr_pending", cwd: "/work" }, "shot.png")).toMatchObject({
    message: "thread thr_pending has no machine; pass --machine <id-or-name>",
  });
  // A thread's relative path means nothing on another machine.
  expect(await add({ threadId: "thr_server", cwd: "/work" }, "shot.png", ...mac)).toMatchObject({
    code: "invalid_path",
    hint: "pass an absolute path",
  });
  expect(read).not.toHaveBeenCalled();
  await add({ cwd: "/Users/me" }, "shot.png", ...mac);
  await add({ threadId: "thr_server", cwd: "/work" }, "notes.md");
  expect(read.mock.calls).toEqual([
    [{ hostId: "host_mac", path: "/Users/me/shot.png" }],
    [{ hostId: "host_server", path: "/work/notes.md" }],
  ]);
});
