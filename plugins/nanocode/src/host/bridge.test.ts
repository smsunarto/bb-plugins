import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  experimental_assembleCapturedThreadEvents as assemble,
  experimental_formatConformanceReport as format,
  experimental_runBridgeConformance as conformance,
  type BridgeJsonRpcOutputMessage,
} from "@get-bb/plugin-sdk/provider-bridge/testing";
import {
  BRIDGE_JSON_RPC_ERRORS as errors,
  providerInstallationStatusSchema,
  providerHealthResultSchema,
  threadDeltaNotificationParamsSchema,
  type BridgeExecutionOptions,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import { createBridge } from "./host.ts";
import { poolPath, poolTicketEnv, poolUrlEnv } from "../shared/pool.ts";

const executable = join(import.meta.dirname, "../../test/nanocode.mjs");
const text = (value: string) => [{ type: "text" as const, text: value, mentions: [] }];
const first = "creq_2222222223";
const next = "creq_2222222224";

async function until<T>(read: () => T | undefined) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    await wait(10);
  }
  throw new Error("Timed out waiting for bridge output");
}

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "nanocode-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const envVars = {
    HOME: cwd,
    NANOCODE_HOME: join(cwd, ".nanocode"),
    BB_NANOCODE_EXECUTABLE: executable,
  };
  const options: BridgeExecutionOptions = {
    model: "gpt-6-luna",
    permissionMode: "full",
    permissionScope: "full",
    approvalReviewer: null,
    permissionEscalation: null,
    envVars,
    instructions: "BB instructions",
    reasoningLevel: "high",
    serviceTier: "fast",
    sessionOptions: { orchestration: "direct", delegation: "solo" },
  };
  const start = { threadId: "thr_one", cwd, instructionMode: "append", options };
  const messages: BridgeJsonRpcOutputMessage[] = [];
  const boot = () => {
    const bridge = createBridge((line) => messages.push(JSON.parse(line)));
    bridge.start?.({ pluginId: "nanocode", tempDir: cwd, dataDir: cwd });
    return bridge;
  };
  let bridge = boot();
  let id = 0;
  t.after(() => bridge.onClose?.());
  async function send(method: string, params: unknown) {
    const num = ++id;
    bridge.handleLine(JSON.stringify({ jsonrpc: "2.0", id: num, method, params }));
    return until(() => messages.find((m) => m.id === num && m.method === undefined));
  }
  async function call(method: string, params: unknown) {
    const response = await send(method, params);
    assert.equal(response.error, undefined);
    return response.result;
  }
  function events() {
    return assemble(messages, "nanocode");
  }
  async function open(extra: object = {}) {
    const result = await call("thread/start", { ...start, ...extra });
    const { providerThreadId } = z.object({ providerThreadId: z.uuid() }).parse(result);
    return { threadId: start.threadId, providerThreadId };
  }
  return {
    cwd,
    envVars,
    options,
    start,
    messages,
    events,
    send,
    call,
    open,
    bridge,
    reboot() {
      bridge.onClose?.();
      bridge = boot();
    },
    async completed(n = 1) {
      return until(() => events().filter((e) => e.type === "turn/completed")[n - 1]);
    },
  };
}

for (const [model, ending] of [
  ["gpt-6-luna", "ok"],
  ["claude-sonnet-5-5", "auth"],
  ["gpt-6-luna", "hold"],
] as const) {
  test(`pooled ${model} isolates endpoints and removes CLI defaults after ${ending}`, async (t) => {
    const f = fixture(t);
    const standalone = f.envVars.NANOCODE_HOME;
    mkdirSync(standalone);
    const previous = join(standalone, "openai-api-key");
    writeFileSync(previous, "existing");
    const options = {
      ...f.options,
      model,
      providerOptions: { accountPool: true },
      envVars: {
        ...f.envVars,
        CLAUDE_CODE_USE_VERTEX: "1",
        [poolUrlEnv]: "http://127.0.0.1:1" + poolPath,
        [poolTicketEnv]: "test-grant",
      },
    };
    const ref = await f.open({ options });
    await f.call("turn/start", {
      ...ref,
      options,
      input: text("probe endpoints " + ending),
      clientRequestId: first,
    });
    const file = join(f.cwd, ref.providerThreadId, "probe.json");
    if (ending === "hold") {
      await until(() => (existsSync(file) ? true : undefined));
      await f.call("thread/stop", { ...ref, intent: "interrupt", activeTurnId: first });
    }
    const done = await f.completed();
    assert.equal(
      done.status,
      ending === "auth" ? "failed" : ending === "hold" ? "interrupted" : "completed",
    );
    const probe = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(probe.pooled, true);
    assert.equal(probe.vertex, undefined);
    assert.equal(existsSync(probe.directory), false);
    assert.equal(readFileSync(previous, "utf8"), "existing");
    assert.doesNotMatch(JSON.stringify(f.messages), /test-grant|login codex|login claude/);
    if (ending === "auth") assert.match(JSON.stringify(f.messages), /bb pool status/);
  });
}

test("a missing pool route fails before launching the CLI instead of using local credentials", async (t) => {
  const f = fixture(t);
  const options = { ...f.options, providerOptions: { accountPool: true } };
  const ref = await f.open({ options });
  await f.call("turn/start", { ...ref, options, input: text("hello"), clientRequestId: first });
  assert.equal((await f.completed()).status, "failed");
  assert.equal(existsSync(join(f.cwd, ref.providerThreadId, "requests.jsonl")), false);
  assert.match(JSON.stringify(f.messages), /Missing the BB Account Pooler route/);
});

test("the bridge passes the SDK protocol suite, including concurrent threads and interrupts", async (t) => {
  const f = fixture(t);
  const result = await conformance({
    transport: { send: f.bridge.handleLine, takeMessages: () => f.messages.splice(0) },
    providerId: "nanocode",
    timeoutMs: 5000,
    session: {
      cwd: f.cwd,
      promptInput: text("hello"),
      zeroWorkPromptInput: text("silence"),
      interruptiblePromptInput: text("hold"),
      options: { ...f.options },
    },
  });
  assert.equal(result.passed, true, format(result));
  assert.ok(
    result.results.every((r) => r.status === "pass"),
    format(result),
  );
});

test("a real subprocess produces a stored command, one streamed answer and token usage in order", async (t) => {
  const f = fixture(t);
  const ref = await f.open();
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: f.options,
    input: text("-r should be a prompt"),
  });
  await f.completed();
  for (const msg of f.messages)
    if (msg.method === "thread/delta") threadDeltaNotificationParamsSchema.parse(msg.params);
  const events = f.events();
  assert.deepEqual(
    events.slice(0, 2).map((e) => e.type),
    ["turn/started", "turn/input/accepted"],
  );
  const items = events.flatMap((e) => (e.type === "item/completed" ? [e.item] : []));
  assert.deepEqual(
    items.map((i) => i.type),
    ["reasoning", "commandExecution", "agentMessage"],
  );
  assert.ok(
    items.some(
      (i) => i.type === "commandExecution" && i.aggregatedOutput === "done" && i.exitCode === 0,
    ),
  );
  assert.deepEqual(
    items.flatMap((i) => (i.type === "agentMessage" ? [i.text] : [])),
    ["Welcome"],
  );
  assert.ok(events.some((e) => e.type === "item/agentMessage/delta"));
  assert.ok(
    events.some(
      (e) => e.type === "thread/tokenUsage/updated" && e.tokenUsage.last.totalTokens === 24,
    ),
  );
  assert.ok(
    events.some(
      (e) =>
        e.type === "thread/contextWindowUsage/updated" && e.contextWindowUsage.usedTokens === 20,
    ),
  );
  const requests = JSON.parse(
    readFileSync(join(f.cwd, ref.providerThreadId, "requests.jsonl"), "utf8"),
  );
  assert.equal(requests.cwd, f.cwd);
  assert.equal(requests.input, "BB instructions\n\n-r should be a prompt");
  assert.deepEqual(requests.args.slice(-9), [
    "--model",
    "gpt-6-luna",
    "--thinking",
    "high",
    "--tier",
    "fast",
    "--no-subagents",
    "--codex-orchestration",
    "direct",
  ]);
});

test("a fresh process restores just the matching native session and does not resend instructions", async (t) => {
  const f = fixture(t);
  const ref = await f.open();
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: f.options,
    input: text("first"),
  });
  await f.completed();
  await f.call("thread/stop", { ...ref, intent: "release", activeTurnId: null });
  f.reboot();
  const other = await f.send("thread/resume", { ...f.start, ...ref, threadId: "thr_other" });
  assert.equal(other.error?.code, errors.SESSION_NOT_RESTORABLE);
  await f.call("thread/resume", { ...f.start, ...ref });
  const rejected = await f.send("turn/start", {
    ...ref,
    clientRequestId: next,
    options: { ...f.options, model: "claude-haiku-5-5" },
    input: text("different model"),
  });
  assert.match(rejected.error?.message ?? "", /gpt-6-luna/);
  await f.call("turn/start", {
    ...ref,
    clientRequestId: next,
    options: f.options,
    input: text("second"),
  });
  await f.completed(2);
  const lines = readFileSync(join(f.cwd, ref.providerThreadId, "requests.jsonl"), "utf8")
    .trim()
    .split("\n");
  const [a, b] = lines.map((l) => JSON.parse(l));
  assert.equal(a.session, b.session);
  assert.equal(b.input, "second");
  assert.ok(b.args.includes(a.session));
  assert.equal(existsSync(join(f.cwd, ref.providerThreadId, "mcp.json")), false);
});

test("steered input queues behind its run and a late steer cannot start new work", async (t) => {
  const f = fixture(t);
  const ref = await f.open();
  const request = {
    ...ref,
    clientRequestId: next,
    expectedTurnId: first,
    options: f.options,
    input: text("steered"),
  };
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: f.options,
    input: text("slow"),
  });
  await f.call("turn/steer", request);
  await f.completed();
  const events = f.events();
  assert.equal(events.filter((e) => e.type === "turn/started").length, 1);
  assert.equal(events.filter((e) => e.type === "turn/input/accepted").length, 2);
  assert.deepEqual(
    events.flatMap((e) =>
      e.type === "item/completed" && e.item.type === "agentMessage" ? [e.item.text] : [],
    ),
    ["Welcome", "Welcome back"],
  );
  const late = await f.send("turn/steer", request);
  assert.equal(late.error?.code, errors.NO_ACTIVE_TURN);
  assert.deepEqual(
    z.object({ recovery: z.object({ kind: z.string() }) }).parse(late.error?.data).recovery.kind,
    "staleTurn",
  );
});

test("missing, old, and present executables have distinct status and health", async (t) => {
  const f = fixture(t);
  const params = { providerId: "nanocode", envVars: f.envVars };
  const status = providerInstallationStatusSchema.parse(
    await f.call("provider/installation/status", { ...params, checkUpdates: false }),
  );
  assert.equal(status.currentVersion, "1.0.0");
  assert.equal(status.executablePath, executable);
  for (const [vars, want] of [
    [{}, "ready"],
    [{ VERSION: "0.7.0" }, "unsupported_version"],
    [{ BB_NANOCODE_EXECUTABLE: join(f.cwd, "missing") }, "not_installed"],
  ] as const) {
    const result = providerHealthResultSchema.parse(
      await f.call("provider/health", { ...params, envVars: { ...f.envVars, ...vars } }),
    );
    assert.ok(result.supported);
    assert.equal(result.health.status, want);
  }
  const missing = await f.send("model/list", {
    envVars: { ...f.envVars, BB_NANOCODE_EXECUTABLE: join(f.cwd, "absent") },
  });
  assert.equal(missing.error?.code, errors.MISSING_EXECUTABLE);
  const models = await f.call("model/list", params);
  assert.deepEqual(
    z.object({ models: z.array(z.object({ defaultReasoningEffort: z.string() })) }).parse(models)
      .models,
    [{ defaultReasoningEffort: "high" }],
  );
});

for (const [input, kind] of [
  ["auth", "authRequired"],
  ["limit", "rateLimited"],
  ["eof", null],
] as const) {
  test(`${input} failure settles exactly once without echoing secrets`, async (t) => {
    const f = fixture(t);
    const ref = await f.open();
    await f.call("turn/start", {
      ...ref,
      clientRequestId: first,
      options: f.options,
      input: text(input),
    });
    await f.completed();
    const failed = f.events().filter((e) => e.type === "turn/completed");
    assert.deepEqual(
      failed.map((e) => e.status),
      ["failed"],
    );
    const recovery = f.messages.filter((m) => m.method === "provider/recovery");
    assert.equal(recovery.length, kind ? 1 : 0);
    if (kind)
      assert.equal(
        z.object({ kind: z.string(), retryable: z.literal(false) }).parse(recovery[0]?.params).kind,
        kind,
      );
    assert.doesNotMatch(JSON.stringify(f.messages), /Bearer secret/);
  });
}

test("preflight refuses an old CLI or unenforceable settings before announcing a session", async (t) => {
  const f = fixture(t);
  for (const [change, pattern] of [
    [{ envVars: { ...f.envVars, VERSION: "0.7.0" } }, /Install 1.0/],
    [{ promptMode: "plan" }, /plan mode/],
    [{ model: "tempo/other" }, /Tempo/],
  ] as const) {
    const response = await f.send("thread/start", {
      ...f.start,
      options: { ...f.options, ...change },
    });
    assert.match(response.error?.message ?? "", pattern);
  }
  assert.ok(!f.messages.some((m) => m.method === "thread/identity"));
  await f.open();
});

test("reconfigured skills and instructions reach the open session and inline images are temporary", async (t) => {
  const f = fixture(t);
  const ref = await f.open();
  const configure = (description: string) =>
    f.call("skills/configure", {
      roots: [{ id: "root", path: join(f.cwd, "skills"), skills: [{ name: "demo", description }] }],
    });
  await configure("first description");
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: f.options,
    input: [
      {
        type: "text",
        text: "/demo here",
        mentions: [
          {
            start: 0,
            end: 5,
            resource: {
              kind: "command",
              trigger: "/",
              name: "demo",
              label: "demo",
              source: "skill",
              origin: "project",
              argumentHint: null,
            },
          },
        ],
      },
      { type: "localFile", path: join(f.cwd, "a b.txt") },
      { type: "image", url: "data:image/png;base64,iVBORw0KGgo=" },
    ],
  });
  await f.completed();
  await configure("second description");
  await f.call("turn/start", {
    ...ref,
    clientRequestId: next,
    options: { ...f.options, instructions: "New instructions" },
    input: text("again"),
  });
  await f.completed(2);
  const [a, b] = readFileSync(join(f.cwd, ref.providerThreadId, "requests.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l).input);
  assert.match(a, /first description/);
  assert.match(a, /<selected_skill>.*demo\/SKILL.md/);
  assert.match(a, /a b.txt/);
  const image = JSON.parse(a.split("\n").at(-1));
  assert.equal(image.attachment, "image");
  assert.match(image.path, /\.png$/);
  assert.equal(existsSync(image.path), false);
  assert.match(b, /New instructions/);
  assert.match(b, /second description/);
  assert.doesNotMatch(b, /first description|BB instructions/);
});

test("BB tools are scoped to the bound thread and pending calls close on interruption", async (t) => {
  const f = fixture(t);
  const tool = {
    name: "lookup_paint",
    description: "Look up paint",
    inputSchema: { type: "object" },
  };
  const remote = {
    type: "http",
    name: "external",
    url: "https://example.com/mcp",
    headers: { "X-Scope": "test" },
  };
  const ref = await f.open({
    dynamicTools: [tool, { ...tool, name: "hidden" }],
    disallowedTools: ["hidden"],
    mcpServers: [remote],
  });
  const home = join(f.cwd, ref.providerThreadId);
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: f.options,
    input: text("hold"),
  });
  const path = join(home, "mcp.json");
  await until(() => (existsSync(path) ? true : undefined));
  const { bb, external } = JSON.parse(readFileSync(path, "utf8")).mcpServers;
  assert.deepEqual(external, { type: "http", url: remote.url, headers: remote.headers });
  const post = (method: string, params: object, headers = bb.headers) =>
    fetch(bb.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(4000),
    });
  assert.equal((await post("tools/list", {}, {})).status, 403);
  const catalog = await (await post("tools/list", {})).json();
  assert.deepEqual(catalog, { jsonrpc: "2.0", id: 1, result: { tools: [tool] } });
  const hidden = await (await post("tools/call", { name: "hidden" })).json();
  assert.partialDeepStrictEqual(hidden, { error: { code: -32602 } });
  const pending = post("tools/call", { name: tool.name, arguments: { color: "birch" } });
  const call = await until(() => f.messages.find((m) => m.method === "item/tool/call"));
  assert.partialDeepStrictEqual(call.params, {
    threadId: ref.threadId,
    providerThreadId: ref.providerThreadId,
    tool: tool.name,
    arguments: { color: "birch" },
  });
  f.bridge.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: call.id,
      result: { success: true, contentItems: [{ type: "inputText", text: "found" }] },
    }),
  );
  const result = await (await pending).json();
  assert.partialDeepStrictEqual(result, {
    result: { isError: false, content: [{ type: "text", text: "found" }] },
  });
  const outstanding = post("tools/call", { name: tool.name }).catch(() => null);
  const last = await until(() => f.messages.filter((m) => m.method === "item/tool/call")[1]);
  await f.call("thread/stop", { ...ref, intent: "interrupt", activeTurnId: first });
  await outstanding;
  const cancelled = f.messages.filter((m) => m.method === "notifications/cancelled");
  assert.deepEqual(
    cancelled.map((m) => m.params),
    [{ requestId: last.id }],
  );
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(join(f.cwd, ref.providerThreadId + ".json")), false);
  assert.ok(!JSON.stringify(f.messages).includes(bb.headers.Authorization));
});
