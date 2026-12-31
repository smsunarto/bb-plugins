/**
 * The task API and `bb linear issue` in the whole plugin, over a Linear kept in
 * memory (stand-in-linear.ts): the real data methods, rate gate and webhooks.
 */
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test, vi } from "vite-plus/test";
import { selectTasksClient } from "../../captain/src/server/tasks-v2.ts";
import { contract, type Input, type Method } from "../src/server/issues/contract.ts";
import { loadPlugin, readStatusJson, sign, waitFor } from "./fixtures.ts";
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

test("Captain's client finds the team, creates and delegates a task, and moves it", async () => {
  const { client, linear } = await start();
  expect(
    await client.listTeams(args("listTeams", { bbProjectId: "proj_ops", limit: 10 })),
  ).toMatchObject({
    items: [{ ...scope, key: "OPS" }],
    projectMap: { kind: "mapped", teamId: TEAM },
  });
  expect(await client.supports("delegate-app")).toBe(true);
  const { mapRevision } = await stateMap(client);
  const created = await client.createTask(
    args("createTask", {
      ...scope,
      id: crypto.randomUUID(),
      title: "Write the report",
      description: "",
      status: "todo",
      priority: "high",
      delegate: "app",
      mapRevision,
    }),
  );
  if (!created.ok) throw new Error(created.error.message);
  const { id: taskId, stateId: expectedStateId, key } = created.task;
  expect(created.task).toMatchObject({ key: "OPS-4", status: "todo", priority: "high" });
  expect(
    await client.updateTask(
      args("updateTask", { ...scope, taskId, status: "in_review", expectedStateId, mapRevision }),
    ),
  ).toMatchObject({ ok: true, task: { status: "in_review" } });
  const row = linear.issues.find(({ identifier }) => identifier === key);
  expect(row).toMatchObject({ delegate: { id: expect.any(String) }, state: { name: "In Review" } });
});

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

test("dispatch spawns an ordinary thread, not a Linear agent session", async () => {
  const { harness, pass } = await start();
  expect(await pass("dispatch", "OPS-1", "--provider", "codex")).toMatchObject({
    threadId: "thr_crew",
  });
  const [[spawned]] = harness.sdk.callsTo("threads.spawn") as [[Record<string, unknown>]];
  expect(spawned).toMatchObject({ projectId: "proj_ops", title: "OPS-1 Check logs" });
  // sessions.ts finds the threads it owns by this metadata, and the card by a session's record.
  expect(spawned).not.toHaveProperty("pluginMetadata");
  expect(await harness.behavior.callRpc("linkedIssue", { threadId: "thr_crew" })).toBeNull();
  expect((await readStatusJson(harness)).sessions.list).toEqual([]);
});

test("a webhook reaches the cache in process, and wakes who waits for a change", async () => {
  const { client, harness, linear } = await start();
  const service = harness.behavior.runService("webhook-listener");
  onTestFinished(async () => {
    service.controller.abort();
    await service.done;
  });
  const { listener } = await waitFor(
    () => readStatusJson(harness),
    (status) => status.listener.state === "listening",
  );
  const watch = (since: string | null, waitMs = 0) =>
    client.watchChanges(args("watchChanges", { ...scope, since, waitMs }));
  const first = await watch(null);
  if (!first.ok) throw new Error(first.error.message);
  // The first fill subscribes to the feed; its own change of revision is not the webhook's.
  await waitFor(
    () => client.listTasks(args("listTasks", { ...scope, limit: 10, filter: team })),
    (page) => page.ok,
  );
  const filled = await watch(null);
  if (!filled.ok) throw new Error(filled.error.message);
  const pending = watch(filled.snapshot.revision, 7000);
  const row = linear.edit("OPS-2", { title: "Rotate all keys" });
  const body = JSON.stringify({
    type: "Issue",
    action: "update",
    organizationId: ORG,
    webhookTimestamp: Date.now(),
    data: { id: row.id, teamId: TEAM },
  });
  await fetch(
    `http://127.0.0.1:${listener.state === "listening" && listener.port}/linear/webhook`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-signature": sign(body),
        "linear-delivery": crypto.randomUUID(),
      },
      body,
    },
  );
  expect(await pending).toMatchObject({ kind: "changed", issueIds: [row.id] });
  expect(
    await client.getTask(args("getTask", { ...scope, taskId: row.id, consistency: "snapshot" })),
  ).toMatchObject({ task: { title: "Rotate all keys" } });
});
const team = { kind: "team", statuses: ["todo"] };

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

test("a write cut off on its way is unknown, and is not sent again", async () => {
  const { client, linear } = await start();
  const row = linear.issues[0]!;
  const { mapRevision } = await stateMap(client);
  const send = vi.spyOn(linear, "graphqlAnswered");
  send.mockImplementation((operation) => {
    if (operation === "issueUpdate") throw new TypeError("socket hang up");
  });
  expect(
    await client.updateTask(
      args("updateTask", {
        ...scope,
        taskId: row.id,
        status: "done",
        expectedStateId: row.state.id,
        mapRevision,
      }),
    ),
  ).toMatchObject({ error: { code: "unknown_outcome", outcome: "unknown" } });
  expect(linear.calls.filter(({ operation }) => operation === "issueUpdate")).toHaveLength(1);
  expect(row.state.name).toBe("Done");
});

test("only plugins may use the task API, and invalid input is refused before Linear", async () => {
  const { harness, linear, run } = await start();
  await expect(harness.behavior.callRpc("version", {})).rejects.toThrow("plugin_caller_required");
  const before = linear.calls.length;
  expect(await run("create", "--title", " ")).toMatchObject({ exitCode: 1 });
  expect(await run("update", "OPS-1", "--due", "tomorrow")).toMatchObject({
    stderr: expect.stringContaining("Invalid ISO date"),
  });
  expect(await run("list", "--add-label", "x")).toMatchObject({
    stderr: expect.stringContaining("unknown option"),
  });
  expect(linear.calls.slice(before).every(({ operation }) => operation === "read")).toBe(true);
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
