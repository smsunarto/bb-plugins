import { z } from "zod";
import { drive, emptyUsage, type Invocation, type Events, type Send } from "./provider.ts";
import { invoke, limit, toolDefinition } from "./transport.ts";

const envelope = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
});
const started = z.object({
  isolatedDynamicTools: z.literal(true),
  instructionSources: z.tuple([]),
  sandbox: z.object({ type: z.literal("readOnly") }),
  model: z.string(),
  reasoningEffort: z.string(),
  thread: z.object({ id: z.string().min(1) }),
});
const usage = z.object({
  tokenUsage: z.object({ total: z.object({ inputTokens: z.number(), outputTokens: z.number() }) }),
});
const completed = z.object({ item: z.object({ type: z.string(), text: z.string().optional() }) });
const toolCall = z.object({
  threadId: z.string(),
  tool: z.literal("command"),
  arguments: z.unknown(),
});

export function startParams({ model, io }: Invocation) {
  return {
    model,
    allowProviderModelFallback: false,
    ephemeral: true,
    environments: [],
    isolatedDynamicTools: true,
    baseInstructions: io.instructions,
    developerInstructions: "",
    dynamicTools: [{ type: "function", ...toolDefinition(io) }],
  };
}

async function initialize(lines: Events, send: Send, inv: Invocation) {
  send({
    id: 1,
    method: "initialize",
    params: {
      clientInfo: { name: "captain_eval", title: "Captain eval", version: "1.0" },
      capabilities: { experimentalApi: true },
    },
  });
  for (;;) {
    const line = await lines.next();
    if (line.done) throw new Error("Missing Codex initialization");
    const e = envelope.parse(JSON.parse(line.value));
    if (e.error || (e.id !== undefined && e.method))
      throw new Error("Codex initialization refused");
    if (e.id === 1) {
      send({ method: "initialized" });
      send({ id: 2, method: "thread/start", params: startParams(inv) });
    }
    if (e.id === 2) {
      const config = started.parse(e.result);
      if (config.model !== inv.model || config.reasoningEffort !== inv.effort)
        throw new Error("Codex model or effort mismatch");
      return config.thread.id;
    }
  }
}

type Event = z.infer<typeof envelope>;
async function answerTool(e: Event, threadId: string, send: Send, inv: Invocation) {
  if (e.method !== "item/tool/call") throw new Error("Unexpected Codex capability");
  const req = toolCall.parse(e.params);
  if (req.threadId !== threadId) throw new Error("Wrong Codex session");
  const r = await invoke(inv.io, req.arguments);
  send({
    id: e.id,
    result: {
      success: !r.isError,
      contentItems: r.content.map((item) => ({ type: "inputText", text: item.text })),
    },
  });
}

function collect(e: Event, text: string[], totals: ReturnType<typeof emptyUsage>) {
  if (e.method === "item/completed") {
    const { item } = completed.parse(e.params);
    if (item.type === "agentMessage" && item.text?.trim()) text.push(item.text);
  }
  if (e.method === "thread/tokenUsage/updated") {
    const { inputTokens, outputTokens } = usage.parse(e.params).tokenUsage.total;
    totals.input = inputTokens;
    totals.output = outputTokens;
    totals.turns++;
  }
}

export async function codexConversation(lines: Events, write: Send, inv: Invocation) {
  const send: Send = (body) => write({ jsonrpc: "2.0", ...body });
  const threadId = await initialize(lines, send, inv);
  const text: string[] = [];
  const totals = emptyUsage();
  let priorUpdates = 0;
  let next = 3;
  const prompt = (value: string) =>
    send({
      id: next++,
      method: "turn/start",
      params: {
        threadId,
        model: inv.model,
        effort: inv.effort,
        input: [{ type: "text", text: value, text_elements: [] }],
      },
    });
  prompt(inv.message);
  for await (const line of lines) {
    const e = envelope.parse(JSON.parse(line));
    if (e.error || e.method === "model/rerouted")
      throw new Error("Codex request failed or rerouted");
    if (e.method && e.id !== undefined) {
      await answerTool(e, threadId, send, inv);
      if (inv.io.calls.length > limit)
        return { ...totals, reply: text.join("\n"), exhausted: true };
    }
    collect(e, text, totals);
    if (e.method !== "turn/completed") continue;
    const { turn } = z.object({ turn: z.object({ status: z.string() }) }).parse(e.params);
    if (turn.status !== "completed" || !totals.input || priorUpdates === totals.turns)
      throw new Error("Incomplete Codex response");
    priorUpdates = totals.turns;
    const message = await inv.advance?.();
    if (message === undefined) return { ...totals, reply: text.join("\n"), exhausted: false };
    prompt(message);
  }
  throw new Error("Missing Codex result");
}

export function codexConfig(effort: Invocation["effort"]) {
  // Even an isolated app-server can sync the plugin catalog at startup.
  // That background clone can outlive a short turn and race temp cleanup.
  return [
    "model_reasoning_effort=" + JSON.stringify(effort),
    "agents.enabled=false",
    "features.multi_agent_v2=false",
    "features.plugins=false",
    "features.remote_plugin=false",
    'web_search="disabled"',
  ];
}

export async function codex(inv: Invocation) {
  const { CODEX_OPENAI_BASE_URL: pool, CODEX_POOL_AUTH_TOKEN: token } = process.env;
  const config = codexConfig(inv.effort);
  const env: NodeJS.ProcessEnv = {};
  if (pool || token) {
    if (!pool || !token) throw new Error("Incomplete BB account pool route");
    // Match BB's Codex provider. Authentication is resolved by the CLI
    // from the environment. No token in argv, config files or reports.
    env.CODEX_HOME = inv.cwd;
    env.CODEX_POOL_AUTH_TOKEN = token;
    config.push(
      'model_provider="bb-account-pool"',
      'model_providers.bb-account-pool.name="OpenAI"',
      "model_providers.bb-account-pool.base_url=" + JSON.stringify(pool),
      'model_providers.bb-account-pool.wire_api="responses"',
      "model_providers.bb-account-pool.requires_openai_auth=true",
      "model_providers.bb-account-pool.supports_websockets=false",
      'model_providers.bb-account-pool.env_http_headers.x-bb-account-pool-token="CODEX_POOL_AUTH_TOKEN"',
    );
  } else env.CODEX_HOME = process.env.CODEX_HOME;
  return drive(
    "codex",
    ["app-server", ...config.flatMap((c) => ["-c", c])],
    inv.cwd,
    (lines, send) => codexConversation(lines, send, inv),
    env,
  );
}
