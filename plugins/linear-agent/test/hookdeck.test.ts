import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { readLine, stripQueries, type TunnelStatus } from "../src/server/hookdeck.ts";
import { replayMissed } from "../src/server/hookdeck-replay.ts";
import { createProject } from "./fake-hookdeck-api.mjs";
import {
  agentSessionEvent,
  fakeLinear,
  freePort,
  loadPlugin,
  type PluginStatus as Status,
  readHookdeckCalls as calls,
  readStatusJson as status,
  realClock,
  registerCleanups,
  sign,
  spawnEarlierRun,
  waitFor,
} from "./fixtures.ts";

const disposers = registerCleanups();

/**
 * Loads the plugin on the real clock and runs both services, as bb does.
 * `before` runs first with the CLI's directory, to leave markers for the fake.
 */
async function running(
  settings: Record<string, string | number> = {},
  options: { fetch?: typeof globalThis.fetch; before?: (dir: string) => void } = {},
) {
  const loaded = await loadPlugin({ settings, clock: realClock, fetch: options.fetch });
  const dir = join(loaded.bb.storage.experimental_directory(), "hookdeck");
  mkdirSync(dir, { recursive: true });
  options.before?.(dir);
  const services = ["webhook-listener", "hookdeck-tunnel"].map((name) =>
    loaded.harness.behavior.runService(name),
  );
  disposers.push(async () => {
    for (const service of services) service.controller.abort();
    await Promise.allSettled(services.map((service) => service.done));
    await loaded.harness.lifecycle.dispose();
  });
  return { ...loaded, dir, services };
}

const connected = (s: Status) => s.hookdeck.state.state === "connected";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Polls until `pid` has exited; a killed process can take a moment to be reaped. */
const gone = (pid: number) =>
  waitFor(
    async () => alive(pid),
    (running) => !running,
  );

/**
 * Leaves an earlier run behind, as a crashed bb would: a fake CLI in its own
 * process group and its record in listen.pid (`record` overrides the record's
 * text). Waits until the CLI runs with its config, as it would by the time bb
 * restarts. Its group is killed after the test.
 */
function seedEarlierRun(dir: string, record?: (pgid: number, config: string) => string) {
  const config = join(dir, "earlier.toml");
  const pgid = spawnEarlierRun(config, (dispose) => disposers.push(dispose));
  writeFileSync(
    join(dir, "listen.pid"),
    record ? record(pgid, config) : JSON.stringify({ pgid, config }),
  );
  let native = 0;
  for (let i = 0; i < 400 && native === 0; i += 1) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    native = calls(dir)[0]?.pid ?? 0;
  }
  if (native === 0) throw new Error("the earlier run never started");
  return { pgid, native };
}

describe("hookdeck listen tunnel", () => {
  test("an event Hookdeck forwards lands in the log with its Hookdeck event id", async () => {
    const { harness, dir, store } = await running();
    await waitFor(() => status(harness), connected);
    const body = agentSessionEvent(Date.now());
    writeFileSync(
      join(dir, "deliver-1.json"),
      JSON.stringify({
        body,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "linear-delivery": "delivery-via-hookdeck",
          "linear-signature": sign(body),
          "linear-event": "AgentSessionEvent",
        },
      }),
    );
    const shown = await waitFor(
      () => status(harness),
      (s) => s.events.total === 1 && s.hookdeck.lastForward !== null,
    );
    expect(shown.events.recent[0]).toMatchObject({
      type: "AgentSessionEvent",
      action: "created",
      hookdeckEventId: "evt_fake1",
      hookdeckAttempt: 1,
    });
    expect(shown.events.recent[0]?.latencyMs).toBeGreaterThanOrEqual(0);
    expect(shown.hookdeck.lastForward?.status).toBe(200);
    expect(store.eventCount()).toBe(1);
  });

  test("a rejected key shows the CLI's error and backs off", async () => {
    const { harness, dir } = await running({ hookdeckApiKey: "fake-rejected-key" });
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "exited",
    );
    expect(shown.hookdeck.lastError).toContain("API key is invalid or expired");
    expect(shown.hookdeck.state).toMatchObject({ code: 1 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The first retry waits 2 s, so nothing has run again yet.
    expect(calls(dir)).toHaveLength(1);
  });

  const refused = async (seed: Parameters<typeof createProject>[0], connection: string) => {
    const hookdeck = fakeLinear({ hookdeck: createProject(seed) });
    const loaded = await running({ hookdeckConnection: connection }, { fetch: hookdeck.fetch });
    const shown = await waitFor(
      () => status(loaded.harness),
      (s) => s.hookdeck.state.state === "setup-failed",
    );
    // Nothing is written, so nothing of the user's is retargeted, and no CLI starts.
    expect(hookdeck.calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(calls(loaded.dir)).toEqual([]);
    expect(shown.hookdeck.sourceUrl).toBeNull();
    expect((await loaded.harness.behavior.runCli(["status"])).stdout).toContain("SETUP FAILED");
    return shown.hookdeck.lastError;
  };

  test("a destination of the same name that is not the CLI path is reported, not changed", async () => {
    const error = await refused(
      { destinations: [{ name: "bb-linear-agent", type: "HTTP", config: { url: "https://x" } }] },
      "",
    );
    expect(error).toContain("destination name bb-linear-agent sends to HTTP destination");
  });
});

describe("configuration changes and earlier runs", () => {
  test(
    "an earlier run is stopped at start even while the listener cannot bind",
    { timeout: 15_000 },
    async () => {
      const busy = createServer();
      const port = await freePort();
      await new Promise<void>((resolve) => busy.listen(port, "127.0.0.1", resolve));
      disposers.push(() => new Promise<void>((resolve) => busy.close(() => resolve())));
      let orphan = { pgid: 0, native: 0 };
      const { harness } = await running(
        { webhookPort: port },
        { before: (d) => (orphan = seedEarlierRun(d)) },
      );
      await gone(orphan.pgid);
      await waitFor(
        () => status(harness),
        (s) => s.listener.state === "failed" && s.hookdeck.state.state === "waiting-for-listener",
      );
    },
  );
});

describe("hookdeck listen output", () => {
  const base: TunnelStatus = {
    state: { state: "starting", pid: 7, since: 0 },
    sourceUrl: null,
    oauthSourceUrl: null,
    oauthError: null,
    oauthConnectionId: null,
    oauthBoundConnectionId: null,
    oauthListening: false,
    connection: null,
    lastError: null,
    lastForward: null,
    restarts: 0,
  };

  test("reads the lines hookdeck-cli a02b386 prints in compact mode", () => {
    // Source URLs come from Hookdeck's API: the CLI prints one per Source.
    let s = readLine(base, "│  Requests to → https://hkdk.events/abc123", 1);
    expect(s).toEqual(base);
    s = readLine(s, "\u001b[2mConnected. Waiting for events...\u001b[0m", 2);
    expect(s.state).toEqual({ state: "connected", pid: 7, since: 2 });
    s = readLine(
      s,
      "12:00:01 [200] POST http://localhost:38950/linear/webhook (14ms) → https://dashboard.hookdeck.com/events/evt_1",
      3,
    );
    expect(s.lastForward).toEqual({ at: 3, status: 200, ms: 14 });
    s = readLine(s, "Connection lost, reconnecting...", 4);
    expect(s.state.state).toBe("reconnecting");
    s = readLine(s, "ERROR: error while starting a new session", 5);
    expect(s.lastError).toBe("error while starting a new session");
  });

  test("query strings are removed from every URL in a line", () => {
    expect(
      stripQueries(
        "12:00:01 [200] GET http://localhost:1/linear/webhook?code=abc&state=xyz (5ms) → https://inspect.hookdeck.com/?event_id=evt_1",
      ),
    ).toBe(
      "12:00:01 [200] GET http://localhost:1/linear/webhook?[query-removed] (5ms) → https://inspect.hookdeck.com/?[query-removed]",
    );
    expect(
      stripQueries(
        '[ERROR] Failed to GET: GET "http://localhost:1/linear/webhook?code=abc": refused',
      ),
    ).toBe(
      '[ERROR] Failed to GET: GET "http://localhost:1/linear/webhook?[query-removed]": refused',
    );
    const forward = readLine(
      base,
      stripQueries("12:00:01 [200] GET http://localhost:1/linear/webhook?code=a (5ms) → x"),
      9,
    );
    expect(forward.lastForward).toEqual({ at: 9, status: 200, ms: 5 });
  });

  test("an unrecognised line changes nothing", () => {
    expect(
      readLine(base, "💡 View dashboard to inspect, retry & bookmark events: https://x", 1),
    ).toBe(base);
    expect(readLine(base, "Listening on 1 source • 1 connection", 1)).toBe(base);
  });
});

describe("replaying deliveries Hookdeck dropped while the CLI was away", () => {
  function ourProject() {
    const project = createProject({
      destinations: [{ name: "bb-linear-agent", type: "CLI", config: { path: "/linear/webhook" } }],
      connections: [
        { name: "bb-linear-agent", source: "linear-agent", destination: "bb-linear-agent" },
      ],
    });
    const missed = [{ webhook_id: project.connections[0]!.id, cause: "CLI_DISCONNECTED" }];
    return { project, sourceId: project.sources[0]!.id, missed };
  }
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

  test("a sweep that stops at its page cap continues until the backlog is done", async () => {
    const { project, sourceId, missed } = ourProject();
    // 1,000 delivered requests fill one sweep; the missed one is the 1,001st.
    for (let i = 0; i < 1000; i += 1) {
      project.requests.push({
        id: `req_ok_${i}`,
        source_id: sourceId,
        ingested_at: new Date(Date.now() - 3 * 60 * 60_000 + i * 1000).toISOString(),
        ignored: [],
      });
    }
    project.requests.push({
      id: "req_late",
      source_id: sourceId,
      ingested_at: minutesAgo(30),
      ignored: missed,
    });
    const api = fakeLinear({ hookdeck: project });
    await running({}, { fetch: api.fetch });
    await waitFor(
      async () => project.retries.map((r) => r.requestId),
      (ids) => ids.includes("req_late"),
    );
    expect(project.retries).toHaveLength(1);
  });

  test("finding 8: a retry Hookdeck answers without an event for our connection is tried again", async () => {
    const { project, sourceId, missed } = ourProject();
    project.requests.push({
      id: "req_missed",
      source_id: sourceId,
      ingested_at: minutesAgo(30),
      ignored: missed,
    });
    // The first retry creates no event (the CLI dropped again as it was sent).
    project.retryAnswers.push({ request: { id: "req_missed" }, events: null });
    const api = fakeLinear({ hookdeck: project });
    const { harness } = await running({}, { fetch: api.fetch });
    await waitFor(
      () => status(harness),
      (s) => connected(s) && s.replay !== null,
    );
    expect(project.retries).toHaveLength(1);
    // The next connect sweeps again: the unconfirmed request is retried, this time for good.
    await harness.behavior.setSettings({ hookdeckApiKey: "SENTINEL-second-hookdeck-key" });
    await waitFor(
      async () => project.retries.length,
      (n) => n === 2,
    );
    expect(project.retries.every((r) => r.requestId === "req_missed")).toBe(true);
  });

  async function replayStore() {
    const loaded = await loadPlugin({});
    disposers.push(() => loaded.harness.lifecycle.dispose());
    return loaded.store;
  }

  test("r3b finding 3: a request Hookdeck fails is retried later, and the next one is not held up", async () => {
    const store = await replayStore();
    let clock = Date.now();
    const at = clock;
    store.recordReplay("a", "gave-up", 3, null, at - 2_000);
    store.recordReplay("b", "gave-up", 3, null, at - 1_000);
    let failing = true;
    const retried: string[] = [];
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (failing && url.includes("/a/ignored_events")) return new Response(null, { status: 500 });
      if (url.includes("ignored_events")) {
        return Response.json({ models: [{ webhook_id: "c", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/retry")) {
        retried.push(url.includes("/a/") ? "a" : "b");
        return Response.json({ events: [{ webhook_id: "c" }] });
      }
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const deps = { store, now: () => clock, fetch, horizonMs: 604_800_000 };
    const target = { sourceId: "s", connectionId: "c", apiKey: "test", connectedAt: at };
    const first = await replayMissed(deps, target, new AbortController().signal);
    expect(first.error).toBeNull();
    expect(retried).toEqual(["b"]);
    expect(first.revisitAt).not.toBeNull();
    failing = false;
    clock = Math.max(clock, first.revisitAt!);
    await replayMissed(deps, target, new AbortController().signal);
    expect(retried).toEqual(["b", "a"]);
    expect(store.replayRecord("a")?.outcome).toBe("retried");
  });
});
