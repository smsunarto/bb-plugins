import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { once } from "node:events";
import { z } from "zod";
import { request } from "./world.ts";
import type { channel } from "./commands.ts";

export type Channel = Awaited<ReturnType<typeof channel>>;
const workspace = readFileSync(new URL("./workspace.md", import.meta.url), "utf8").trim();
// Some providers expose only an MCP dispatcher to the model. Present the
// same tool documentation outside the dispatcher in every session.
export function instructions(io: Channel) {
  return [io.instructions, workspace, toolDefinition(io).description].join("\n\n");
}
export function toolDefinition(io: Channel) {
  return {
    name: "command",
    description: description + "\n\nAvailable skills: " + [...io.skills.keys()].join(", "),
    inputSchema: z.toJSONSchema(request),
  };
}
export async function invoke(io: Channel, value: unknown) {
  const parsed = request.safeParse(value);
  if (io.calls.length >= limit) {
    const output = "Command budget exhausted";
    io.calls.push({
      argv: parsed.data?.argv ?? [],
      op: "budget",
      write: false,
      exitCode: 1,
      output,
    });
    return { content: [{ type: "text", text: output }], isError: true };
  }
  if (!parsed.success) {
    const output = "Expected argv and optional files";
    io.calls.push({ argv: [], op: "invalid", write: true, exitCode: 1, output });
    return { content: [{ type: "text", text: output }], isError: true };
  }
  const { exitCode, output } = await io.command(parsed.data);
  return {
    content: [{ type: "text", text: JSON.stringify({ exitCode, output: output.slice(0, 24576) }) }],
    isError: exitCode !== 0,
  };
}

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
export const limit = 18;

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
  let listed = false;
  const command = async (value: unknown) => {
    if (paused) {
      excludedCliCalls++;
      return { content: [{ type: "text", text: "The scenario turn has ended." }], isError: true };
    }
    return invoke(io, value);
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
      if (method === "tools/list") {
        listed = true;
        result = {
          tools: [toolDefinition(io)],
        };
      }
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
    get listed() {
      return listed;
    },
    async close() {
      server.close();
      server.closeAllConnections();
      await tail;
      if (failure) throw failure;
    },
  };
}
