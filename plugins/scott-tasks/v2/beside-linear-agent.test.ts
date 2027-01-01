/**
 * Tasks beside the Linear Agent that took its commands over: both plugins whole,
 * on one Linear kept in memory. `bb tasks` keeps working, and each reads what the
 * other wrote.
 */
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { expect, onTestFinished, test } from "vite-plus/test";
import { loadPlugin, realClock } from "../../linear-agent/test/fixtures";
import { installStandIn, standInLinear } from "../../linear-agent/test/stand-in-linear";
import plugin from "../server";
import { appUrl } from "../test/fixtures";

async function setup() {
  const linear = standInLinear();
  const bbSdk = {
    hosts: { list: async () => [{ id: "host", name: "test" }] as never },
    files: { read: async () => ({ content: "report", contentEncoding: "utf8" }) as never },
    threads: {
      get: async ({ threadId }: { threadId: string }) =>
        ({ id: threadId, projectId: "p", status: "idle" }) as never,
      spawn: async () => ({ id: "thr_dispatched" }) as never,
    },
  };
  const agent = await loadPlugin({
    fetch: linear.fetch,
    appUrl,
    clock: realClock,
    settings: { projectMap: "OPS=p", hookdeckApiKey: "" },
    beforeLoad: (bb) => installStandIn(bb),
    sdk: bbSdk,
  });
  const tasks = createFakePluginHost({
    pluginId: "scott-tasks",
    settings: { backend: "linear" },
    appUrl,
    sdk: {
      ...bbSdk,
      plugins: {
        callRpc: async ({ pluginId, method, input, outputSchema }) => {
          if (pluginId !== "linear-agent") throw new Error(`${pluginId} is not running`);
          return outputSchema.parse(
            await agent.harness.behavior.callRpc(method, input, {
              experimental_caller: { kind: "plugin", pluginId: "scott-tasks" },
            }),
          );
        },
      },
    },
  });
  onTestFinished(async () => {
    await tasks.harness.lifecycle.dispose();
    await agent.harness.lifecycle.dispose();
  });
  await plugin(tasks.bb);
  const context = { projectId: "p", threadId: "thr_crew", cwd: "/work" };
  const parsed = ({
    exitCode,
    stdout,
    stderr,
  }: Awaited<ReturnType<typeof tasks.harness.runCli>>) => {
    expect(exitCode, stderr).toBe(0);
    return JSON.parse(stdout);
  };
  return {
    linear,
    async tasks(...argv: string[]) {
      return parsed(await tasks.harness.runCli([...argv, "--json"], context));
    },
    async issue(...argv: string[]) {
      return parsed(await agent.harness.behavior.runCli(["issue", ...argv, "--json"], context));
    },
  };
}

test("each command reads the threads, files and comments the other wrote", async () => {
  const { tasks, issue, linear } = await setup();
  const { task } = await tasks("create", "--title", "Filed by Tasks");
  const { task: other } = await issue("create", "--title", "Filed by Linear Agent");
  await tasks("attach", task.key, "--thread", "thr_tasks");
  await issue("attach", task.key, "--thread", "thr_agent");
  await tasks("attachment", "add", task.key, "--file", "tasks.md");
  await issue("attachment", "add", task.key, "--file", "agent.md");
  await tasks("comment", task.key, "--body", "from tasks");
  await issue("comment", task.key, "--body", "from the agent");

  const seen = await Promise.all(
    [tasks, issue].map(async (run) => ({
      threads: await run("threads", task.key),
      files: await run("attachment", "list", task.key),
      shown: await run("show", task.key),
      other: await run("show", other.key),
      list: await run("list"),
    })),
  );
  expect(seen[0]).toEqual(seen[1]);
  expect(seen[1]).toMatchObject({
    threads: { taskThreads: [{ threadId: "thr_tasks" }, { threadId: "thr_agent" }] },
    files: { attachments: [{ fileName: "tasks.md" }, { fileName: "agent.md" }] },
    shown: { comments: [{ body: "from tasks" }, { body: "from the agent" }] },
    list: { nextCursor: null },
  });

  // A thread both link is one link, and either may remove the other's.
  await issue("attach", task.key, "--thread", "thr_tasks");
  expect(linear.attachments.filter(({ url }) => url.endsWith("/thr_tasks"))).toHaveLength(1);
  await issue("detach", task.key, "--thread", "thr_tasks");
  await tasks("detach", task.key, "--thread", "thr_agent");
  expect(await issue("threads", task.key)).toMatchObject({ taskThreads: [] });
});

test("both commands take the same options and dispatch the same thread", async () => {
  const { tasks, issue } = await setup();
  for (const run of [tasks, issue]) {
    expect(
      await run(
        "update",
        "OPS-1",
        "--status",
        "in_review",
        "--priority",
        "high",
        "--due",
        "2027-01-31",
      ),
    ).toMatchObject({ task: { status: "in_review", priority: "high", dueDate: "2027-01-31" } });
    expect(await run("dispatch", "OPS-2", "--provider", "codex")).toMatchObject({
      threadId: "thr_dispatched",
    });
    expect(await run("list", "--status", "in_review")).toMatchObject({ tasks: [{ key: "OPS-1" }] });
  }
});
