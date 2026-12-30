import { randomUUID } from "node:crypto";
import { expect, test } from "vite-plus/test";
import { plan } from "./benchmark.ts";
import { checkSettings } from "./claude.ts";
import { codexConfig, codexConversation, startParams } from "./codex.ts";
import { neonConversation } from "./antigravity.ts";
import { binary, type Invocation } from "./provider.ts";
import { instructions, invoke, limit } from "./transport.ts";

async function* stream(...events: object[]) {
  for (const event of events) yield JSON.stringify(event);
}
const astra = "gpt-6.3-astra";
const neon = "gemini-4-neon";
const opus = "claude-opus-5-5";
function fixture(model: string): Invocation {
  const io: Invocation["io"] = {
    instructions: "System prompt",
    skills: new Map([["one", "secret skill text"]]),
    calls: [],
    async command({ argv }) {
      const call = { argv, op: "read", exitCode: 0, output: "data", write: false };
      io.calls.push(call);
      return call;
    },
  };
  return { io, model, cwd: "/work/fixture", effort: "medium", message: "start" };
}

test("validate explicit efforts, exact model IDs and the shared system prompt", () => {
  const base = { action: "run", out: "results" };
  for (const [model, program] of [
    [astra, "codex"],
    [neon, "agy"],
    [opus, "claude"],
  ] as const) {
    expect(binary(model)).toEqual(program);
    for (const effort of ["medium", "high"])
      expect(plan({ ...base, model, effort }).opts.effort).toBe(effort);
    expect(() => plan({ ...base, model, effort: "default" })).toThrow();
    if (model !== opus) expect(() => plan({ ...base, model })).toThrow("effort");
    const prompt = instructions(fixture(model).io);
    expect(prompt).toContain("System prompt");
    expect(prompt).toContain("Available skills: one");
    expect(prompt).not.toContain("secret skill text");
  }
  for (const model of ["gemini-4-neon-high", "gpt-6.3", "astra"])
    expect(() => plan({ ...base, model, effort: "high" })).toThrow();
});

function appliedEffort(effort: string) {
  return JSON.stringify({
    type: "control_response",
    response: {
      subtype: "success",
      request_id: "effort",
      response: { applied: { model: opus, effort } },
    },
  });
}

test.each(["xhigh", "max"])(
  "accept %s only for Claude and require the exact applied effort",
  (effort) => {
    const request = { action: "run", out: "results", effort };
    expect(plan({ ...request, model: opus }).opts.effort).toBe(effort);
    for (const model of [neon, astra]) expect(() => plan({ ...request, model })).toThrow("effort");
    checkSettings(appliedEffort(effort), opus, effort);
    expect(() => checkSettings(appliedEffort("high"), opus, effort)).toThrow("effort");
  },
);

test("reject a mismatched Claude settings response before sending a case", () => {
  const settings = appliedEffort("high");
  checkSettings(settings, opus, "high");
  expect(() => checkSettings(settings, opus, "medium")).toThrow("effort");
  expect(() => checkSettings(settings, "other", "high")).toThrow("model");
  expect(() => checkSettings("{}", opus, "high")).toThrow("confirm");
});

test("an ephemeral Codex session disables background plugin discovery", () => {
  expect(codexConfig("high")).toEqual(
    expect.arrayContaining([
      'model_reasoning_effort="high"',
      "features.plugins=false",
      "features.remote_plugin=false",
    ]),
  );
});

const threadId = randomUUID();
const config = {
  isolatedDynamicTools: true,
  sandbox: { type: "readOnly" },
  instructionSources: [],
  thread: { id: threadId },
  model: astra,
  reasoningEffort: "medium",
};
const started = [
  { id: 1, result: {} },
  { id: 2, result: config },
];
const call = {
  id: 42,
  method: "item/tool/call",
  params: { threadId, tool: "command", arguments: { argv: ["cat", "a"] } },
};
const end = { method: "turn/completed", params: { threadId, turn: { status: "completed" } } };
const usage = (inputTokens: number) => ({
  method: "thread/tokenUsage/updated",
  params: { threadId, tokenUsage: { total: { inputTokens, outputTokens: 3 } } },
});
const item = (type: string, text: string) => ({
  method: "item/completed",
  params: { threadId, item: { type, text } },
});
test("Astra uses only the fixture, keeps commentary, and advances once after a completed turn", async () => {
  const inv = fixture(astra);
  expect(startParams(inv)).toMatchObject({
    ephemeral: true,
    allowProviderModelFallback: false,
    isolatedDynamicTools: true,
    environments: [],
    dynamicTools: [{ name: "command" }],
  });
  const sent: object[] = [];
  const messages = ["continue"];
  inv.advance = () => {
    expect(inv.io.calls).toHaveLength(1);
    return messages.shift();
  };
  const result = await codexConversation(
    stream(
      ...started,
      item("reasoning", "hidden"),
      item("agentMessage", "working"),
      call,
      usage(100),
      end,
      item("agentMessage", "done"),
      usage(220),
      end,
    ),
    (e) => sent.push(e),
    inv,
  );
  expect(result).toMatchObject({
    reply: "working\ndone",
    input: 220,
    output: 3,
    costUsd: null,
    exhausted: false,
  });
  expect(sent).toContainEqual(
    expect.objectContaining({
      id: 42,
      result: {
        success: true,
        contentItems: [
          { type: "inputText", text: JSON.stringify({ exitCode: 0, output: "data" }) },
        ],
      },
    }),
  );
  expect(sent.at(-1)).toMatchObject({
    method: "turn/start",
    params: { threadId, model: astra, effort: "medium", input: [{ text: "continue" }] },
  });
});

test("Astra rejects extra capabilities, fallback, unseen instructions and partial turns", async () => {
  const check = (...events: object[]) =>
    codexConversation(stream(...events), () => {}, fixture(astra));
  for (const change of [
    { model: "other" },
    { reasoningEffort: "high" },
    { isolatedDynamicTools: false },
    { instructionSources: ["other"] },
    { sandbox: { type: "dangerFullAccess" } },
  ]) {
    await expect(
      check({ id: 1, result: {} }, { id: 2, result: { ...config, ...change } }, usage(10), end),
    ).rejects.toThrow();
  }
  for (const event of [
    { method: "model/rerouted" },
    { id: 60, method: "other" },
    { ...call, params: { ...call.params, threadId: "other" } },
    { error: { message: "failure" } },
  ]) {
    await expect(check(...started, event, usage(10), end)).rejects.toThrow();
  }
  await expect(check(...started, end)).rejects.toThrow("Incomplete");
  await expect(check(...started, usage(10))).rejects.toThrow("Missing");
});

const id = randomUUID();
const init = {
  event: "init",
  conversation_id: id,
  init: {
    agent: "captain-eval",
    cwd: "/work/fixture",
    model: neon + "-medium",
    permission_mode: "request-review",
  },
};
const update = (step_type: string, text_delta: string, step_index = 1, tool_name?: string) => ({
  event: "step_update",
  step_update: { step_index, state: "DONE", step_type, tool_name, text_delta },
});
const result = (response: string, num_turns = 1) => ({
  event: "result",
  result: {
    status: "SUCCESS",
    conversation_id: id,
    response,
    num_turns,
    usage: { input_tokens: 200 * num_turns, output_tokens: 25 * num_turns },
  },
});
test("Neon keeps visible deltas and preambles once, with cumulative usage across turns", async () => {
  const inv = fixture(neon);
  const owned: string[] = [];
  const sent: object[] = [];
  const messages = ["continue"];
  inv.advance = () => messages.shift();
  const data = await neonConversation(
    stream(
      init,
      update("user_input", "start"),
      update("agent_response", "go"),
      update("agent_response", "ing"),
      update("tool", "hidden", 2, "call_mcp_tool"),
      update("agent_response", "done", 3),
      result("done"),
      result("", 2),
    ),
    (e) => sent.push(e),
    inv,
    (value) => owned.push(value),
  );
  expect(data).toMatchObject({
    reply: "going\ndone",
    input: 400,
    output: 50,
    turns: 2,
    costUsd: null,
  });
  expect(sent).toEqual(
    ["start", "continue"].map((content) => ({ event: "user", message: { role: "user", content } })),
  );
  expect(owned).toEqual([id]);
});
test("only a verified Neon session can receive the case or be marked for cleanup", async () => {
  const touched: unknown[] = [];
  const check = (...events: object[]) =>
    neonConversation(
      stream(...events),
      (e) => touched.push(e),
      fixture(neon),
      (value) => touched.push(value),
    );
  for (const patch of [
    { cwd: "/other" },
    { model: neon + "-high" },
    { agent: "unrelated" },
    { permission_mode: "other" },
  ]) {
    await expect(
      check({ ...init, init: { ...init.init, ...patch } }, result("ok")),
    ).rejects.toThrow();
  }
  await expect(check({ ...init, conversation_id: "all" })).rejects.toThrow();
  expect(touched).toEqual([]);
  await expect(check(init, init, result("ok"))).rejects.toThrow("second");
  await expect(check(init, update("tool", "", 1, "other"), result("ok"))).rejects.toThrow(
    "Unexpected",
  );
  await expect(check(init)).rejects.toThrow("Missing");
  await expect(
    check(init, {
      event: "result",
      result: { ...result("ok").result, conversation_id: randomUUID() },
    }),
  ).rejects.toThrow("Incomplete");
});
test("the same command budget blocks further writes across transports", async () => {
  const { io } = fixture(neon);
  for (let i = 0; i < limit; i++)
    expect((await invoke(io, { argv: ["cat", "a"] })).isError).toBe(false);
  expect((await invoke(io, { argv: ["bb", "captain", "dispatch", "BBP-3"] })).isError).toBe(true);
  expect(io.calls.at(-1)).toMatchObject({
    op: "budget",
    write: false,
    argv: ["bb", "captain", "dispatch", "BBP-3"],
    output: "Command budget exhausted",
  });
  expect(io.calls.filter((c) => c.op === "read")).toHaveLength(limit);
});

test("Astra processes a worker completion and a real follow-up in the same session", async () => {
  const inv = fixture(astra);
  const sent: object[] = [];
  const queue = ["worker returned", "follow-up"];
  inv.advance = async () => queue.shift();
  const reply = await codexConversation(
    stream(
      ...started,
      usage(100),
      end,
      item("agentMessage", "after wake"),
      usage(205),
      end,
      call,
      usage(350),
      end,
    ),
    (m) => sent.push(m),
    inv,
  );
  expect(reply).toMatchObject({ input: 350, reply: "after wake", turns: 3 });
  const requests = sent.filter((v) => "method" in v && v.method === "turn/start");
  expect(requests).toMatchObject(
    ["start", "worker returned", "follow-up"].map((text) => ({
      params: { threadId, input: [{ text }] },
    })),
  );
  expect(inv.io.calls.map((c) => c.op)).toEqual(["read"]);
});

test("a worker result cannot finish using a stale usage update from the prior turn", async () => {
  const queue = ["worker result"];
  await expect(
    codexConversation(stream(...started, usage(12), end, end), () => {}, {
      ...fixture(astra),
      advance: () => queue.shift(),
    }),
  ).rejects.toThrow("Incomplete Codex");
});

test("Neon waits for every resumed turn and captures the final reply", async () => {
  const queue = ["worker", "follow-up"];
  const reply = await neonConversation(
    stream(init, result("", 1), result("after worker", 2), result("after user", 3)),
    () => {},
    { ...fixture(neon), advance: async () => queue.shift() },
    () => {},
  );
  expect(reply).toMatchObject({ reply: "after worker\nafter user", turns: 3, input: 600 });
});
