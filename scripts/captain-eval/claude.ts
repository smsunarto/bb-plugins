import { z } from "zod";
import { toolName as tool } from "./commands.ts";
import { limit, serve } from "./transport.ts";
import { drive, type Invocation, type Advance } from "./provider.ts";
const init = z.object({
  model: z.string(),
  tools: z.tuple([z.literal(tool)]),
  mcp_servers: z.tuple([z.object({ name: z.literal("fixture"), status: z.literal("connected") })]),
});
const outcome = z.object({
  subtype: z.string(),
  is_error: z.boolean(),
  num_turns: z.number(),
  total_cost_usd: z.number(),
  result: z.string().optional(),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cache_creation_input_tokens: z.number().nullish(),
    cache_read_input_tokens: z.number().nullish(),
  }),
  permission_denials: z.array(z.unknown()).optional(),
});
const textEvent = z.object({
  message: z.object({
    content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  }),
});

function assistantText(event: unknown) {
  return textEvent
    .parse(event)
    .message.content.flatMap((part) =>
      part.type === "text" && part.text?.trim() ? [part.text] : [],
    );
}

function checkInit(event: unknown, model: string) {
  const config = init.safeParse(event);
  if (!config.success || config.data.model !== model)
    throw new Error("Unexpected model, tools or disconnected fixture");
}

type Fence = { pause(): void; resume(): void };
type Capture = { primary: string[]; cli: string[]; retries: number };

function finish(last: z.infer<typeof outcome>, capture: Capture) {
  if (last.permission_denials?.length) throw new Error("Model tool permission denied");
  const exhausted = last.subtype === "error_max_turns";
  if (!exhausted && (last.is_error || last.subtype !== "success"))
    throw new Error("Provider did not complete the turn");
  // The CLI result can echo the last synthetic response. Never fold it
  // back into the model's primary reply.
  const text = capture.retries ? capture.cli : capture.primary;
  if (!exhausted && last.result?.trim() && last.result.trim() !== text.at(-1)?.trim())
    text.push(last.result);
  const u = last.usage;
  return {
    reply: capture.primary.join("\n"),
    cliReply: capture.cli.join("\n"),
    cliReprompts: capture.retries,
    exhausted,
    turns: last.num_turns,
    input: u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    output: u.output_tokens,
    costUsd: last.total_cost_usd,
  };
}

const eventHeader = z.looseObject({ type: z.string() });
const stop = z.object({
  event: z.object({
    type: z.literal("message_delta"),
    delta: z.object({ stop_reason: z.literal("end_turn") }),
  }),
});

// Claude Code can send another, synthetic user message after an empty
// end_turn. Preserve the original answer (including any preamble). Account
// for the CLI's extra output and cost separately. Only a real scenario
// follow-up may resume writes. Never buffer raw provider events or thinking.
function turn(model: string, fence?: Fence) {
  const capture: Capture = { primary: [], cli: [], retries: 0 };
  let ready = false;
  let ended = false;
  return (line: string) => {
    const event = eventHeader.parse(JSON.parse(line));
    if (event.type === "system" && event["subtype"] === "init") {
      checkInit(event, model);
      ready = true;
    }
    if (event.type === "stream_event" && stop.safeParse(event).success) {
      ended = true;
      fence?.pause();
    }
    if (event.type === "user" && event["isSynthetic"] === true && assistantText(event).length) {
      if (!ended) throw new Error("Synthetic input without a completed turn");
      capture.retries++;
    }
    if (event.type === "assistant") {
      const text = capture.retries ? capture.cli : capture.primary;
      text.push(...assistantText(event));
    }
    if (event.type !== "result") return;
    if (!ready) throw new Error("Missing CLI initialization");
    return finish(outcome.parse(event), capture);
  };
}

export function parseStream(stream: string, model: string) {
  const accept = turn(model);
  for (const line of stream.trim().split("\n")) {
    const result = accept(line);
    if (result) return result;
  }
  throw new Error("Missing CLI result");
}

type Response = ReturnType<typeof finish>;
function combine(first: Response, result: Response) {
  // CLI cost is cumulative for the session, token usage is per turn.
  return {
    ...result,
    reply: [first.reply, result.reply].filter(Boolean).join("\n"),
    cliReply: [first.cliReply, result.cliReply].filter(Boolean).join("\n"),
    cliReprompts: first.cliReprompts + result.cliReprompts,
    input: first.input + result.input,
    output: first.output + result.output,
    turns: first.turns + result.turns,
  };
}

export async function conversation(
  lines: AsyncIterable<string>,
  model: string,
  send: (text: string) => void,
  advance?: Advance,
  fence?: Fence,
) {
  let accept = turn(model, fence);
  let total: Response | undefined;
  for await (const line of lines) {
    const result = accept(line);
    if (!result) continue;
    total = total ? combine(total, result) : result;
    const next = result.exhausted ? undefined : await advance?.();
    if (next === undefined) return total;
    accept = turn(model, fence);
    fence?.resume();
    send(next);
  }
  throw new Error("Missing CLI result");
}

export function checkSettings(line: string, model: string, effort: string) {
  const response = z.object({
    type: z.literal("control_response"),
    response: z.object({
      subtype: z.literal("success"),
      request_id: z.literal("effort"),
      response: z.object({
        applied: z.object({ model: z.literal(model), effort: z.literal(effort) }),
      }),
    }),
  });
  if (!response.safeParse(JSON.parse(line)).success)
    throw new Error("Claude did not confirm the requested model and effort");
}

export async function claude({ io, cwd, model, effort, message, advance }: Invocation) {
  const server = await serve(io);
  try {
    const args = [
      "-p",
      ...(effort ? ["--effort", effort] : []),
      "--model",
      model,
      "--restricted",
      "--no-chrome",
      "--no-session-persistence",
      "--disable-slash-commands",
      "--setting-sources",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify({ mcpServers: { fixture: { type: "http", url: server.url } } }),
      "--permission-mode",
      "dontAsk",
      "--tools",
      "",
      "--allowedTools",
      tool,
      "--max-turns",
      String(limit + 3), // leave room for end_turn and synthetic CLI replies
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--include-partial-messages",
      "--verbose",
      "--system-prompt",
      io.instructions,
    ];
    const response = await drive(
      "claude",
      args,
      cwd,
      async (lines, write) => {
        const send = (content: string) =>
          write({ type: "user", message: { role: "user", content } });
        if (effort) {
          write({
            type: "control_request",
            request_id: "effort",
            request: { subtype: "get_settings" },
          });
          const event = await lines.next();
          if (event.done) throw new Error("Missing Claude settings");
          checkSettings(event.value, model, effort);
        }
        send(message);
        return conversation(lines, model, send, advance, server);
      },
      { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    );
    return { ...response, excludedCliCalls: server.excludedCliCalls };
  } finally {
    await server.close();
  }
}
