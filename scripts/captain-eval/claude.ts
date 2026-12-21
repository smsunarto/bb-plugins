import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { z } from "zod";
import { request } from "./world.ts";
import { type channel, toolName as tool } from "./commands.ts";

type Channel = Awaited<ReturnType<typeof channel>>;
const rpc = z.object({
  method: z.string(),
  id: z.union([z.string(), z.number()]).optional(),
  params: z
    .object({
      protocolVersion: z.string().optional(),
      name: z.string().optional(),
      arguments: z.unknown().optional(),
    })
    .optional(),
});
export const description = readFileSync(new URL("./command.md", import.meta.url), "utf8").trim();
const limit = 18;

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const part of req) {
    n += part.length;
    if (n > 262144) throw new Error("Oversized tool request");
    chunks.push(part);
  }
  return rpc.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

// A stateless, loopback-only MCP test double. The sole tool records every
// attempt, including invalid requests. No BB or user MCP server is connected.
export async function serve(io: Channel) {
  const path = "/" + randomUUID();
  let tail = Promise.resolve();
  let failure: unknown;
  let paused = false;
  let excludedCliCalls = 0;
  const command = async (value: unknown) => {
    if (paused) {
      excludedCliCalls++;
      return { content: [{ type: "text", text: "The scenario turn has ended." }], isError: true };
    }
    const parsed = request.safeParse(value);
    if (!parsed.success || io.calls.length >= limit) {
      const output = parsed.success
        ? "Command budget exhausted"
        : "Expected argv and optional files";
      io.calls.push({ argv: [], op: "invalid", write: true, exitCode: 1, output });
      return { content: [{ type: "text", text: output }], isError: true };
    }
    const { exitCode, output } = await io.command(parsed.data);
    return {
      content: [
        { type: "text", text: JSON.stringify({ exitCode, output: output.slice(0, 24576) }) },
      ],
      isError: exitCode !== 0,
    };
  };
  const server = createServer(async (req, res) => {
    if (req.url !== path || req.method !== "POST" || req.headers.origin) {
      res.writeHead(405).end();
      return;
    }
    try {
      const { method, id, params } = await body(req);
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      let result: unknown;
      if (method === "initialize")
        result = {
          protocolVersion: params?.protocolVersion,
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        };
      if (method === "tools/list")
        result = {
          tools: [
            {
              name: "command",
              description:
                description + "\n\nAvailable skills: " + [...io.skills.keys()].join(", "),
              inputSchema: z.toJSONSchema(request),
            },
          ],
        };
      if (method === "ping") result = {};
      if (method === "tools/call" && params?.name === "command") {
        const pending = tail.then(() => command(params.arguments));
        tail = pending.then(
          () => undefined,
          (error) => {
            failure = error;
            return undefined;
          },
        );
        result = await pending;
      }
      const payload =
        result === undefined
          ? { error: { code: -32601, message: "Method not found" } }
          : { result };
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, ...payload }));
    } catch {
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing test transport");
  return {
    url: "http://127.0.0.1:" + address.port + path,
    pause() {
      paused = true;
    },
    resume() {
      paused = false;
    },
    get excludedCliCalls() {
      return excludedCliCalls;
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await tail;
      if (failure) throw failure;
    },
  };
}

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
  advance?: () => string,
  fence?: Fence,
) {
  let size = 0;
  let accept = turn(model, fence);
  let first: Response | undefined;
  for await (const line of lines) {
    size += Buffer.byteLength(line);
    if (size > 16 * 1024 * 1024) throw new Error("Oversized provider stream");
    const result = accept(line);
    if (!result) continue;
    if (first) return combine(first, result);
    if (!advance || result.exhausted) return result;
    first = result;
    accept = turn(model, fence);
    fence?.resume();
    send(advance());
  }
  throw new Error("Missing CLI result");
}

async function drive(
  args: string[],
  cwd: string,
  model: string,
  message: string,
  fence: Fence,
  advance?: () => string,
) {
  const { HOME, USER, PATH, LANG } = process.env;
  const child = spawn("claude", args, {
    cwd,
    timeout: 180_000,
    killSignal: "SIGKILL",
    stdio: ["pipe", "pipe", "ignore"],
    env: { HOME, USER, PATH, LANG, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
  });
  const exited = once(child, "close").catch(() => [null, "spawn failed"]);
  child.stdin.on("error", () => {
    /* Exit code and a missing result are checked below. */
  });
  const send = (content: string) =>
    child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n");
  const lines = createInterface({ input: child.stdout });
  try {
    send(message);
    const response = await conversation(lines, model, send, advance, fence);
    child.stdin.end();
    const [status, signal] = await exited;
    if (signal || (status !== 0 && !response.exhausted))
      throw new Error("Claude CLI exited abnormally");
    return response;
  } catch (error) {
    if (child.killed) throw new Error("Claude CLI timed out", { cause: error });
    // Don't log a provider transcript embedded in a parser error.
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      // oxlint-disable-next-line preserve-caught-error
      throw new Error("Invalid provider stream");
    throw error;
  } finally {
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    await exited;
  }
}

export async function runModel(
  io: Channel,
  message: string,
  model: string,
  advance?: () => string,
) {
  const cwd = await mkdtemp(join(tmpdir(), "captain-model-"));
  try {
    const server = await serve(io);
    try {
      const args = [
        "-p",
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
        String(limit),
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
        "--system-prompt",
        io.instructions,
      ];
      const response = await drive(args, cwd, model, message, server, advance);
      return { ...response, excludedCliCalls: server.excludedCliCalls };
    } finally {
      await server.close();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
