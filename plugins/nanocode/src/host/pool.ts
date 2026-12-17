import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localPath, localSignature, signatureHeader } from "../shared/local-pool.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { BridgeExecutionOptions } from "@get-bb/plugin-sdk/provider-bridge";
import { fallbackModels } from "../shared/models.ts";
import {
  familyFor,
  modelHeaders,
  poolPath,
  poolTicketEnv,
  poolUrlEnv,
  replyHeaders,
  routes,
  threadHeader,
  ticketHeader,
} from "../shared/pool.ts";

export interface PoolClient {
  connect(port: number): void;
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

// BB stores bridge-data and server files under the same plugin directory
// only on the server machine. Enrolled machines use BB's authenticated proxy.
function localSigningKey(dataDir: string | undefined, ticket: string) {
  const id = ticket.split(".")[0];
  if (!dataDir || !id || !/^[a-f0-9]{32}$/.test(id)) return;
  try {
    return readFileSync(join(dataDir, "..", "files", "pool-" + id));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return;
  }
}

function protocolHeaders(req: IncomingMessage) {
  const incoming = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") incoming.set(name, value);
  }
  return modelHeaders(incoming);
}

interface Turn {
  dataDir?: string;
  options: BridgeExecutionOptions;
  model: string;
  threadId: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
}

function listModels(model: string) {
  const ids = new Set(fallbackModels.map((m) => m.id).filter((id) => familyFor(id) === "codex"));
  if (familyFor(model) === "codex") ids.add(model);
  return JSON.stringify({
    object: "list",
    data: Array.from(ids, (id) => ({ id, object: "model" })),
  });
}

// The host proxy may replace Authorization to authenticate an enrolled
// machine. Send the thread proof separately and give the CLI only a local,
// single-run key. This listener lives exactly as long as the MCP listener.
export function poolClient({
  options,
  dataDir,
  model,
  env,
  threadId,
  signal,
}: Turn): PoolClient | undefined {
  if (!familyFor(model) || options.providerOptions?.accountPool !== true) return;
  const base = options.envVars?.[poolUrlEnv];
  const ticket = options.envVars?.[poolTicketEnv];
  const url = base && URL.canParse(base) ? new URL(base) : null;
  if (
    !ticket ||
    !url ||
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(poolPath)
  )
    throw new Error("Missing the BB Account Pooler route. Check the machine connection and retry.");
  const localKey = localSigningKey(dataDir, ticket);
  const endpointBase = url.href + (localKey ? localPath : "");
  const key = randomBytes(32).toString("hex");
  return {
    connect(port) {
      const endpoint = "http://127.0.0.1:" + port + "/v1";
      // Configure both families. A delegated task may select the other
      // harness, where standard provider variables take precedence.
      delete env.OPENAI_BASE_URL;
      delete env.OPENAI_API_KEY;
      delete env.ANTHROPIC_BASE_URL;
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      delete env.NANOCODE_ANTHROPIC_AUTH_TOKEN;
      delete env.CLAUDE_CODE_USE_VERTEX;
      env.NANOCODE_OPENAI_BASE_URL = endpoint;
      env.NANOCODE_OPENAI_API_KEY = key;
      env.NANOCODE_MODELS_URL = endpoint + "/models";
      env.NANOCODE_ANTHROPIC_BASE_URL = endpoint;
      env.NANOCODE_ANTHROPIC_API_KEY = key;
    },
    async handle(req, res) {
      const path = req.url?.split("?")[0];
      const route = path === routes.claude.path ? routes.claude : routes.codex;
      const authorized =
        route === routes.codex
          ? req.headers.authorization === "Bearer " + key
          : req.headers["x-api-key"] === key;
      if (!authorized || req.headers.origin !== undefined) {
        res.writeHead(403).end();
        return;
      }
      // With a custom Responses endpoint Nanocode looks up the selected
      // model again before exec. BB already resolved it from the CLI catalog.
      if (req.method === "GET" && path === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" }).end(listModels(model));
        return;
      }
      if (req.method !== "POST" || path !== route.path) {
        res.writeHead(404).end();
        return;
      }
      const closed = new AbortController();
      res.once("close", () => closed.abort());
      const headers = protocolHeaders(req);
      headers.set(threadHeader, threadId);
      headers.set(ticketHeader, ticket);
      if (localKey)
        headers.set(signatureHeader, localSignature(localKey, route.path, ticket, threadId));
      const body = Readable.toWeb(req);
      if (!(body instanceof ReadableStream)) throw new Error("Invalid Nanocode request stream.");
      const init = {
        method: "POST",
        headers,
        body,
        duplex: "half",
        redirect: "error",
        signal: AbortSignal.any([closed.signal, signal, AbortSignal.timeout(30 * 60 * 1000)]),
      } as const;
      try {
        const reply = await fetch(endpointBase + route.path, init);
        res.writeHead(reply.status, Object.fromEntries(replyHeaders(reply.headers)));
        if (reply.body) await pipeline(reply.body, res);
        else res.end();
      } catch {
        if (res.headersSent || signal.aborted) res.destroy();
        else
          res
            .writeHead(503, { "content-type": "application/json" })
            .end(
              JSON.stringify({ error: { message: "Lost the connection to BB’s Account Pooler." } }),
            );
      }
    },
  };
}
