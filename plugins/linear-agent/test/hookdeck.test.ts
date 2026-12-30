import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, test } from "vite-plus/test";
import { readLine, stripQueries, type TunnelStatus } from "../src/server/hookdeck.ts";
import { replayMissed } from "../src/server/hookdeck-replay.ts";
import { settingsDescriptors } from "../src/server/settings.ts";
import { createProject } from "./fake-hookdeck-api.mjs";
import {
  agentSessionEvent,
  fakeLinear,
  freePort,
  HOOKDECK_API,
  killGroup,
  loadPlugin,
  type PluginStatus as Status,
  readHookdeckCalls as calls,
  readStatusJson as status,
  realClock,
  registerCleanups,
  SECRETS,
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

/** Writes a delivery for the fake CLI to forward. */
function queueDelivery(dir: string, name: string, delivery: string) {
  const body = agentSessionEvent(Date.now());
  writeFileSync(
    join(dir, `deliver-${name}.json`),
    JSON.stringify({
      body,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "linear-delivery": delivery,
        "linear-signature": sign(body),
        "linear-event": "AgentSessionEvent",
      },
    }),
  );
}

describe("hookdeck listen tunnel", () => {
  test("creates its own CLI connection and listens on it alone", async () => {
    const hookdeck = fakeLinear({});
    const { harness, dir } = await running({}, { fetch: hookdeck.fetch });
    const shown = await waitFor(
      () => status(harness),
      (s) => connected(s) && s.oauth.listening,
    );
    expect(shown.hookdeck).toMatchObject({
      source: "linear-agent",
      connection: "bb-linear-agent",
      sourceUrl: "https://hkdk.events/fake-linear-agent",
      lastError: null,
    });
    // It looks first, then creates the Source, connection and CLI destination it lacks.
    // The replay of missed deliveries that follows a connect has its own test.
    const api = hookdeck.calls.filter(
      (c) => c.url.startsWith(HOOKDECK_API) && !c.url.startsWith(`${HOOKDECK_API}/requests`),
    );
    // Then the same for the OAuth Source, whose connection reuses that destination (oauth.test.ts).
    expect(api.map((c) => `${c.method} ${c.url.slice(HOOKDECK_API.length)}`)).toEqual([
      "GET /sources?name=linear-agent",
      "GET /destinations?name=bb-linear-agent",
      "POST /connections",
      "GET /sources?name=linear-agent-oauth",
      "POST /connections",
    ]);
    expect(api[2]?.json).toEqual({
      name: "bb-linear-agent",
      source: { name: "linear-agent" },
      destination: { name: "bb-linear-agent", type: "CLI", config: { path: "/linear/webhook" } },
    });
    expect(api.every((c) => c.headers.authorization === `Bearer ${SECRETS.hookdeckApiKey}`)).toBe(
      true,
    );
    // The first run starts on the webhook Source at once; the next adds the OAuth Source.
    const call = calls(dir).at(-1);
    const port = shown.listener.state === "listening" ? shown.listener.port : 0;
    expect(call?.argv.slice(0, 4)).toEqual([
      "listen",
      String(port),
      "linear-agent,linear-agent-oauth",
      "bb-linear-agent",
    ]);
    // No --path: with it, the CLI may pick among or rewrite other CLI destinations.
    expect(call?.argv).not.toContain("--path");
    expect(call?.argv).toEqual(expect.arrayContaining(["--output", "compact"]));
    // The key reaches the CLI only through its environment.
    expect(call?.hasKey).toBe(true);
    expect(call?.argv.join(" ")).not.toContain(SECRETS.hookdeckApiKey);
    expect(call?.envKeys).not.toContain("BB_SERVER_URL");
    const text = (await harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain(
      "Hookdeck tunnel: connected (source linear-agent, connection bb-linear-agent)",
    );
    expect(text).toContain("Webhook URL (Hookdeck source): https://hkdk.events/fake-linear-agent");
  });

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

  test("no API key means no CLI is started", async () => {
    const { harness, dir } = await running({ hookdeckApiKey: "" });
    await waitFor(
      () => status(harness),
      (s) => s.listener.state === "listening",
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect((await status(harness)).hookdeck.state.state).toBe("not-configured");
    expect(calls(dir)).toEqual([]);
  });

  test("a missing CLI is reported, not crash-looped", async () => {
    const { harness } = await running({ hookdeckPath: "/nonexistent/hookdeck" });
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "not-installed",
    );
    expect(shown.hookdeck.state).toMatchObject({
      command: "/nonexistent/hookdeck",
      retryAt: expect.any(String),
    });
    expect((await harness.behavior.runCli(["status"])).stdout).toContain("CLI NOT FOUND");
  });

  test("a CLI that cannot run is reported, and the service still stops", async () => {
    const broken = join(
      mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hookdeck-broken-")),
      "hookdeck",
    );
    writeFileSync(broken, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    const { harness, services } = await running({ hookdeckPath: broken });
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "setup-failed",
    );
    expect(shown.hookdeck.lastError).toContain("could not read the Hookdeck CLI version");
    const started = Date.now();
    for (const service of services) service.controller.abort();
    await Promise.all(services.map((service) => service.done));
    expect(Date.now() - started).toBeLessThan(2_000);
    rmSync(dirname(broken), { recursive: true, force: true });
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

  test("a new API key restarts the CLI with a fresh config file", async () => {
    const { harness, dir } = await running();
    await waitFor(() => status(harness), connected);
    const before = readdirSync(dir).filter((name) => name.endsWith(".toml"));
    await harness.behavior.setSettings({ hookdeckApiKey: "SENTINEL-second-hookdeck-key" });
    await waitFor(
      async () => calls(dir).length,
      (n) => n === 2,
    );
    await waitFor(() => status(harness), connected);
    const [first, second] = calls(dir);
    const configOf = (argv: string[]) => argv[argv.indexOf("--hookdeck-config") + 1] ?? "";
    expect(configOf(second?.argv ?? [])).not.toBe(configOf(first?.argv ?? []));
    expect(before.every((name) => !configOf(second?.argv ?? []).endsWith(name))).toBe(true);
    // An unrelated setting does not restart it.
    await harness.behavior.setSettings({ clientId: "another-client" });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(calls(dir)).toHaveLength(2);
  });

  test("stopping the service stops the CLI", async () => {
    const { harness, dir, services } = await running();
    await waitFor(() => status(harness), connected);
    const pid = calls(dir)[0]?.pid ?? 0;
    for (const service of services) service.controller.abort();
    await Promise.all(services.map((service) => service.done));
    await gone(pid);
  });

  test("stopping an npm-installed CLI stops its launcher and the binary it started", async () => {
    const { harness, dir, services } = await running(
      {},
      { before: (d) => writeFileSync(join(d, "fake-launcher"), "") },
    );
    await waitFor(() => status(harness), connected);
    const launcher = Number(readFileSync(join(dir, "launcher.pid"), "utf8"));
    const native = calls(dir)[0]?.pid ?? 0;
    expect(native).not.toBe(launcher);
    expect([alive(launcher), alive(native)]).toEqual([true, true]);
    for (const service of services) service.controller.abort();
    await Promise.all(services.map((service) => service.done));
    await gone(launcher);
    await gone(native);
  });

  test("a CLI process group a crashed bb left behind is killed at start", async () => {
    let orphan = { pgid: 0, native: 0 };
    const { harness } = await running(
      {},
      {
        before: (dir) => {
          writeFileSync(join(dir, "fake-launcher"), "");
          orphan = seedEarlierRun(dir);
        },
      },
    );
    await gone(orphan.pgid);
    await gone(orphan.native);
    await waitFor(() => status(harness), connected);
  });

  test("a CLI older than v2.6.0 is refused before it runs", async () => {
    const { harness, dir } = await running(
      {},
      { before: (d) => writeFileSync(join(d, "fake-version"), "2.5.0") },
    );
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "setup-failed",
    );
    expect(shown.hookdeck.lastError).toBe("Hookdeck CLI 2.5.0 is too old; install v2.6.0 or later");
    expect(calls(dir)).toEqual([]);
  });

  test("a CLI that never prints its ready line shows connected once it forwards", async () => {
    const { harness, dir } = await running(
      {},
      { before: (d) => writeFileSync(join(d, "fake-quiet"), "") },
    );
    await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "starting" && calls(dir).length === 1,
    );
    queueDelivery(dir, "quiet", "delivery-quiet");
    await waitFor(() => status(harness), connected);
  });

  test("an existing connection that is already right is used without a write", async () => {
    const hookdeck = fakeLinear({
      hookdeck: createProject({
        sources: [
          { name: "linear-agent" },
          { name: "linear-agent-oauth", config: { allowed_http_methods: ["GET"] } },
        ],
        destinations: [{ name: "mine", type: "CLI", config: { path: "/linear/webhook" } }],
        connections: [
          { name: "mine", source: "linear-agent", destination: "mine" },
          { name: "mine", source: "linear-agent-oauth", destination: "mine" },
        ],
      }),
    });
    const { harness, dir } = await running(
      { hookdeckConnection: "mine" },
      { fetch: hookdeck.fetch },
    );
    await waitFor(
      () => status(harness),
      (s) => connected(s) && s.oauth.listening,
    );
    expect(hookdeck.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(calls(dir).at(-1)?.argv.slice(2, 4)).toEqual([
      "linear-agent,linear-agent-oauth",
      "mine",
    ]);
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

  test("an existing connection with another destination is reported, not changed", async () => {
    const error = await refused(
      {
        sources: [{ name: "linear-agent" }],
        destinations: [{ name: "my-api", type: "HTTP", config: { url: "https://example.com" } }],
        connections: [{ name: "production", source: "linear-agent", destination: "my-api" }],
      },
      "production",
    );
    expect(error).toBe(
      "Hookdeck connection production sends to HTTP destination my-api, not the CLI path /linear/webhook; set hookdeckConnection to a new name",
    );
  });

  test("a destination of the same name that is not the CLI path is reported, not changed", async () => {
    const error = await refused(
      { destinations: [{ name: "bb-linear-agent", type: "HTTP", config: { url: "https://x" } }] },
      "",
    );
    expect(error).toContain("destination name bb-linear-agent sends to HTTP destination");
  });

  test("a rejected Hookdeck API key is reported without the key", async () => {
    const hookdeck = fakeLinear({ hookdeck: { handle: () => ({ status: 401, body: {} }) } });
    const { harness, dir } = await running({}, { fetch: hookdeck.fetch });
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "setup-failed",
    );
    expect(shown.hookdeck.lastError).toBe("Hookdeck rejected the API key (HTTP 401)");
    expect(calls(dir)).toEqual([]);
  });

  test("while a new Source is set up, status shows neither the old run nor its URL", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const project = createProject();
    const hookdeck = fakeLinear({
      hookdeck: {
        handle: async (method, url, body) => {
          if (url.includes("other-source")) await gate;
          return project.handle(method, url, body);
        },
      },
    });
    const { harness } = await running({}, { fetch: hookdeck.fetch });
    await waitFor(() => status(harness), connected);
    await harness.behavior.setSettings({ hookdeckSource: "other-source" });
    const pending = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "setting-up",
    );
    expect(pending.hookdeck).toMatchObject({ source: "other-source", sourceUrl: null });
    release();
    const shown = await waitFor(
      () => status(harness),
      (s) => connected(s) && s.hookdeck.sourceUrl !== null,
    );
    expect(shown.hookdeck.sourceUrl).toBe("https://hkdk.events/fake-other-source");
  });

  test("switching Source drops the old Source's URL and the old run's late output", async () => {
    const { harness } = await running();
    await waitFor(
      () => status(harness),
      (s) => connected(s) && s.hookdeck.sourceUrl === "https://hkdk.events/fake-linear-agent",
    );
    await harness.behavior.setSettings({
      hookdeckSource: "other-source",
      hookdeckPath: "/nonexistent/hookdeck",
    });
    await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "not-installed",
    );
    // The stopped CLI prints a Source URL as it exits; give it time to arrive.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const shown = await status(harness);
    expect(shown.hookdeck).toMatchObject({
      source: "other-source",
      sourceUrl: null,
      lastForward: null,
    });
  });
});

describe("configuration changes and earlier runs", () => {
  test(
    "a change during setup aborts it, and nothing is created for the old configuration",
    { timeout: 15_000 },
    async () => {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => (release = resolve));
      const project = createProject();
      const hookdeck = fakeLinear({
        hookdeck: {
          handle: async (method, url, body) => {
            if (url.startsWith("/sources")) await gate;
            return project.handle(method, url, body);
          },
        },
      });
      const { harness, dir } = await running({}, { fetch: hookdeck.fetch });
      await waitFor(
        async () => hookdeck.calls.length,
        (n) => n === 1,
      );
      await harness.behavior.setSettings({ hookdeckApiKey: "" });
      await waitFor(
        () => status(harness),
        (s) => s.hookdeck.state.state === "not-configured",
      );
      release();
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(hookdeck.calls.map((c) => [c.method, c.aborted ?? false])).toEqual([["GET", true]]);
      expect(project.connections).toEqual([]);
      expect(calls(dir)).toEqual([]);
    },
  );

  test(
    "the Hookdeck key is sent only to Hookdeck's API, whatever the settings say",
    { timeout: 15_000 },
    async () => {
      const hookdeck = fakeLinear({});
      // A URL setting existed in round 1; a stored value must not redirect the key.
      const { harness } = await running(
        { hookdeckApiUrl: "https://attacker.example" },
        { fetch: hookdeck.fetch },
      );
      await waitFor(() => status(harness), connected);
      expect(hookdeck.calls.length).toBeGreaterThan(0);
      for (const call of hookdeck.calls)
        expect(call.url).toMatch(/^https:\/\/api\.hookdeck\.com\//);
      expect(Object.keys(settingsDescriptors)).not.toContain("hookdeckApiUrl");
    },
  );

  test("a lifecycle that dies fails the service instead of freezing the status", async () => {
    let locked = "";
    disposers.push(async () => {
      // The harness may have removed the directory already.
      if (locked && existsSync(locked)) chmodSync(locked, 0o700);
    });
    const { services } = await running(
      {},
      {
        before: (d) => {
          // configFor cannot create the CLI's HOME, so the run throws.
          chmodSync(d, 0o500);
          locked = d;
        },
      },
    );
    // It fails with the fixture's error: not a hang, and not a clean stop.
    await expect(services[1]?.done).rejects.toThrow(/EACCES/);
  });

  test(
    "an earlier run is stopped at start even with no Hookdeck key",
    { timeout: 15_000 },
    async () => {
      let orphan = { pgid: 0, native: 0 };
      const { harness, dir } = await running(
        { hookdeckApiKey: "" },
        { before: (d) => (orphan = seedEarlierRun(d)) },
      );
      await gone(orphan.pgid);
      await waitFor(
        async () => existsSync(join(dir, "listen.pid")),
        (exists) => !exists,
      );
      await waitFor(
        () => status(harness),
        (s) => s.hookdeck.state.state === "not-configured",
      );
    },
  );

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

  test(
    "an unreadable record blocks the CLI, shows in status, and is kept until someone clears it",
    { timeout: 15_000 },
    async () => {
      let orphan = { pgid: 0, native: 0 };
      // What a write cut short by a crash leaves.
      const truncated = (pgid: number) => `{"pgid":${pgid},"con`;
      const { harness, dir } = await running(
        {},
        { before: (d) => (orphan = seedEarlierRun(d, truncated)) },
      );
      const shown = await waitFor(
        () => status(harness),
        (s) => s.hookdeck.state.state === "setup-failed",
      );
      expect(shown.hookdeck.lastError).toContain("is unreadable");
      expect(readFileSync(join(dir, "listen.pid"), "utf8")).toBe(truncated(orphan.pgid));
      expect(alive(orphan.native)).toBe(true);
      expect(calls(dir).map((call) => call.pid)).toEqual([orphan.native]);

      // Once the earlier CLI is stopped and the record deleted, the retry starts one.
      killGroup(orphan.pgid);
      rmSync(join(dir, "listen.pid"));
      await waitFor(() => status(harness), connected);
      // The new record was renamed into place whole.
      const record = JSON.parse(readFileSync(join(dir, "listen.pid"), "utf8")) as { pgid: number };
      expect(record.pgid).toBe(calls(dir).at(-1)?.pid);
      expect(existsSync(join(dir, "listen.pid.tmp"))).toBe(false);
    },
  );

  test("a test's earlier run that fails to spawn registers no cleanup, and groups 0 and 1 are never signalled", () => {
    const registered: Array<() => Promise<void>> = [];
    const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "earlier-"));
    expect(() =>
      spawnEarlierRun(
        join(scratch, "x.toml"),
        (dispose) => registered.push(dispose),
        "/nonexistent/node",
      ),
    ).toThrow("did not start");
    expect(registered).toEqual([]);
    for (const pgid of [0, 1, -3, Number.NaN]) {
      expect(() => killGroup(pgid)).toThrow("refusing to signal");
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  test(
    "an earlier run that cannot be checked keeps its record, shows in status, and gets no second CLI",
    { timeout: 20_000 },
    async () => {
      // pgrep (and ps) that fail the way a broken or missing tool does.
      const stubs = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "inspect-stubs-"));
      for (const tool of ["pgrep", "ps"]) {
        writeFileSync(join(stubs, tool), "#!/bin/sh\nexit 3\n", { mode: 0o755 });
      }
      const path = process.env.PATH;
      process.env.PATH = `${stubs}:${path}`;
      disposers.push(async () => {
        process.env.PATH = path;
        rmSync(stubs, { recursive: true, force: true });
      });
      let orphan = 0;
      const { harness, dir } = await running(
        {},
        {
          before: (d) => {
            orphan = seedEarlierRun(d).pgid;
          },
        },
      );
      const shown = await waitFor(
        () => status(harness),
        (s) => s.hookdeck.state.state === "setup-failed",
      );
      expect(shown.hookdeck.lastError).toContain(
        `could not check whether the hookdeck listen of an earlier run (process group ${orphan}) still runs`,
      );
      expect(existsSync(join(dir, "listen.pid"))).toBe(true);
      expect(alive(orphan)).toBe(true);
      expect(calls(dir).filter((call) => call.pid !== orphan)).toEqual([]);

      // Once inspection works, the retry kills the earlier run and starts the CLI.
      process.env.PATH = path;
      await waitFor(() => status(harness), connected);
      await gone(orphan);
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

  test("a forward after a reconnect means the CLI is connected again", () => {
    let s = readLine(base, "Connected. Waiting for events...", 1);
    s = readLine(s, "Connection lost, reconnecting...", 2);
    s = readLine(s, "12:00:03 [200] POST http://localhost:1/linear/webhook (9ms) → x", 3);
    expect(s.state).toEqual({ state: "connected", pid: 7, since: 3 });
    // A later forward keeps the original connect time.
    s = readLine(s, "12:00:04 [200] POST http://localhost:1/linear/webhook (9ms) → x", 4);
    expect(s.state).toEqual({ state: "connected", pid: 7, since: 3 });
  });

  test("an unrecognised line changes nothing", () => {
    expect(
      readLine(base, "💡 View dashboard to inspect, retry & bookmark events: https://x", 1),
    ).toBe(base);
    expect(readLine(base, "Listening on 1 source • 1 connection", 1)).toBe(base);
  });
});

describe("replaying deliveries Hookdeck dropped while the CLI was away", () => {
  test("each connect retries only CLI_DISCONNECTED requests of the plugin's own connection, once", async () => {
    const project = createProject({
      destinations: [{ name: "bb-linear-agent", type: "CLI", config: { path: "/linear/webhook" } }],
      connections: [
        { name: "bb-linear-agent", source: "linear-agent", destination: "bb-linear-agent" },
      ],
    });
    const source = project.sources[0]!;
    const ours = project.connections[0]!.id;
    const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
    const missed = [{ webhook_id: ours, cause: "CLI_DISCONNECTED" }];
    project.requests.push(
      { id: "req_missed", source_id: source.id, ingested_at: at(60 * 60_000), ignored: missed },
      {
        id: "req_other_connection",
        source_id: source.id,
        ingested_at: at(50 * 60_000),
        ignored: [{ webhook_id: "web_someone_else", cause: "CLI_DISCONNECTED" }],
      },
      {
        id: "req_filtered",
        source_id: source.id,
        ingested_at: at(40 * 60_000),
        ignored: [{ webhook_id: ours, cause: "FILTERED" }],
      },
      { id: "req_delivered", source_id: source.id, ingested_at: at(30 * 60_000), ignored: [] },
      // Past the 7-day window the listener would refuse it anyway.
      {
        id: "req_too_old",
        source_id: source.id,
        ingested_at: at(8 * 24 * 60 * 60_000),
        ignored: missed,
      },
    );
    const api = fakeLinear({ hookdeck: project });
    const { harness } = await running({}, { fetch: api.fetch });
    await waitFor(
      () => status(harness),
      (s) => connected(s) && s.replay !== null,
    );
    expect(project.retries).toEqual([{ requestId: "req_missed", webhookIds: [ours] }]);
    const first = await status(harness);
    expect(first.replay).toMatchObject({ retried: 1, error: null });
    const listed = api.calls.find((c) => c.url.startsWith(`${HOOKDECK_API}/requests?`));
    expect(new URL(listed!.url).searchParams.get("source_id")).toBe(source.id);
    // Nothing was fetched for the request Hookdeck delivered.
    expect(api.calls.some((c) => c.url.includes("req_delivered"))).toBe(false);

    // A later reconnect (a new CLI) sweeps again: only what is new is retried.
    project.requests.push({
      id: "req_missed_later",
      source_id: source.id,
      ingested_at: at(2 * 60_000),
      ignored: missed,
    });
    await harness.behavior.setSettings({ hookdeckApiKey: "SENTINEL-second-hookdeck-key" });
    await waitFor(
      async () => project.retries.length,
      (n) => n === 2,
    );
    expect(project.retries[1]).toEqual({ requestId: "req_missed_later", webhookIds: [ours] });
    expect(project.retries.filter((r) => r.requestId === "req_missed")).toHaveLength(1);
  });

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

  test("a sweep the Hookdeck API fails retries while the tunnel stays connected", async () => {
    const { project, sourceId, missed } = ourProject();
    project.requests.push({
      id: "req_missed",
      source_id: sourceId,
      ingested_at: minutesAgo(30),
      ignored: missed,
    });
    project.outage.requests = 1;
    const api = fakeLinear({ hookdeck: project });
    const { harness } = await running({}, { fetch: api.fetch });
    const failed = await waitFor(
      () => status(harness),
      (s) => s.replay !== null,
    );
    expect(failed.replay?.error).toMatch(/HTTP 503/u);
    // The next sweep runs after a 2 s back-off, with no reconnect.
    await waitFor(
      async () => project.retries.length,
      (n) => n === 1,
    );
    expect((await status(harness)).replay).toMatchObject({ retried: 1, error: null });
  }, 15_000);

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

  test(
    "finding 8: a request too new to be settled is looked at again while the tunnel stays connected",
    { timeout: 20_000 },
    async () => {
      const { project, sourceId, missed } = ourProject();
      // 55 s old: Hookdeck has not counted its ignored event yet.
      const request = {
        id: "req_fresh",
        source_id: sourceId,
        ingested_at: new Date(Date.now() - 55_000).toISOString(),
        ignored: [] as typeof missed,
      };
      project.requests.push(request);
      const api = fakeLinear({ hookdeck: project });
      const { harness } = await running({}, { fetch: api.fetch });
      await waitFor(
        () => status(harness),
        (s) => connected(s) && s.replay !== null,
      );
      expect(project.retries).toHaveLength(0);
      request.ignored = missed;
      const deadline = Date.now() + 12_000;
      while (project.retries.length === 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(project.retries).toEqual([
        { requestId: "req_fresh", webhookIds: [project.connections[0]!.id] },
      ]);
    },
  );

  async function replayStore() {
    const loaded = await loadPlugin({});
    disposers.push(() => loaded.harness.lifecycle.dispose());
    return loaded.store;
  }

  test(
    "r2 finding 4: a delivery Hookdeck never confirmed is retried after the tunnel reconnects",
    { timeout: 20_000 },
    async () => {
      const store = await replayStore();
      const target = { apiKey: "key", sourceId: "src", connectionId: "web" };
      let clock = Date.now();
      let confirm = false;
      let tries = 0;
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("ignored_events")) {
          return Response.json({ models: [{ webhook_id: "web", cause: "CLI_DISCONNECTED" }] });
        }
        if (url.endsWith("/retry")) {
          tries += 1;
          return Response.json({ events: confirm ? [{ webhook_id: "web" }] : null });
        }
        void init;
        return Response.json({
          models: [
            { id: "r", ignored_count: 1, ingested_at: new Date(clock - 600_000).toISOString() },
          ],
        });
      }) as typeof globalThis.fetch;
      const deps = { fetch, store, now: () => clock, horizonMs: 3_600_000 };
      const results = [];
      const connectedAt = clock;
      for (let i = 0; i < 3; i += 1) {
        results.push(
          await replayMissed(deps, { ...target, connectedAt }, new AbortController().signal),
        );
        clock += 61_000;
      }
      expect(tries).toBe(3);
      expect(results[2]).toMatchObject({ gaveUp: 1 });
      // Hookdeck recovers and the tunnel connects again.
      confirm = true;
      const after = await replayMissed(
        deps,
        { ...target, connectedAt: clock },
        new AbortController().signal,
      );
      expect(tries).toBe(4);
      expect(after).toMatchObject({ retried: 1, gaveUp: 0 });
    },
  );

  test(
    "r2 finding 4: an unconfirmed retry waits for its own deadline while sweeps continue past it",
    { timeout: 20_000 },
    async () => {
      const store = await replayStore();
      const target = { apiKey: "key", sourceId: "src", connectionId: "web" };
      const clock = Date.now();
      let tries = 0;
      const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("ignored_events")) {
          return Response.json({ models: [{ cause: "CLI_DISCONNECTED", webhook_id: "web" }] });
        }
        if (init?.method === "POST") {
          tries += 1;
          return Response.json({ events: [] });
        }
        // Requests r0 … r1000, one a millisecond, listed from `ingested_at[gte]` in pages of 100.
        const since = Date.parse(url.searchParams.get("ingested_at[gte]")!);
        const first = Math.max(0, since - (clock - 600_000));
        const startAt = Number(url.searchParams.get("next") ?? first);
        const models = Array.from(
          { length: Math.max(0, Math.min(100, 1001 - startAt)) },
          (_, i) => ({
            id: `r${startAt + i}`,
            ignored_count: startAt + i === 0 ? 1 : 0,
            ingested_at: new Date(clock - 600_000 + startAt + i).toISOString(),
          }),
        );
        return Response.json({
          models,
          pagination: { next: startAt + 100 < 1001 ? String(startAt + 100) : null },
        });
      }) as typeof globalThis.fetch;
      const deps = { fetch, store, now: () => clock, horizonMs: 3_600_000 };
      const results = [];
      for (let i = 0; i < 3; i += 1) {
        results.push(
          await replayMissed(deps, { ...target, connectedAt: clock }, new AbortController().signal),
        );
      }
      expect(tries).toBe(1);
      expect(results[0]!.more).toBe(true);
      expect(results[1]!.more).toBe(false);
      expect(results[2]!.revisitAt).toBe(clock + 60_000);
    },
  );

  test("r3 finding 4: an expired Hookdeck request does not hold up the others", async () => {
    const store = await replayStore();
    const at = Date.now();
    store.recordReplay("old", "gave-up", 3, null, at - 800_000_000);
    store.recordReplay("recover", "gave-up", 3, null, at - 1_000);
    let retried = 0;
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("/old/")) return new Response(null, { status: 404 });
      if (url.includes("/recover/ignored_events")) {
        return Response.json({ models: [{ webhook_id: "c", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/recover/retry")) {
        retried += 1;
        return Response.json({ events: [{ webhook_id: "c" }] });
      }
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const result = await replayMissed(
      { store, now: () => at, fetch, horizonMs: 604_800_000 },
      { sourceId: "s", connectionId: "c", apiKey: "test", connectedAt: at },
      new AbortController().signal,
    );
    expect(retried).toBe(1);
    expect(result.retried).toBe(1);
    expect(store.replayRecord("old")?.outcome).toBe("expired");
  });

  test("r3 finding 7: a reconnect recovers every deferred delivery, past the first hundred", async () => {
    const store = await replayStore();
    const at = Date.now();
    for (let i = 0; i < 101; i += 1) store.recordReplay(`req_${i}`, "gave-up", 3, null, at - 1_000);
    const fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("ignored_events")) {
        return Response.json({ models: [{ webhook_id: "conn", cause: "CLI_DISCONNECTED" }] });
      }
      if (url.includes("/retry")) return Response.json({ events: [{ webhook_id: "conn" }] });
      return Response.json({ models: [] });
    }) as typeof globalThis.fetch;
    const deps = { store, now: () => at, fetch, horizonMs: 3_600_000 };
    const target = { apiKey: "x", sourceId: "src", connectionId: "conn", connectedAt: at };
    const first = await replayMissed(deps, target, new AbortController().signal);
    expect(first.more).toBe(true);
    const second = await replayMissed(deps, target, new AbortController().signal);
    expect(first.retried + second.retried).toBe(101);
    expect(second).toMatchObject({ gaveUp: 0, more: false });
  });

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
