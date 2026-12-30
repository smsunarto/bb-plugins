import { readdir } from "node:fs/promises";
import { expect, onTestFinished, test } from "bun:test";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { AntigravityAutoSwitch } from "./antigravity-auto-switch.ts";
import {
  antigravityThreads,
  connectAntigravityThreads,
  primaryHost,
} from "./antigravity-threads.ts";

const HERE = "host_server";
/** A made-up account. */
const address = (name: string) => [name, "example.invalid"].join("@");
const NOTICE = "⚠ Individual quota reached. Resets in 5m0s.";

type Sdk = NonNullable<NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"]>;

/** A bb with this plugin's thread half connected to a stand-in for the switch itself. */
function connect(threads: Record<string, unknown> = {}) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "kitchen-sink",
    sdk: { system: { config: async () => ({ primaryHostId: HERE }) }, threads } as unknown as Sdk,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  const seen: unknown[] = [];
  let account: string | null = address("first");
  const auto = {
    requested: (id: string, group: unknown) => void seen.push(["asks", id, group]),
    accountFor: async (id: string) => (seen.push(["starts", id]), account),
    started: async (id: string) => void seen.push(["started", id]),
    ended: async (id: string, ending: { text: unknown }) =>
      void seen.push(["ended", id, { ...ending, text: await ending.text }]),
    gone: (id: string) => void seen.push(["gone", id]),
  } as unknown as AntigravityAutoSwitch;
  connectAntigravityThreads(bb, auto, primaryHost(bb));
  const env = harness.registrations.providerEnvResolvers.get("acp-antigravity")!;
  return {
    harness,
    seen,
    switchTo: (next: string | null) => {
      account = next;
    },
    env: (threadId: string | null, hostId = HERE) => env({ threadId, hostId, projectId: "proj_1" }),
  };
}
const agy = (fields = {}) =>
  makeThreadResponse({ id: "t1", providerId: "acp-antigravity", ...fields });

test("a session's value changes only with the account, and never names it", async () => {
  const bb = connect();
  const [first] = await bb.env("t1");
  expect(await bb.env("t1")).toEqual([first!]);
  bb.switchTo(address("second"));
  const [second] = await bb.env("t1");
  expect(second!.name).toBe(first!.name);
  expect(second!.value).not.toBe(first!.value);
  expect(JSON.stringify([first, second])).not.toMatch(/example|@|first/);
  bb.switchTo(null);
  expect(await bb.env("t1")).toEqual([]);
});

test("other machines and sessions without a thread are left alone", async () => {
  const bb = connect({ get: async () => ({ ...agy(), host: { id: "host_other" } }) });
  expect(await bb.env(null)).toEqual([]);
  expect(await bb.env("t1", "host_other")).toEqual([]);
  await bb.harness.emitThreadEvent("thread.active", { thread: agy() });
  await bb.harness.emitThreadEvent("thread.idle", { thread: agy(), lastAssistantText: NOTICE });
  expect(bb.seen).toEqual([
    ["gone", "t1"],
    ["ended", "t1", { text: null, failed: false, resume: true }],
  ]);
});

test("turns are followed from start to end, with who may resume them", async () => {
  const bb = connect({
    events: {
      list: async () => [
        {
          type: "provider/error",
          data: { message: "Provider error", detail: "RESOURCE_EXHAUSTED" },
        },
      ],
    },
  });
  await bb.env("t1");
  await bb.harness.emitThreadEvent("thread.active", { thread: agy() });
  await bb.harness.emitThreadEvent("thread.idle", { thread: agy(), lastAssistantText: NOTICE });
  for (const originPluginId of ["captain", "scott-advisor"]) {
    const thread = agy({ originPluginId });
    await bb.harness.emitThreadEvent("thread.idle", { thread, lastAssistantText: NOTICE });
  }
  await bb.harness.emitThreadEvent("thread.failed", { thread: agy(), error: "Provider error" });
  await bb.harness.emitThreadEvent("thread.idle", {
    thread: agy({ id: "claude", providerId: "claude-code" }),
    lastAssistantText: NOTICE,
  });
  await bb.harness.emitThreadEvent("thread.archived", { thread: agy() });
  expect(bb.seen).toEqual([
    ["starts", "t1"],
    ["started", "t1"],
    ["ended", "t1", { text: NOTICE, failed: false, resume: true }],
    ["ended", "t1", { text: NOTICE, failed: false, resume: false }],
    ["ended", "t1", { text: NOTICE, failed: false, resume: false }],
    ["ended", "t1", { text: "Provider error\nRESOURCE_EXHAUSTED", failed: true, resume: true }],
    ["gone", "t1"],
  ]);
});

test("a turn's model is known before its account is chosen, and every skill stays", async () => {
  const bb = connect();
  const configure = bb.harness.registrations.agentConfigurationProvider!;
  const select = (id: string, model: string) =>
    configure({ provider: { id, model }, thread: { id: "t1" } } as Parameters<typeof configure>[0]);
  const selected = select("acp-antigravity", "claude-opus-5-5");
  select("acp-antigravity", "unheard-of");
  expect(select("codex", "gpt-6")).toEqual(selected);
  expect(bb.seen).toEqual([
    ["asks", "t1", "claude-gpt"],
    ["asks", "t1", null],
  ]);
  const skills = await readdir(new URL("../../../skills/", import.meta.url));
  expect(selected).toEqual({ tools: [], skills: skills.sort() });
});

/** The thread calls automatic switching makes, on a bb whose threads answer as given. */
function calls(thread: Record<string, unknown> = {}) {
  const sent: unknown[] = [];
  const get = async ({ threadId }: { threadId: string }) => {
    if (threadId.startsWith("deleted")) throw new Error("not found");
    return {
      ...agy({ id: threadId }),
      providerId: threadId.startsWith("agy") ? "acp-antigravity" : "codex",
      ...thread,
    };
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "kitchen-sink",
    sdk: {
      system: { config: async () => ({ primaryHostId: HERE }) },
      threads: {
        get,
        listRunning: async () => [
          { id: "agy-1", hostId: HERE },
          { id: "codex-1", hostId: HERE },
          { id: "deleted-1", hostId: HERE },
          { id: "agy-far", hostId: "host_other" },
        ],
        events: {
          list: async () => [
            { data: { requestId: "creq_1", execution: { model: "claude-opus-5-5" } } },
          ],
        },
        send: async (input: unknown) => void sent.push(["send", input]),
        retry: async (input: unknown) => void sent.push(["retry", input]),
      },
    } as unknown as Sdk,
  });
  onTestFinished(() => harness.lifecycle.dispose());
  return { threads: antigravityThreads(bb, primaryHost(bb)), sent };
}

test("running turns are this machine's Antigravity threads, with their latest model's group", async () => {
  const { threads } = calls();
  expect(await threads.running()).toEqual(["agy-1"]);
  expect(await threads.latest("agy-1")).toEqual({ group: "claude-gpt", requestId: "creq_1" });
});

test("a stopped thread gets one hidden message, a failed one bb's retry, a busy one nothing", async () => {
  const idle = calls({ status: "idle" });
  await idle.threads.resume("agy-1", { failed: false, requestId: "creq_1" });
  expect(idle.sent).toEqual([
    [
      "send",
      {
        threadId: "agy-1",
        mode: "start",
        input: [
          {
            type: "text",
            text: expect.stringContaining("Continue the task"),
            mentions: [],
            visibility: "agent-only",
          },
        ],
      },
    ],
  ]);
  const failed = calls({ status: "error", failedTurn: { turnRequestId: "creq_1" } });
  await failed.threads.resume("agy-1", { failed: true, requestId: "creq_1" });
  // Something was sent since, and that failed too: not this notice's to retry.
  await failed.threads.resume("agy-1", { failed: true, requestId: "creq_0" });
  expect(failed.sent).toEqual([
    [
      "retry",
      { threadId: "agy-1", turnRequestId: "creq_1", reason: "Antigravity switched accounts" },
    ],
  ]);
  for (const thread of [
    { status: "active" },
    { status: "idle", queuedMessageCount: 1 },
    { status: "idle", archivedAt: 1 },
  ]) {
    const { threads, sent } = calls(thread);
    await threads.resume("agy-1", { failed: false, requestId: "creq_1" });
    expect(sent).toEqual([]);
  }
});

test("bb is asked once which machine this is, and again after a failure", async () => {
  let asked = 0;
  const config = async () => {
    if (++asked === 1) throw new Error("starting");
    return { primaryHostId: HERE };
  };
  const thisHost = primaryHost({ sdk: { system: { config } } } as never);
  await expect(thisHost()).rejects.toThrow("starting");
  expect([await thisHost(), await thisHost(), asked]).toEqual([HERE, HERE, 2]);
});
