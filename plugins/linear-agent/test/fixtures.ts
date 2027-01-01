import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach } from "vite-plus/test";
import type { readStatus } from "../src/server/cli.ts";
import { linearAgentPlugin } from "../src/server/server.ts";
import { openStore } from "../src/server/store.ts";
import { createProject } from "./fake-hookdeck-api.mjs";

/** Sentinels: none of these may ever appear in output or logs. */
export const SECRETS = {
  clientSecret: "SENTINEL-client-secret-7f3a",
  webhookSecret: "SENTINEL-webhook-secret-91c2",
  hookdeckApiKey: "SENTINEL-hookdeck-key-5d0e",
};

/** test/fake-hookdeck.mjs: prints `hookdeck listen` output and forwards deliveries. */
const FAKE_HOOKDECK = fileURLToPath(new URL("./fake-hookdeck.mjs", import.meta.url));

export const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
export const DAY_MS = 24 * 60 * 60_000;

export const realClock = {
  get now() {
    return Date.now();
  },
};

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function waitFor<T>(
  read: () => T | Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const until = Date.now() + timeoutMs;
  let value = await read();
  while (!done(value) && Date.now() < until) {
    await new Promise((resolve) => setTimeout(resolve, 15));
    value = await read();
  }
  if (!done(value)) throw new Error(`condition not met: ${JSON.stringify(value)?.slice(0, 2000)}`);
  return value;
}

/** Registers a LIFO cleanup stack drained in `afterEach`, returning it. */
export function registerCleanups() {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });
  return cleanups;
}

interface FetchCall {
  url: string;
  method?: string;
  /** Set when the caller aborted the request before it was answered. */
  aborted?: boolean;
  headers: Record<string, string>;
  form: Record<string, string> | null;
  json: unknown;
}

type Reply = { status?: number; body: unknown; headers?: Record<string, string> };

export const HOOKDECK_API = "https://api.hookdeck.com/2026-09-01";

/** Answers Hookdeck API requests; `createProject()` from fake-hookdeck-api.mjs is one. */
export interface HookdeckApi {
  handle(method: string, url: string, body: unknown): Reply | Promise<Reply>;
}

/**
 * A stand-in for Linear and the Hookdeck API: `token` answers the OAuth token
 * endpoint, `graphql` answers GraphQL, and `hookdeck` answers the Hookdeck API
 * (by default, an empty project). Each sees the parsed request.
 */
export function fakeLinear(handlers: {
  token?: (form: Record<string, string>) => Reply | Promise<Reply>;
  graphql?: (request: {
    query: string;
    token: string;
    variables: Record<string, unknown>;
  }) => Reply | Promise<Reply>;
  hookdeck?: HookdeckApi;
}) {
  const hookdeck = handlers.hookdeck ?? createProject();
  const calls: FetchCall[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const raw = String(init?.body ?? "");
    let reply: Reply;
    if (url === "https://api.linear.app/oauth/token") {
      const form = Object.fromEntries(new URLSearchParams(raw).entries());
      calls.push({ url, headers, form, json: null });
      reply = handlers.token ? await handlers.token(form) : { status: 500, body: {} };
    } else if (url === "https://api.linear.app/graphql") {
      const json = JSON.parse(raw) as { query: string; variables?: Record<string, unknown> };
      calls.push({ url, headers, form: null, json });
      const token = (headers.authorization ?? "").replace(/^Bearer /, "");
      reply = handlers.graphql
        ? await handlers.graphql({ query: json.query, token, variables: json.variables ?? {} })
        : { status: 500, body: {} };
    } else if (url.startsWith(`${HOOKDECK_API}/`)) {
      const json: unknown = raw ? JSON.parse(raw) : null;
      const method = init?.method ?? "GET";
      const call: FetchCall = { url, method, headers, form: null, json };
      calls.push(call);
      // Like fetch, an aborted request rejects at once, whatever the server does.
      const signal = init?.signal;
      const aborted = new Promise<never>((_, reject) => {
        const fail = () => {
          call.aborted = true;
          reject(signal?.reason ?? new Error("aborted"));
        };
        if (signal?.aborted) fail();
        signal?.addEventListener("abort", fail, { once: true });
      });
      // An abort after the answer is nobody's error.
      aborted.catch(() => undefined);
      reply = await Promise.race([
        Promise.resolve(hookdeck.handle(method, url.slice(HOOKDECK_API.length), json)),
        aborted,
      ]);
    } else {
      calls.push({ url, method: init?.method ?? "GET", headers, form: null, json: null });
      throw new Error(`unexpected fetch ${url}`);
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls, tokenCalls: () => calls.filter((c) => c.form !== null) };
}

export const identityReply = {
  body: {
    data: {
      viewer: { id: "app-user-1", name: "bb" },
      organization: { id: "org-1", name: "Acme", urlKey: "acme" },
    },
  },
};

/**
 * SIGKILLs process group `pgid`. Refuses anything but a group id above 1:
 * `process.kill(-0)` would signal the test runner's own group, and -1 every
 * process the user owns.
 */
export function killGroup(pgid: number): void {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) {
    throw new Error(`refusing to signal process group ${pgid}`);
  }
  try {
    process.kill(-pgid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/**
 * Starts `fake-hookdeck.mjs listen` with `config` in a process group of its
 * own, as a crashed bb run would leave it, and returns that group's id. Hands
 * `cleanup` the group's kill only once spawn has produced an id above 1, so a
 * failed spawn registers nothing that could signal another group.
 */
export function spawnEarlierRun(
  config: string,
  cleanup: (dispose: () => Promise<void>) => void,
  command: string = process.execPath,
): number {
  const child = spawn(
    command,
    [FAKE_HOOKDECK, "listen", "1", "linear-agent", "x", "--hookdeck-config", config],
    { detached: true, stdio: "ignore" },
  );
  child.on("error", () => undefined);
  const pgid = child.pid;
  if (pgid === undefined || pgid <= 1)
    throw new Error(`the earlier run did not start (pid ${pgid})`);
  child.unref();
  cleanup(async () => killGroup(pgid));
  return pgid;
}

/** A port nothing listens on right now. */
export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

export async function loadPlugin(options: {
  fetch?: typeof globalThis.fetch;
  settings?: Record<string, string | number>;
  clock?: { now: number };
  /** What `bb.server.experimental_appUrl` serves (null by default). */
  appUrl?: string | null;
  /** Runs on the fake host before the plugin loads (and migrates): seed an older database. */
  beforeLoad?: (bb: ReturnType<typeof createFakePluginHost>["bb"]) => void;
  oauthRecheckMs?: number;
  sdk?: Parameters<typeof createFakePluginHost>[0] extends infer O
    ? O extends { sdk?: infer S }
      ? S
      : never
    : never;
}) {
  const clock = options.clock ?? { now: T0 };
  const { bb, harness } = createFakePluginHost({
    pluginId: "linear-agent",
    agentSkillIds: ["linear-issues"],
    ...(options.sdk ? { sdk: options.sdk } : {}),
    ...(options.appUrl === undefined ? {} : { appUrl: options.appUrl }),
    settings: {
      clientId: "client-123",
      clientSecret: SECRETS.clientSecret,
      webhookSecret: SECRETS.webhookSecret,
      hookdeckApiKey: SECRETS.hookdeckApiKey,
      hookdeckPath: FAKE_HOOKDECK,
      oauthRedirectBaseUrl: "https://bb.example.com",
      webhookPort: await freePort(),
      ...options.settings,
    },
  });
  // Counts the plugin's settings reads, so a test can tell what a request costs.
  let settingsReads = 0;
  const define = bb.settings.define.bind(bb.settings);
  bb.settings.define = ((descriptors: Parameters<typeof define>[0]) => {
    const handle = define(descriptors);
    return new Proxy(handle, {
      get(target, property) {
        if (property === "get") {
          return () => {
            settingsReads += 1;
            return target.get();
          };
        }
        const value: unknown = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }) as typeof define;
  options.beforeLoad?.(bb);
  await linearAgentPlugin({
    fetch: options.fetch ?? fakeLinear({}).fetch,
    now: () => clock.now,
    ...(options.oauthRecheckMs === undefined ? {} : { oauthRecheckMs: options.oauthRecheckMs }),
  })(bb);
  const store = openStore(bb.storage, () => clock.now);
  return { bb, harness, store, clock, settingsReads: () => settingsReads };
}

export function sign(body: string, secret = SECRETS.webhookSecret): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

export function agentSessionEvent(timestamp: number, overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    organizationId: "org-1",
    oauthClientId: "client-123",
    appUserId: "app-user-1",
    createdAt: new Date(timestamp).toISOString(),
    webhookTimestamp: timestamp,
    webhookId: "webhook-1",
    agentSession: { id: "session-1", issueId: "issue-1", status: "pending" },
    promptContext: "<issue>Fix the bug</issue>",
    ...overrides,
  });
}

/** Installs a workspace directly, as a finished OAuth callback would. */
export function seedInstall(
  store: ReturnType<typeof openStore>,
  tokens: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt: number;
    organizationId?: string;
    organizationName?: string;
    organizationUrlKey?: string;
  },
  now: number,
) {
  store.putInstallation(
    {
      organizationId: tokens.organizationId ?? "org-1",
      organizationName: tokens.organizationName ?? "Acme",
      organizationUrlKey: tokens.organizationUrlKey ?? "acme",
      appUserId: "app-user-1",
      appUserName: "bb",
      accessToken: tokens.accessToken ?? "access-0",
      refreshToken: tokens.refreshToken ?? "refresh-0",
      expiresAt: tokens.expiresAt,
      scope: "read,write,app:assignable,app:mentionable",
    },
    now,
  );
}

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;

export type PluginStatus = Awaited<ReturnType<typeof readStatus>>;

export async function readStatusJson(
  harness: Loaded["harness"],
  extraArgs: readonly string[] = [],
): Promise<PluginStatus> {
  return JSON.parse(
    (await harness.behavior.runCli(["status", "--json", ...extraArgs])).stdout,
  ) as PluginStatus;
}

/** The fake CLI's runs. A line still being appended has no newline yet; it is left for the next read. */
export function readHookdeckCalls(dir: string) {
  return existsSync(join(dir, "calls.jsonl"))
    ? readFileSync(join(dir, "calls.jsonl"), "utf8")
        .split("\n")
        .slice(0, -1)
        .map(
          (line) =>
            JSON.parse(line) as { argv: string[]; hasKey: boolean; envKeys: string[]; pid: number },
        )
    : [];
}

/**
 * Runs the listener and the tunnel (the fake CLI, answered by the fake
 * Hookdeck API in `fetch`) as bb does, and waits until the tunnel is
 * connected and the OAuth Source is either forwarded or failed. `cleanup` gets their stop. Returns the listener's port and the
 * CLI's directory, where `deliver-*.json` files queue requests for it.
 */
export async function connectTunnel(
  loaded: Loaded,
  cleanup: (dispose: () => Promise<void>) => void,
): Promise<{ port: number; dir: string }> {
  const services = ["webhook-listener", "hookdeck-tunnel"].map((name) =>
    loaded.harness.behavior.runService(name),
  );
  cleanup(async () => {
    for (const service of services) service.controller.abort();
    await Promise.allSettled(services.map((service) => service.done));
  });
  const shown = await waitFor(
    () => readStatusJson(loaded.harness),
    (s) =>
      s.hookdeck.state.state === "connected" &&
      s.listener.state === "listening" &&
      (s.oauth.listening || s.oauth.error !== null),
  );
  return {
    port: shown.listener.state === "listening" ? shown.listener.port : 0,
    dir: `${loaded.bb.storage.experimental_directory()}/hookdeck`,
  };
}

/** Linear's OAuth redirect as `hookdeck listen` forwards it: GET on the listener's path, query unchanged. */
export function oauthRedirect(port: number, query: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/linear/webhook?${query}`);
}
