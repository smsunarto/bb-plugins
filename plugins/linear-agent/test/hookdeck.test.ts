import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { readStatus } from "../src/server/cli.ts";
import { readLine, type TunnelStatus } from "../src/server/hookdeck.ts";
import { agentSessionEvent, loadPlugin, SECRETS, sign } from "./fixtures.ts";

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (disposers.length > 0) await disposers.pop()?.();
});

type Loaded = Awaited<ReturnType<typeof loadPlugin>>;

/** Loads the plugin on the real clock and runs both services, as bb does. */
async function running(settings: Record<string, string | number> = {}) {
  const clock = {
    get now() {
      return Date.now();
    },
  };
  const loaded = await loadPlugin({ settings, clock });
  const services = ["webhook-listener", "hookdeck-tunnel"].map((name) =>
    loaded.harness.behavior.runService(name),
  );
  disposers.push(async () => {
    for (const service of services) service.controller.abort();
    await Promise.all(services.map((service) => service.done));
    await loaded.harness.lifecycle.dispose();
  });
  const dir = join(loaded.bb.storage.experimental_directory(), "hookdeck");
  return { ...loaded, dir, services };
}

type Status = Awaited<ReturnType<typeof readStatus>>;

async function status(harness: Loaded["harness"]): Promise<Status> {
  return JSON.parse((await harness.behavior.runCli(["status", "--json"])).stdout) as Status;
}

async function waitFor<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 300 && !done(value); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    value = await read();
  }
  if (!done(value)) throw new Error(`condition not met: ${JSON.stringify(value)}`);
  return value;
}

const calls = (dir: string) =>
  existsSync(join(dir, "calls.jsonl"))
    ? readFileSync(join(dir, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as { argv: string[]; hasKey: boolean; envKeys: string[]; pid: number },
        )
    : [];

const connected = (s: Status) => s.hookdeck.state.state === "connected";

describe("hookdeck listen tunnel", () => {
  test("runs hookdeck listen against the listener and reports the Source URL", async () => {
    const { harness, dir } = await running();
    const shown = await waitFor(() => status(harness), connected);
    expect(shown.hookdeck).toMatchObject({
      source: "linear-agent",
      sourceUrl: "https://hkdk.events/fake-linear-agent",
      lastError: null,
    });
    const [call] = calls(dir);
    const port = shown.listener.state === "listening" ? shown.listener.port : 0;
    expect(call?.argv.slice(0, 3)).toEqual(["listen", String(port), "linear-agent"]);
    expect(call?.argv).toEqual(
      expect.arrayContaining(["--path", "/linear/webhook", "--output", "compact"]),
    );
    // The key reaches the CLI only through its environment.
    expect(call?.hasKey).toBe(true);
    expect(call?.argv.join(" ")).not.toContain(SECRETS.hookdeckApiKey);
    expect(call?.envKeys).not.toContain("BB_SERVER_URL");
    const text = (await harness.behavior.runCli(["status"])).stdout;
    expect(text).toContain("Hookdeck tunnel: connected (source linear-agent)");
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

  test("a CLI that cannot be spawned is reported as exited, and the service still stops", async () => {
    const broken = join(
      mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "hookdeck-broken-")),
      "hookdeck",
    );
    writeFileSync(broken, "#!/nonexistent/interpreter\n", { mode: 0o755 });
    const { harness, services } = await running({ hookdeckPath: broken });
    const shown = await waitFor(
      () => status(harness),
      (s) => s.hookdeck.state.state === "exited",
    );
    expect(shown.hookdeck.lastError).toContain("ENOENT");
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
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

describe("hookdeck listen output", () => {
  const base: TunnelStatus = {
    state: { state: "starting", pid: 7, since: 0 },
    sourceUrl: null,
    lastError: null,
    lastForward: null,
    restarts: 0,
  };

  test("reads the lines hookdeck-cli a02b386 prints in compact mode", () => {
    let s = readLine(base, "│  Requests to → https://hkdk.events/abc123", 1);
    expect(s.sourceUrl).toBe("https://hkdk.events/abc123");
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

  test("an unrecognised line changes nothing", () => {
    expect(
      readLine(base, "💡 View dashboard to inspect, retry & bookmark events: https://x", 1),
    ).toBe(base);
    expect(readLine(base, "Listening on 1 source • 1 connection", 1)).toBe(base);
  });
});
