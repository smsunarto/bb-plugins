import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { drive, emptyUsage, type Invocation, type Events, type Send } from "./provider.ts";
import { serve, limit } from "./transport.ts";

const agent = "captain-eval";
const init = z.object({
  event: z.literal("init"),
  conversation_id: z.uuid(),
  init: z.object({
    agent: z.literal(agent),
    cwd: z.string(),
    model: z.string(),
    permission_mode: z.literal("request-review"),
  }),
});
const step = z.object({
  step_index: z.number(),
  step_type: z.string(),
  state: z.string(),
  text_delta: z.string().optional(),
  tool_name: z.string().optional(),
});
const result = z.object({
  conversation_id: z.uuid(),
  status: z.literal("SUCCESS"),
  response: z.string(),
  num_turns: z.number(),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

function verifySession(event: unknown, inv: Invocation) {
  const { conversation_id, init: settings } = init.parse(event);
  if (settings.cwd !== inv.cwd || settings.model !== inv.model + "-" + inv.effort)
    throw new Error("Antigravity workspace, model or effort mismatch");
  return conversation_id;
}

function capture(value: unknown, visible: Map<number, string>) {
  const update = step.parse(value);
  if (update.step_type === "agent_response" && update.text_delta)
    visible.set(update.step_index, (visible.get(update.step_index) ?? "") + update.text_delta);
  if (
    update.step_type === "tool" &&
    update.state === "DONE" &&
    update.tool_name !== "call_mcp_tool"
  )
    throw new Error(
      "Unexpected Antigravity tool " + update.tool_name?.replace(/[^a-z_]/gu, "").slice(0, 40),
    );
}

function visibleText(visible: Map<number, string>, response: string) {
  const text = [...visible.values()].map((s) => s.trim()).filter(Boolean);
  if (!text.length && response.trim()) text.push(response.trim());
  return text;
}

export async function neonConversation(
  lines: Events,
  send: Send,
  inv: Invocation,
  owned: (id: string) => void,
) {
  const messages: string[] = [];
  const totals = emptyUsage();
  let followup = inv.advance;
  const first = await lines.next();
  if (first.done) throw new Error("Missing Antigravity session");
  const id = verifySession(JSON.parse(first.value), inv);
  owned(id);
  const visible = new Map<number, string>();
  const prompt = (text: string) =>
    send({ event: "user", message: { role: "user", content: text } });
  prompt(inv.message);
  for await (const line of lines) {
    const event = z.looseObject({ event: z.string() }).parse(JSON.parse(line));
    if (event.event === "init") throw new Error("Unexpected second Antigravity session");
    if (event.event === "step_update") {
      capture(event["step_update"], visible);
      if (inv.io.calls.length > limit)
        return {
          ...totals,
          reply: [...messages, ...visibleText(visible, "")].join("\n"),
          exhausted: true,
        };
    }
    if (event.event !== "result") continue;
    const r = result.parse(event["result"]);
    if (r.conversation_id !== id || !r.usage.input_tokens)
      throw new Error("Incomplete Antigravity turn");
    // stream-json reports a cumulative session total. Accumulate only
    // visible agent text, never thought deltas or the tool responses.
    totals.turns = r.num_turns;
    totals.input = r.usage.input_tokens;
    totals.output = r.usage.output_tokens;
    messages.push(...visibleText(visible, r.response));
    if (!followup) return { ...totals, reply: messages.join("\n"), exhausted: false };
    visible.clear();
    prompt(followup());
    followup = undefined;
  }
  throw new Error("Missing Antigravity result");
}

export async function neon(inv: Invocation) {
  const { cwd, model, effort } = inv;
  const folder = join(cwd, ".agents", "agents");
  await mkdir(folder, { recursive: true });
  const server = await serve(inv.io);
  let owned: string | undefined;
  try {
    // Custom main agent, no subagents or default prompt/tool components.
    const fields = {
      name: agent,
      description: "Captain behavior eval",
      excludeDefaultComponents: true,
      mainAgent: true,
      subagent: false,
      commandExecutionPolicy: "off",
      tools: [],
      mcpServers: [{ name: "fixture", url: server.url }],
    };
    const yaml = Object.entries(fields)
      .map(([key, value]) => key + ": " + JSON.stringify(value))
      .join("\n");
    await writeFile(
      join(folder, agent + ".md"),
      "---\n" + yaml + "\n---\n\n" + inv.io.instructions + "\n",
    );
    const settings = {
      trustedWorkspaces: [cwd],
      allowNonWorkspaceAccess: false,
      useG1Credits: false,
      toolPermission: "request-review",
      permissions: {
        allow: ["mcp(fixture/*)"],
        deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)"],
      },
    };
    const args = [
      "--no-server",
      "--agent",
      agent,
      "--settings",
      JSON.stringify(settings),
      "--model",
      model + "-" + effort,
      "--effort",
      effort!,
      "--disable-slash-commands",
      "--output-format",
      "stream-json",
      "--input-format",
      "stream-json",
    ];
    const response = await drive("agy", args, cwd, (lines, send) =>
      neonConversation(lines, send, inv, (id) => {
        owned = id;
      }),
    );
    if (!server.listed) throw new Error("Antigravity did not discover the fixture");
    return response;
  } finally {
    await server.close();
    if (owned) clean(cwd, owned);
  }
}

// AGY persists print sessions. Only a matching, fresh session in
// this private working directory is eligible for removal.
function clean(cwd: string, owned: string) {
  const { HOME, USER, PATH, LANG } = process.env;
  const cleanup = spawnSync("agy", ["conversations", "clean", "--yes", owned], {
    cwd,
    env: { HOME, USER, PATH, LANG },
    timeout: 15000,
    stdio: "ignore",
  });
  if (cleanup.status !== 0) throw new Error("Could not remove eval conversation " + owned);
}
