import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { localPath, localSignature, signatureHeader } from "../shared/local-pool.ts";
import { instructionFiles } from "@bb-plugins/instructions";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  modelHeaders,
  poolPath,
  poolTicketEnv,
  poolUrlEnv,
  replyHeaders,
  routes,
  threadHeader,
  ticketHeader,
} from "../shared/pool.ts";

const poolRoute = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("unavailable") }),
  z.object({ kind: z.literal("routed"), baseUrl: z.url(), token: z.string().min(1) }),
]);

type Route = (typeof routes)[keyof typeof routes];

// Nanocode retries 5xx responses for minutes. A missing pool route needs a
// configuration change. Leave genuine upstream responses and retries intact.
function unavailable(message: string, status = 424) {
  return Response.json({ type: "error", error: { type: "api_error", message } }, { status });
}

// Bind the daemon's request to a single Nanocode thread on the machine
// identified by BB. The bridge keeps this proof out of child environments.
// A reload invalidates all proofs. Every new turn gets a fresh expiry.
function permits(bb: BbPluginApi) {
  // A co-located bridge can prove it shares this plugin's private directory.
  // Never contribute this key to a thread or send it through the CLI.
  const id = randomBytes(16).toString("hex");
  const localKey = randomBytes(32);
  let file: string | undefined;
  bb.onDispose(() => {
    if (file) rmSync(file, { force: true });
  });
  const key = randomBytes(32);
  const sign = (host: string, thread: string, until: string) =>
    createHmac("sha256", key)
      .update(JSON.stringify([host, thread, until]))
      .digest("base64url");
  return {
    issue(host: string, thread: string) {
      const until = String(Date.now() + 24 * 60 * 60 * 1000);
      if (!file) {
        const path = join(bb.storage.experimental_directory(), "pool-" + id);
        writeFileSync(path, localKey, { mode: 0o600, flag: "wx" });
        file = path;
      }
      return [id, host, until, sign(host, thread, until)].join(".");
    },
    localHost(path: string, headers: Headers) {
      const ticket = headers.get(ticketHeader);
      const thread = headers.get(threadHeader);
      const signature = headers.get(signatureHeader);
      if (!ticket || !thread || signature?.length !== 64) return null;
      const expected = localSignature(localKey, path, ticket, thread);
      const actual = Buffer.from(signature);
      return actual.length === 64 && timingSafeEqual(Buffer.from(expected), actual)
        ? (ticket.split(".")[1] ?? null)
        : null;
    },
    valid(host: string | null, headers: Headers) {
      const thread = headers.get(threadHeader);
      const value = headers.get(ticketHeader);
      if (!host || !thread || !value) return false;
      const [, , until, signature] = value.split(".");
      if (!until || !signature || Number(until) <= Date.now()) return false;
      const expected = Buffer.from([id, host, until, sign(host, thread, until)].join("."));
      const received = Buffer.from(value);
      return received.length === expected.length && timingSafeEqual(received, expected);
    },
  };
}

async function resolveRoute(bb: BbPluginApi, route: Route, signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(5000);
  const target = await bb.sdk.plugins.callRpc({
    pluginId: "account-pool",
    method: "account-pool.v1.route",
    input: { api: route.api },
    outputSchema: poolRoute,
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
  if (
    target.kind === "routed" &&
    new URL(target.baseUrl).origin !== new URL(bb.server.loopbackBaseUrl).origin
  )
    return { kind: "invalid" } as const;
  return target;
}

async function forward(bb: BbPluginApi, request: Request, route: Route) {
  const target = await resolveRoute(bb, route, request.signal);
  if (target.kind === "unavailable")
    return unavailable(
      "Account Pooler has no available route for this model. Check bb pool status.",
    );
  // The hub's plugin token never leaves this BB server.
  if (target.kind === "invalid")
    return unavailable("Account Pooler returned an unexpected server.");
  const headers = modelHeaders(request.headers);
  headers.set("authorization", "Bearer " + target.token);
  const init = {
    method: "POST",
    headers,
    body: request.body,
    duplex: "half",
    redirect: "error",
    signal: AbortSignal.any([request.signal, AbortSignal.timeout(30 * 60 * 1000)]),
  } as const;
  const upstream = await fetch(target.baseUrl.replace(/\/$/, "") + route.upstream, init);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: replyHeaders(upstream.headers),
  });
}

export function registerPool(bb: BbPluginApi) {
  const settings = bb.settings.define({
    accountPool: {
      type: "boolean",
      label: "Use Account Pooler",
      default: false,
      description:
        "Route Codex and Claude through BB’s Account Pooler. If the pool is unavailable, the turn stops. Gemini uses its existing connection.",
    },
  });
  const proof = permits(bb);
  // A status check resolves the same two routes as a turn. Expose only
  // availability, never the response object or the hub credentials.
  async function status(signal?: AbortSignal) {
    if (!(await settings.get()).accountPool) return { enabled: false, claude: "off", codex: "off" };
    const check = async (route: Route) => {
      try {
        const target = await resolveRoute(bb, route, signal);
        return target.kind === "routed" ? "available" : target.kind;
      } catch {
        return "unreachable";
      }
    };
    const [claude, codex] = await Promise.all([check(routes.claude), check(routes.codex)]);
    return { enabled: true, claude, codex };
  }
  const help = instructionFiles(import.meta.url);
  bb.cli.register(
    defineCli({
      name: "nanocode",
      summary: help.read("commands/nanocode"),
      commands: {
        pool: cliCommand({
          summary: help.read("commands/pool"),
          options: { json: { type: "boolean", description: help.read("commands/json") } },
          async run({ options }, ctx) {
            const state = await status(ctx.signal);
            const output = options.json
              ? JSON.stringify(state)
              : "Claude  " + state.claude + "\nCodex   " + state.codex;
            return { exitCode: 0, stdout: output + "\n" };
          },
        }),
      },
    }),
  );
  bb.providers.experimental_contributeEnvHealth("nanocode", async () => {
    const state = await status();
    return state.claude === "available" && state.codex === "available"
      ? {
          label: "Account Pooler",
          statusMessage:
            "Codex and Claude use BB’s Account Pooler. Gemini uses its own connection.",
        }
      : null;
  });
  bb.providers.experimental_contributeEnv("nanocode", async ({ hostId, threadId }) => {
    if (!threadId || !(await settings.get()).accountPool) return [];
    return [
      {
        name: poolUrlEnv,
        value: { serverPath: poolPath },
        reason: "Send Nanocode model requests to BB’s Account Pooler",
      },
      {
        name: poolTicketEnv,
        value: proof.issue(hostId, threadId),
        reason: "Authorize this Nanocode thread on its checkout machine",
      },
    ];
  });
  for (const route of Object.values(routes)) {
    const handle = async (request: Request, host: string | null) => {
      if (request.headers.has("origin") || !proof.valid(host, request.headers))
        return unavailable("Account Pooler requires a current Nanocode thread.", 403);
      if (!(await settings.get()).accountPool)
        return unavailable("Account Pooler is disabled for Nanocode.");
      try {
        return await forward(bb, request, route);
      } catch {
        return unavailable("Cannot reach BB’s Account Pooler. Check the plugin and retry.");
      }
    };
    bb.http.route(
      "POST",
      route.path,
      (context) => {
        const caller = bb.http.experimental_caller(context);
        return handle(
          context.req.raw,
          caller.kind === "owner"
            ? caller.serverHostId
            : caller.kind === "machine"
              ? caller.hostId
              : null,
        );
      },
      { auth: "local" },
    );
    // The same-machine BB_SERVER_URL has no machine proxy to sign requests.
    // Authenticate this webhook with both a local signature and a thread grant.
    bb.http.route(
      "POST",
      localPath + route.path,
      (context) => {
        const request = context.req.raw;
        return handle(request, proof.localHost(route.path, request.headers));
      },
      { auth: "none" },
    );
  }
}
