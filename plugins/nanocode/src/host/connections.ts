import { setTimeout as wait } from "node:timers/promises";
import type { BridgeMcpServer } from "@get-bb/plugin-sdk/provider-bridge";
import { z } from "zod";
import { localAccessEnv, type LocalAccess } from "./cli.ts";

// The tools of the user's MCP connections, from bb's MCP gateway. The gateway
// waits up to 30 s for a connection that hangs, once to initialize and once for
// each page of tools. Nanocode waits for every server before its first tool
// search, so the bridge answers in the gateway's place: it bounds the wait for
// the list, then serves the last one while the gateway finishes.
const protocol = "2026-07-28";

const message = z
  .object({
    result: z.record(z.string(), z.unknown()).optional(),
    error: z.looseObject({ code: z.number(), message: z.string() }).optional(),
  })
  .refine(({ result, error }) => result || error);
const page = z.object({
  tools: z.array(z.looseObject({ name: z.string() })),
  nextCursor: z.string().optional(),
});
type Tools = z.infer<typeof page>["tools"];

// bb sends its access key by reference, for an agent to look up in its
// environment. Look it up here, for bb's own address only.
function headersFor({ url, headers }: BridgeMcpServer, { token, serverUrl }: LocalAccess) {
  const { Authorization } = headers;
  const local = token && serverUrl && url.startsWith(serverUrl + "/");
  return local && Authorization === "Bearer ${" + localAccessEnv + "}"
    ? { ...headers, Authorization: "Bearer " + token }
    : headers;
}

// After one late list, wait only long enough to notice that the gateway is well again.
export function connections(server: BridgeMcpServer, limits = { first: 5000, late: 250 }) {
  const closed = new AbortController();
  let known: Tools | undefined;
  let refresh: Promise<Tools> | undefined;
  let late = false;

  async function ask(access: LocalAccess, method: string, params: object, signal: AbortSignal) {
    const reply = await fetch(server.url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([closed.signal, signal]),
      headers: {
        ...headersFor(server, access),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": protocol,
        "mcp-method": method,
        ...("name" in params && typeof params.name === "string" ? { "mcp-name": params.name } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocol,
            "io.modelcontextprotocol/clientInfo": { name: "bb-nanocode", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    const text = await reply.text();
    // After a second, the gateway sends comments until its one message is ready.
    const data = reply.headers.get("content-type")?.startsWith("text/event-stream")
      ? text.replace(/^(?!data:).*$/gm, "").replace(/^data:/gm, "")
      : text;
    try {
      return message.parse(JSON.parse(data));
    } catch {
      throw new Error(`bb's MCP gateway gave no answer (HTTP ${reply.status}).`);
    }
  }

  async function read(access: LocalAccess) {
    const started = performance.now();
    const tools: Tools = [];
    try {
      let cursor: string | undefined;
      do {
        const signal = AbortSignal.timeout(45_000);
        const { result, error } = await ask(access, "tools/list", cursor ? { cursor } : {}, signal);
        if (error) throw new Error(error.message);
        const next = page.parse(result);
        tools.push(...next.tools);
        cursor = next.nextCursor;
      } while (cursor);
      known = tools;
      return tools;
    } finally {
      late = performance.now() - started > limits.first;
      refresh = undefined;
    }
  }

  return {
    async list(access: LocalAccess) {
      refresh ??= read(access);
      // The gateway may fail after this search has stopped waiting for it.
      refresh.catch(() => {});
      const limit = wait(late ? limits.late : limits.first, undefined, { ref: false });
      try {
        const tools = await Promise.race([refresh, limit]);
        late ||= !tools;
        return tools ?? known ?? [];
      } catch (error) {
        if (known) return known;
        throw error;
      }
    },
    call: (access: LocalAccess, params: object, signal: AbortSignal) =>
      ask(access, "tools/call", params, signal),
    close() {
      closed.abort();
    },
  };
}

export type Connections = ReturnType<typeof connections>;

// The gateway names its server bb, like this bridge's own tools.
export function splitGateway(servers: BridgeMcpServer[] = []) {
  const gateway = servers.find(({ name }) => name === "bb");
  return {
    servers: servers.filter((server) => server !== gateway),
    connections: gateway && connections(gateway),
  };
}
