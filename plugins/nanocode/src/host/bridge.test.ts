import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTestFinished, test } from "vite-plus/test";
import { text as body } from "node:stream/consumers";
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

const attached = z.object({
  mcpServers: z.record(
    z.string(),
    z.looseObject({
      url: z.string().optional(),
      headers: z.record(z.string(), z.string()).default({}),
    }),
  ),
  leaked: z.string().optional(),
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "nanocode-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const envVars = {
    HOME: cwd,
    NANOCODE_HOME: join(cwd, ".nanocode"),
    BB_NANOCODE_EXECUTABLE: executable,
  };
  // What the CLI read from mcp.json. Kept apart from the bridge's own files.
  const probes = mkdtempSync(join(tmpdir(), "nanocode-servers-"));
  onTestFinished(() => rmSync(probes, { recursive: true, force: true }));
  const serversFile = join(probes, "servers.json");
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
  onTestFinished(() => bridge.onClose?.());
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
    serversFile,
    servers() {
      return until(() => {
        try {
          return attached.parse(JSON.parse(readFileSync(serversFile, "utf8")));
        } catch {
          return undefined;
        }
      });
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
  test(`pooled ${model} isolates endpoints and removes CLI defaults after ${ending}`, async () => {
    const f = fixture();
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

test("a missing pool route fails before launching the CLI instead of using local credentials", async () => {
  const f = fixture();
  const options = { ...f.options, providerOptions: { accountPool: true } };
  const ref = await f.open({ options });
  await f.call("turn/start", { ...ref, options, input: text("hello"), clientRequestId: first });
  assert.equal((await f.completed()).status, "failed");
  assert.equal(existsSync(join(f.cwd, ref.providerThreadId, "requests.jsonl")), false);
  assert.match(JSON.stringify(f.messages), /Missing the BB Account Pooler route/);
});

test("the bridge passes the SDK protocol suite, including concurrent threads and interrupts", async () => {
  const f = fixture();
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

test("a real subprocess produces a stored command, one streamed answer and token usage in order", async () => {
  const f = fixture();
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

test("a fresh process restores just the matching native session and does not resend instructions", async () => {
  const f = fixture();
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

test("steered input queues behind its run and a late steer cannot start new work", async () => {
  const f = fixture();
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

test("missing, old, and present executables have distinct status and health", async () => {
  const f = fixture();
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
  test(`${input} failure settles exactly once without echoing secrets`, async () => {
    const f = fixture();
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

test("preflight refuses an old CLI or unenforceable settings before announcing a session", async () => {
  const f = fixture();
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

test("reconfigured skills and instructions reach the open session and inline images are temporary", async () => {
  const f = fixture();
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

test("BB tools are scoped to the bound thread and pending calls close on interruption", async () => {
  const f = fixture();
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
    options: { ...f.options, envVars: { ...f.envVars, TEST_SERVERS_FILE: f.serversFile } },
    input: text("hold"),
  });
  const path = join(home, "mcp.json");
  const { bb, external } = (await f.servers()).mcpServers;
  assert.ok(bb?.url);
  assert.deepEqual(external, { type: "http", url: remote.url, headers: remote.headers });
  const url = bb.url;
  const post = (method: string, params: object, headers = bb.headers) =>
    fetch(url, {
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
  assert.ok(bb.headers.Authorization);
  assert.ok(!JSON.stringify(f.messages).includes(bb.headers.Authorization));
});

const lookup = { name: "lookup_paint", description: "Look up paint", inputSchema: {} };
const gatewayPath = "/api/v1/plugins/bb--mcp-gateway/http/mcp";

// Stands in for bb's MCP gateway route, which wants the thread's token and,
// from 0.52.1, bb's own key for calls from this machine.
async function gateway(authorization?: string) {
  const server = createServer(async (req, res) => {
    const signed =
      req.headers["x-bb-mcp-token"] === "thread-secret" &&
      req.headers.authorization === authorization;
    if (!signed || req.url !== gatewayPath) return res.writeHead(401).end();
    const { id, method, params } = JSON.parse(await body(req));
    // The gateway checks a modern request's headers against its body.
    assert.equal(req.headers["mcp-method"], method);
    assert.equal(req.headers["mcp-name"], params.name);
    assert.equal(params._meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    const result =
      method === "tools/list"
        ? { tools: [{ name: "crates__count_crates", inputSchema: { type: "object" } }] }
        : { content: [{ type: "text", text: params.name + " answered" }] };
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

function rpc(server: { url?: string; headers: Record<string, string> } | undefined) {
  assert.ok(server?.url);
  const { url, headers } = server;
  return async (method: string, params: object = {}) => {
    const message = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
    const reply = await fetch(url, { method: "POST", headers, body: message });
    return { status: reply.status, body: reply.ok ? await reply.json() : null };
  };
}

function stored(directory: string) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
    .join("\n");
}

test("bb 0.52.1: a thread reaches each connection's tools beside its own, and no key is stored", async () => {
  const f = fixture();
  const key = "bbl_local-secret";
  const origin = await gateway("Bearer " + key);
  const native = { command: "paint" };
  mkdirSync(f.envVars.NANOCODE_HOME);
  writeFileSync(
    join(f.envVars.NANOCODE_HOME, "mcp.json"),
    JSON.stringify({ mcpServers: { native } }),
  );
  const reference = "Bearer ${BB_LOCAL_ACCESS_TOKEN}";
  // Another plugin's server goes to the CLI as it came, so its key stays a reference.
  const docs = { type: "http", url: origin + "/docs", headers: { Authorization: reference } };
  const ref = await f.open({
    dynamicTools: [lookup],
    mcpServers: [
      {
        type: "http",
        name: "bb",
        url: origin + gatewayPath,
        headers: { "x-bb-mcp-token": "thread-secret", Authorization: reference },
      },
      { ...docs, name: "docs" },
    ],
  });
  const envVars = {
    ...f.envVars,
    TEST_SERVERS_FILE: f.serversFile,
    BB_SERVER_URL: origin,
    BB_LOCAL_ACCESS_TOKEN: key,
  };
  await f.call("turn/start", {
    ...ref,
    clientRequestId: first,
    options: { ...f.options, envVars },
    input: text("hold"),
  });
  const { mcpServers, leaked } = await f.servers();
  assert.equal(leaked, undefined);
  assert.deepEqual(Object.keys(mcpServers).sort(), ["bb", "bb_connections", "docs", "native"]);
  assert.deepEqual(mcpServers.native, { ...native, headers: {} });
  assert.deepEqual(mcpServers.docs, docs);
  const connections = rpc(mcpServers.bb_connections);
  assert.partialDeepStrictEqual((await connections("tools/list")).body, {
    result: { tools: [{ name: "crates__count_crates" }] },
  });
  assert.partialDeepStrictEqual(
    (await connections("tools/call", { name: "crates__count_crates" })).body,
    { result: { content: [{ text: "crates__count_crates answered" }] } },
  );
  assert.deepEqual((await rpc(mcpServers.bb)("tools/list")).body.result, { tools: [lookup] });

  // The CLI is still running, so this includes the file that holds its servers.
  const written = stored(f.cwd) + JSON.stringify([f.messages, mcpServers]);
  assert.ok(written.includes("bb_connections"));
  for (const secret of [key, "thread-secret"]) assert.ok(!written.includes(secret));
  await f.call("thread/stop", { ...ref, intent: "interrupt", activeTurnId: first });
});

test("bb 0.52.0: the gateway gets the headers bb sent, and a refusal leaves the thread's tools", async () => {
  for (const refuses of [false, true]) {
    const f = fixture();
    const origin = await gateway(refuses ? "Bearer unknown" : undefined);
    const headers = { "x-bb-mcp-token": "thread-secret" };
    const remote = { type: "http", name: "bb", url: origin + gatewayPath, headers };
    // The alias gives way to a server that already has its name.
    const other = { ...remote, name: "bb_connections", url: "https://example.com/mcp" };
    const ref = await f.open({ dynamicTools: [lookup], mcpServers: [remote, other] });
    const envVars = {
      ...f.envVars,
      TEST_SERVERS_FILE: f.serversFile,
      BB_SERVER_URL: origin,
    };
    await f.call("turn/start", {
      ...ref,
      clientRequestId: first,
      options: { ...f.options, envVars },
      input: text("hold"),
    });
    const { mcpServers } = await f.servers();
    assert.equal(mcpServers.bb_connections?.url, other.url);
    const listed = (await rpc(mcpServers.bb_connections_)("tools/list")).body;
    if (refuses) assert.match(listed.error.message, /HTTP 401/);
    else assert.equal(listed.result.tools[0].name, "crates__count_crates");
    assert.deepEqual((await rpc(mcpServers.bb)("tools/list")).body.result, { tools: [lookup] });
    await f.call("thread/stop", { ...ref, intent: "interrupt", activeTurnId: first });
  }
});
