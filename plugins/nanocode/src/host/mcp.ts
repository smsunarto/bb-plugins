import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BRIDGE_NOTIFICATION_METHODS,
  createPendingToolCallTracker,
  decodeBridgeJsonRpcResponse,
  experimental_buildBridgeToolCallContent as blocks,
  type BridgeMcpServer,
  type BridgeToolCallRequest,
  type DynamicTool,
} from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import type { LocalAccess } from "./cli.ts";
import type { Connections } from "./connections.ts";
import type { PoolClient } from "./pool.ts";

interface Context {
  threadId: string;
  providerThreadId: string;
  tools: ReadonlyMap<string, DynamicTool>;
  servers: BridgeMcpServer[];
  connections?: Connections;
  home: string;
}

interface Endpoint {
  list(): Promise<object[]>;
  call(tool: z.infer<typeof invocation>, signal: AbortSignal): Promise<object>;
}

const request = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const invocation = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
});
const nativeConfig = z.object({ mcpServers: z.record(z.string(), z.unknown()) }).strict();

async function nativeServers(home: string) {
  try {
    const bytes = await readFile(join(home, "mcp.json"), "utf8");
    return nativeConfig.parse(JSON.parse(bytes)).mcpServers;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return {};
    throw new Error("Cannot read Nanocode's mcp.json. Check its permissions and JSON format.", {
      cause: error,
    });
  }
}

async function answer(run: () => Promise<object>) {
  try {
    return await run();
  } catch (error) {
    const message = error instanceof Error ? error.message : "The tool server failed.";
    return { error: { code: -32603, message } };
  }
}

// Nanocode's headless MCP client discovers tools on demand. Each endpoint
// serves one server's tools, only for the duration of this process.
async function listen(endpoints: ReadonlyMap<string, Endpoint>, pool?: PoolClient) {
  const token = "Bearer " + randomBytes(32).toString("hex");

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const endpoint = endpoints.get(req.url ?? "");
    if (req.headers.authorization !== token || !endpoint || req.headers.origin) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 1024 * 1024) {
        res.writeHead(413).end();
        return;
      }
      chunks.push(chunk);
    }
    const { id, method, params } = request.parse(
      JSON.parse(Buffer.concat(chunks).toString("utf8")),
    );
    if (id === undefined) {
      res.writeHead(202).end();
      return;
    }
    const reply = (value: object) => {
      res
        .writeHead(200, { "Content-Type": "application/json" })
        .end(JSON.stringify({ jsonrpc: "2.0", id, ...value }));
    };
    switch (method) {
      case "initialize":
        return reply({
          result: {
            protocolVersion: params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "bb", version: "1.0.0" },
          },
        });
      case "ping":
        return reply({ result: {} });
      case "tools/list":
        return reply(await answer(async () => ({ result: { tools: await endpoint.list() } })));
      case "tools/call": {
        const parsed = invocation.safeParse(params);
        if (!parsed.success)
          return reply({ error: { code: -32602, message: "Name a tool to call." } });
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        return reply(await answer(() => endpoint.call(parsed.data, gone.signal)));
      }
      default:
        return reply({ error: { code: -32601, message: "Method not found" } });
    }
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 5000 }, (req, res) => {
    const run = pool && !endpoints.has(req.url ?? "") ? pool.handle : handle;
    void run(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400).end();
      else res.destroy();
    });
  });
  server.maxConnections = 32;
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address && typeof address !== "string") resolve(address.port);
      else reject(new Error("Cannot open the local BB tools endpoint."));
    });
  });
  pool?.connect(port);
  return {
    config: (path: string) => ({
      type: "http",
      url: `http://127.0.0.1:${port}${path}`,
      headers: { Authorization: token },
    }),
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

type Cancel = {
  jsonrpc: "2.0";
  method: "notifications/cancelled";
  params: { requestId: string | number };
};

export function toolRelay(send: (request: BridgeToolCallRequest | Cancel) => void) {
  const owners = new Map<string | number, string>();
  const tracker = createPendingToolCallTracker({
    sendToolCall(request) {
      if (request.params.threadId) owners.set(request.id, request.params.threadId);
      send(request);
    },
  });
  function cancel(ctx: Context) {
    tracker.resolvePendingToolCalls(ctx, "Nanocode stopped waiting for the tool.");
    for (const [requestId, owner] of owners) {
      if (owner !== ctx.threadId) continue;
      owners.delete(requestId);
      send({
        jsonrpc: "2.0",
        method: BRIDGE_NOTIFICATION_METHODS.requestCancelled,
        params: { requestId },
      });
    }
  }

  function threadTools(ctx: Context): Endpoint {
    const tools = [...ctx.tools.values()].map(({ name, description, inputSchema }) => ({
      name,
      description,
      inputSchema,
    }));
    return {
      list: async () => tools,
      async call(tool) {
        if (!ctx.tools.has(tool.name))
          return { error: { code: -32602, message: "Tool unavailable for this thread." } };
        const result = await tracker.forwardToolCall({
          scope: ctx,
          threadId: ctx.threadId,
          providerThreadId: ctx.providerThreadId,
          toolName: tool.name,
          arguments: tool.arguments,
        });
        return { result: { content: blocks(result), isError: result.isError ?? false } };
      },
    };
  }

  return {
    response(value: unknown) {
      const reply = decodeBridgeJsonRpcResponse(value);
      if (reply && tracker.handleToolCallResponse(reply)) owners.delete(reply.id);
    },
    async prepare(
      ctx: Context,
      tempDir: string,
      nativeHome: string,
      access: LocalAccess,
      pool?: PoolClient,
    ) {
      const servers = new Map(Object.entries(await nativeServers(nativeHome)));
      const { connections } = ctx;
      for (const { name, ...server } of ctx.servers) {
        servers.set(name, server);
      }
      const endpoints = new Map<string, Endpoint>();
      if (ctx.tools.size) endpoints.set("/mcp", threadTools(ctx));
      if (connections)
        endpoints.set("/connections", {
          list: () => connections.list(access),
          call: (tool, signal) => connections.call(access, tool, signal),
        });
      const relay = endpoints.size || pool ? await listen(endpoints, pool) : undefined;
      if (relay && ctx.tools.size) servers.set("bb", relay.config("/mcp"));
      if (relay && connections) {
        let name = "bb_connections";
        while (servers.has(name)) name += "_";
        servers.set(name, relay.config("/connections"));
      }
      // Leave only a link in the durable store. The daemon owns tempDir
      // and removes the private configuration even if the bridge crashes.
      const config = join(tempDir, ctx.providerThreadId + ".json");
      const link = join(ctx.home, "mcp.json");
      const cleanup = async () => {
        relay?.close();
        cancel(ctx);
        await Promise.all([rm(config, { force: true }), rm(link, { force: true })]);
      };
      try {
        await rm(link, { force: true });
        if (servers.size) {
          await writeFile(config, JSON.stringify({ mcpServers: Object.fromEntries(servers) }), {
            mode: 0o600,
            flag: "wx",
          });
          await symlink(config, link);
        }
        return cleanup;
      } catch (error) {
        await cleanup();
        throw error;
      }
    },
  };
}
