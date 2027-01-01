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

test("a missing pool route fails before launching the CLI instead of using local credentials", async () => {
  const f = fixture();
  const options = { ...f.options, providerOptions: { accountPool: true } };
  const ref = await f.open({ options });
  await f.call("turn/start", { ...ref, options, input: text("hello"), clientRequestId: first });
  assert.equal((await f.completed()).status, "failed");
  assert.equal(existsSync(join(f.cwd, ref.providerThreadId, "requests.jsonl")), false);
  assert.match(JSON.stringify(f.messages), /Missing the BB Account Pooler route/);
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
