import { expect, test, vi } from "vite-plus/test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type CreateFakePluginHostOptions,
  createFakePluginHost,
  makeHostResponse,
} from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { createMenuHost } from "../src/host/host.ts";
import type { AntigravityReader } from "../src/server/lib/antigravity.ts";
import type { MenuProvider } from "../src/server/lib/pool.ts";
import { usageBarPlugin } from "../src/server/server.ts";

/**
 * Load the plugin and start its menu service the way bb does. The Antigravity
 * reader is always stubbed: the real one would run this machine's `agy`.
 */
async function startMenu(
  options: CreateFakePluginHostOptions,
  readAntigravity: AntigravityReader = async () => null,
  prepare: (bb: ReturnType<typeof createFakePluginHost>["bb"]) => void | Promise<void> = () => {},
) {
  const { bb, harness } = createFakePluginHost({ pluginId: "usage-bar", ...options });
  await prepare(bb);
  await usageBarPlugin({ readAntigravity })(bb);
  const service = harness.behavior.runService("menu-bar");
  return {
    harness,
    service,
    async stop() {
      service.controller.abort();
      await service.done;
      await harness.lifecycle.dispose();
    },
  };
}

/**
 * Build the helper in a fresh process whose HOME holds only the `cache` files
 * (paths under ~/Library/Caches/bb-usage-bar) and whose PATH leads with the given
 * shell `tools`, and report what the build left or how it failed.
 * Shadow xcode-select by default: the SDK can also discover system tools even
 * when a service's PATH is empty, including a real Xcode install on macOS.
 */
async function buildWith(
  tools: Record<string, string>,
  {
    options = {},
    builds = 1,
    cache = {},
  }: {
    options?: { swiftcTimeoutMs?: number };
    builds?: number;
    cache?: Record<string, string>;
  } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "usage-bar-build-"));
  const bin = join(home, "bin");
  try {
    await mkdir(bin);
    for (const [path, text] of Object.entries(cache)) {
      const file = join(home, "Library/Caches/bb-usage-bar", path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text);
    }
    for (const [name, script] of Object.entries({ "xcode-select": "exit 1", ...tools })) {
      await writeFile(join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    const helper = join(import.meta.dirname, "../src/host/helper.ts");
    const { stdout } = spawnSync(
      // This subprocess loads BB's native text imports with the pinned Bun runtime.
      join(import.meta.dirname, "../../../node_modules/.bin/bun"),
      [
        "-e",
        `const { buildHelper } = await import(${JSON.stringify(helper)});
        const { readdir, readFile } = await import("node:fs/promises");
        const cache = async () => (await readdir(process.env.HOME + "/Library/Caches/bb-usage-bar").catch(() => [])).sort();
        const build = () => buildHelper(new AbortController().signal, ${JSON.stringify(options)});
        try {
          const built = await Promise.all(Array.from({ length: ${builds} }, build));
          const files = (await readdir(built[0].dir)).sort();
          const binary = await readFile(built[0].binary, "utf8");
          const revision = await readFile(built[0].dir + "/revision", "utf8");
          console.log(JSON.stringify({ built: [...new Set(built.map((b) => b.binary))], files, binary, revision, cache: await cache() }));
        } catch (error) {
          const { name, message, cause } = error;
          console.log(JSON.stringify({ name, message, stderr: cause?.stderr ?? null, cache: await cache() }));
        }`,
      ],
      { env: { HOME: home, PATH: bin }, encoding: "utf8" },
    );
    return JSON.parse(stdout) as unknown;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test("without the Xcode command line tools, the helper build asks for configuration", async () => {
  expect(await buildWith({})).toEqual({
    name: "NeedsConfigurationError",
    message:
      "Usage Bar needs the Xcode command line tools. Run xcode-select --install, then reload the plugin.",
    stderr: "",
    cache: [],
  });
});

test("a failed compile asks for configuration with the first compiler lines", async () => {
  expect(
    await buildWith({
      "xcode-select": "exit 0",
      swiftc: "printf 'one\\ntwo\\nthree\\nfour\\nfive\\nsix\\n' >&2; exit 1",
    }),
  ).toEqual({
    name: "NeedsConfigurationError",
    message:
      "Usage Bar could not compile its menu bar helper. Update the Xcode command line tools (xcode-select --install), then reload the plugin.\none\ntwo\nthree\nfour",
    stderr: "one\ntwo\nthree\nfour\nfive\nsix\n",
    // The failed build's staging directory is gone.
    cache: [],
  });
});

test("a killed compiler stays a plain failure so bb retries the service", async () => {
  expect(await buildWith({ "xcode-select": "exit 0", swiftc: "kill -9 $$" })).toEqual({
    name: "Error",
    message: "usage-bar: swiftc failed",
    stderr: "",
    cache: [],
  });
});

test("a compiler that hangs past the timeout is killed and retried as a plain failure", async () => {
  expect(
    await buildWith(
      { "xcode-select": "exit 0", swiftc: "exec sleep 30" },
      { options: { swiftcTimeoutMs: 200 } },
    ),
  ).toEqual({ name: "Error", message: "usage-bar: swiftc failed", stderr: "", cache: [] });
});

/** A fake swiftc that writes a binary to the path after `-o`. */
const FAKE_SWIFTC = 'while [ "$1" != -o ]; do shift; done; printf bin > "$2"';

type Built = {
  built: string[];
  files: string[];
  binary: string;
  revision: string;
  cache: string[];
};

test("concurrent builds stage separately and leave one complete helper directory", async () => {
  const result = (await buildWith(
    { "xcode-select": "exit 0", swiftc: FAKE_SWIFTC },
    { builds: 3 },
  )) as Built;
  expect(result.built).toHaveLength(1);
  expect(result.built[0]?.endsWith("/Library/Caches/bb-usage-bar/helper/UsageBar")).toBe(true);
  expect(result.files).toEqual([
    "UsageBar",
    "UsageBar.swift",
    "antigravity.svg",
    "claude.svg",
    "codex.svg",
    "revision",
  ]);
  expect(result.revision).toMatch(/^[0-9a-f]{16}$/);
  // Only the helper directory remains: every staging directory was removed.
  expect(result.cache).toEqual(["helper"]);
});

test("a new revision rebuilds at the same path and removes per-revision builds", async () => {
  const result = (await buildWith(
    { "xcode-select": "exit 0", swiftc: FAKE_SWIFTC },
    {
      cache: {
        "helper/UsageBar": "old",
        "helper/revision": "0000000000000000",
        "6d2f355fb1dcce96/UsageBar": "legacy",
        "048886948b8af5b8/UsageBar": "legacy",
        "menu-bar.lock": "",
      },
    },
  )) as Built;
  expect(result.built[0]?.endsWith("/Library/Caches/bb-usage-bar/helper/UsageBar")).toBe(true);
  expect(result.binary).toBe("bin");
  expect(result.revision).not.toBe("0000000000000000");
  // The running helper's lock stays; the legacy builds are gone.
  expect(result.cache).toEqual(["helper", "menu-bar.lock"]);
});

test("a build at the current revision is reused without compiling", async () => {
  const first = (await buildWith({ "xcode-select": "exit 0", swiftc: FAKE_SWIFTC })) as Built;
  const reused = (await buildWith(
    { "xcode-select": "exit 1", swiftc: "exit 1" },
    {
      cache: {
        "helper/UsageBar": "cached",
        "helper/revision": first.revision,
        "6d2f355fb1dcce96/UsageBar": "legacy",
      },
    },
  )) as Built;
  expect(reused.binary).toBe("cached");
  // A helper moved into place by hand still clears the build it came from.
  expect(reused.cache).toEqual(["helper"]);
});

test("the service stops when the source RPC never resolves", async () => {
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  const { harness, service } = await startMenu({
    experimental_callHostRpc: () => ({ status: "ok" }),
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: {
        experimental_discoverRpc: () => {
          markStarted();
          return new Promise(() => {});
        },
      },
    },
  });
  try {
    await started;
    service.controller.abort();
    expect(await service.done.then(() => "stopped")).toBe("stopped");
  } finally {
    service.controller.abort();
    await harness.lifecycle.dispose();
  }
});

test("the menu goes to each connected host until it answers that it cannot draw one", async () => {
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: {
        list: async () => [
          makeHostResponse({ id: "mac", status: "connected" }),
          makeHostResponse({ id: "linux", status: "connected" }),
          makeHostResponse({ id: "asleep", status: "disconnected" }),
        ],
      },
      plugins: { experimental_discoverRpc: async () => [] },
    },
    experimental_callHostRpc: ({ hostId }) => ({
      status: hostId === "linux" ? "unsupported" : "ok",
    }),
  });
  const calls = () =>
    harness.inspection.experimental_hostRpcCalls.map(({ method, hostId, input }) => ({
      method,
      hostId,
      refreshing: (input as { refreshing: boolean }).refreshing,
    }));
  try {
    // The unread menu goes to both. Later ones go only to the Mac.
    await waitFor(() => calls().length >= 4);
    await sleep(20);
    const before = calls().length;
    expect(
      calls()
        .slice(0, 2)
        .map(({ hostId }) => hostId),
    ).toEqual(["mac", "linux"]);
    expect(
      new Set(
        calls()
          .slice(2)
          .map(({ hostId }) => hostId),
      ),
    ).toEqual(new Set(["mac"]));
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await waitFor(() => calls().length >= before + 2 && calls().at(-1)?.refreshing === false);
    // Menu-state changes during the refresh may add renders; only the shape matters.
    const refresh = calls().slice(before);
    expect(new Set(refresh.map(({ hostId }) => hostId))).toEqual(new Set(["mac"]));
    expect(refresh[0]?.refreshing).toBe(true);
    expect(refresh.at(-1)?.refreshing).toBe(false);
  } finally {
    await stop();
  }
});

test("a Mac without the Xcode tools marks the plugin as needing configuration once", async () => {
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [makeHostResponse({ id: "mac", status: "connected" })] },
      plugins: { experimental_discoverRpc: async () => [] },
    },
    experimental_callHostRpc: () => ({
      status: "needs-configuration",
      message: "Install the Xcode command line tools.",
    }),
  });
  try {
    await waitFor(() => harness.inspection.needsConfigurationMessages.length > 0);
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "menuOpened" });
    await waitFor(() => harness.inspection.experimental_hostRpcCalls.length >= 2);
    expect(harness.inspection.needsConfigurationMessages).toEqual([
      "Host mac: Install the Xcode command line tools.",
    ]);
  } finally {
    await stop();
  }
});

test("hosts that are not Macs answer unsupported without keeping their worker", async () => {
  const host = experimental_createHostEntryHarness(createMenuHost("linux"));
  try {
    expect(
      await host.experimental_call("render", {
        snapshot: { error: null, providers: [] },
        refreshing: false,
      }),
    ).toEqual({ status: "unsupported" });
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await host.experimental_dispose();
  }
});

/** A helper stand-in that ignores SIGTERM, so only SIGKILL stops it. */
async function stubbornHelper() {
  const dir = await mkdtemp(join(tmpdir(), "usage-bar-helper-"));
  const binary = join(dir, "UsageBar");
  await writeFile(
    binary,
    `#!/bin/sh\ntrap '' TERM\necho $$ > "$1/pid"\nwhile :; do sleep 0.05; done\n`,
    { mode: 0o755 },
  );
  return { dir, binary };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("disposing the Mac host stops the helper with SIGKILL after the grace period and drops the lease", async () => {
  const stub = await stubbornHelper();
  const host = experimental_createHostEntryHarness(
    createMenuHost("darwin", {
      build: async () => stub,
      // No abort signal: dispose alone must stop the helper.
      spawnHelper: (binary, args) => spawn(binary, args, { stdio: "pipe" }),
      killGraceMs: 100,
    }),
  );
  try {
    expect(
      await host.experimental_call("render", {
        snapshot: { error: null, providers: [] },
        refreshing: false,
      }),
    ).toEqual({ status: "ok" });
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(1);
    await waitFor(() => existsSync(join(stub.dir, "pid")));
    const pid = Number((await readFile(join(stub.dir, "pid"), "utf8")).trim());
    expect(alive(pid)).toBe(true);
    await host.experimental_dispose();
    expect(alive(pid)).toBe(false);
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await host.experimental_dispose();
    await rm(stub.dir, { recursive: true, force: true });
  }
});

test("Quit from the menu stops the helper and releases the worker lease", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-bar-helper-"));
  const binary = join(dir, "UsageBar");
  // Asks to quit at once, then waits for the host to stop it.
  await writeFile(binary, `#!/bin/sh\necho '{"type":"quit"}'\nexec sleep 30\n`, { mode: 0o755 });
  const host = experimental_createHostEntryHarness(
    createMenuHost("darwin", {
      build: async () => ({ binary, dir }),
      spawnHelper: (file, args) => spawn(file, args, { stdio: "pipe" }),
    }),
  );
  const render = () =>
    host.experimental_call("render", {
      snapshot: { error: null, providers: [] },
      refreshing: false,
    });
  try {
    expect(await render()).toEqual({ status: "ok" });
    await waitFor(() => host.experimental_getRetainedWorkerLeaseCount() === 0);
    // Later renders neither restart the helper nor retain the worker again.
    expect(await render()).toEqual({ status: "ok" });
    expect(host.experimental_getRetainedWorkerLeaseCount()).toBe(0);
  } finally {
    await host.experimental_dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

const mac = makeHostResponse({ id: "mac", status: "connected" });
const poolAccount = {
  // A colon keeps this synthetic account out of the filesystem lookup for
  // extras. Advancing the fake clock cannot settle a real filesystem read.
  id: "fixture:one",
  provider: "codex",
  label: "One",
  email: "one@example.com",
  subscriptionType: "plus",
  rateLimitTier: null,
  enabled: true,
  priority: 1,
  lastUsedAt: null,
  familyWeekly: {},
  limitWindows: [],
  observedAt: null,
  heldUntil: null,
  error: null,
  inFlight: 0,
  status: "ready",
};
/** Account Pooler holding one account; `refreshUsage` answers its Refresh calls. */
const pool = (refreshUsage: () => Promise<unknown>) => ({
  experimental_discoverRpc: async () => [{ pluginId: "account-pool" }],
  callRpc: async ({ method }: { method: string }) =>
    method === "account.refreshUsage" ? refreshUsage() : [poolAccount],
});
type RenderInput = {
  refreshing: boolean;
  snapshot: {
    error: string | null;
    providers: {
      id: string;
      name: string;
      error: string | null;
      reading?: true;
      accounts: unknown[];
    }[];
  };
};
const renders = (harness: Awaited<ReturnType<typeof startMenu>>["harness"], hostId: string) =>
  harness.inspection.experimental_hostRpcCalls
    .filter((call) => call.hostId === hostId)
    .map(({ input }) => ({
      refreshing: (input as RenderInput).refreshing,
      error: (input as RenderInput).snapshot.error,
    }));

test("Antigravity is drawn even when every Codex and Claude source fails", async () => {
  const antigravity: MenuProvider = { id: "antigravity", name: "Antigravity", accounts: [] };
  const { harness, stop } = await startMenu(
    {
      sdk: {
        hosts: { list: async () => [mac] },
        plugins: {
          experimental_discoverRpc: async () => {
            throw new Error("sources unavailable");
          },
        },
      },
      experimental_callHostRpc: async () => ({ status: "ok" }),
    },
    async () => antigravity,
  );
  const drawn = () =>
    harness.inspection.experimental_hostRpcCalls
      .filter((call) => call.hostId === "mac")
      .map(({ input }) => (input as RenderInput).snapshot);
  try {
    const last = () =>
      drawn()
        .at(-1)
        ?.providers.map(({ id, error }) => ({ id, error }));
    await waitFor(() => last()?.length === 3 && last()?.[0]?.error !== null);
    // Codex and Claude stay, and say why they have no reading.
    expect(last()).toEqual([
      { id: "codex", error: "Couldn't read usage." },
      { id: "claude", error: "Couldn't read usage." },
      { id: "antigravity", error: null },
    ]);
  } finally {
    await stop();
  }
});

test("a Mac gets unread Codex and Claude items at once, and a definite answer removes them", async () => {
  let answer!: (sources: { pluginId: string }[]) => void;
  const sources = new Promise<{ pluginId: string }[]>((resolve) => {
    answer = resolve;
  });
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: { experimental_discoverRpc: () => sources },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  const last = () =>
    (harness.inspection.experimental_hostRpcCalls.at(-1)?.input as RenderInput | undefined)
      ?.snapshot.providers;
  try {
    await waitFor(() => last() !== undefined);
    expect(last()).toEqual([
      { id: "codex", name: "Codex", accounts: [], error: null, reading: true },
      { id: "claude", name: "Claude", accounts: [], error: null, reading: true },
    ]);
    answer([]);
    await waitFor(() => last()?.length === 0);
    expect(last()).toEqual([]);
  } finally {
    answer([]);
    await stop();
  }
});

test("each host draws one menu at a time, then the latest, without holding up other hosts", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let macCalls = 0;
  let macInFlight = 0;
  let macPeak = 0;
  let firstSignal: AbortSignal | undefined;
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac, makeHostResponse({ id: "mini", status: "connected" })] },
      plugins: { experimental_discoverRpc: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    experimental_callHostRpc: async ({ hostId, signal }) => {
      if (hostId === "mac") {
        macCalls += 1;
        macPeak = Math.max(macPeak, ++macInFlight);
        if (macCalls === 1) {
          firstSignal = signal;
          await held;
        }
        macInFlight -= 1;
      }
      return { status: "ok" };
    },
  });
  try {
    await waitFor(() => macCalls === 1);
    await harness.behavior.experimental_emitHostSignal("mini", "menu", { type: "refresh" });
    // The other Mac draws Refresh start to finish while this one still draws its first menu.
    await waitFor(() => renders(harness, "mini").at(-1)?.refreshing === false);
    expect(renders(harness, "mini").some(({ refreshing }) => refreshing)).toBe(true);
    expect(macCalls).toBe(1);
    expect(firstSignal?.aborted).toBe(false);
    release();
    await waitFor(() => macCalls === 2);
    await sleep(50);
    expect(renders(harness, "mac").map(({ refreshing }) => refreshing)).toEqual([false, false]);
    expect(macPeak).toBe(1);
  } finally {
    release();
    await stop();
  }
});

test("stopping the service cancels a render in flight", async () => {
  let signal: AbortSignal | undefined;
  const { stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: { experimental_discoverRpc: async () => [] },
    },
    experimental_callHostRpc: (call) => {
      signal = call.signal;
      return new Promise(() => {});
    },
  });
  await waitFor(() => signal !== undefined);
  await stop();
  expect(signal?.aborted).toBe(true);
});

test("a restarted service starts over and draws the menu again", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const { harness, service, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: { experimental_discoverRpc: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    // The first run stops while its render is still in flight.
    experimental_callHostRpc: async () => {
      if (++calls === 1) await held;
      return { status: "ok" };
    },
  });
  try {
    await waitFor(() => renders(harness, "mac").length === 1);
    service.controller.abort();
    await service.done;
    const restarted = harness.behavior.runService("menu-bar");
    // The first run's render never finished, yet the new run draws on its own.
    await waitFor(() => renders(harness, "mac").length >= 2);
    expect(renders(harness, "mac").length).toBeGreaterThanOrEqual(2);
    restarted.controller.abort();
    await restarted.done;
  } finally {
    release();
    await stop();
  }
});

test("Refresh while a refresh runs does not start another", async () => {
  let refreshes = 0;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: pool(async () => {
        refreshes += 1;
        await finished;
        return null;
      }),
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  try {
    await waitFor(() => renders(harness, "mac").length > 0);
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await waitFor(() => refreshes === 1);
    await sleep(20);
    expect(refreshes).toBe(1);
    expect(renders(harness, "mac").at(-1)?.refreshing).toBe(true);
    finish();
    await waitFor(() => renders(harness, "mac").at(-1)?.refreshing === false);
    expect(refreshes).toBe(1);
  } finally {
    finish();
    await stop();
  }
});

test("dev bb instances idle instead of drawing a second menu bar", async () => {
  let lists = 0;
  const { stop } = await startMenu({
    dataDir: "/home/me/.bb-dev/data",
    sdk: {
      hosts: {
        list: async () => {
          lists += 1;
          return [mac];
        },
      },
    },
  });
  await sleep(20);
  expect(lists).toBe(0);
  await stop();
});

/**
 * The Effect scheduler runs on `setImmediate`. Keep it real
 * so flushing immediates lets every fiber and promise settle between timer steps.
 */
async function settle() {
  for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}
async function advance(ms: number) {
  for (let elapsed = 0; elapsed < ms; elapsed += 1_000) {
    vi.advanceTimersByTime(1_000);
    await settle();
  }
}

test("unchanged reads only redraw on the heartbeat and Refresh boundaries", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let reads = 0;
  let inFlight = 0;
  let offline = false;
  const { harness, stop } = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: {
        hosts: { list: async () => [mac] },
        plugins: {
          experimental_discoverRpc: async () => [{ pluginId: "account-pool" }],
          callRpc: async ({ method }) => {
            if (method === "account.refreshUsage") return null;
            reads++;
            if (offline) throw new Error("offline");
            return [{ ...poolAccount, inFlight }];
          },
        },
      },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    undefined,
    // Antigravity answers independently. Start with its known absence so its
    // first reply cannot race the quota and add a fourth, unrelated render.
    (bb) => bb.storage.kv.set("last-had-account", { antigravity: false }),
  );
  const send = async (type: "menuOpened" | "refresh") => {
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type });
    await settle();
  };
  const calls = harness.inspection.experimental_hostRpcCalls;
  try {
    await settle();
    // Unread, then the quota, then the extras.
    expect(calls).toHaveLength(3);
    await send("menuOpened");
    expect(reads).toBe(2);
    expect(calls).toHaveLength(3);
    await advance(15_000);
    expect(reads).toBe(3);
    expect(calls).toHaveLength(4);
    await send("refresh");
    expect(renders(harness, "mac").map((call) => call.refreshing)).toEqual([
      false,
      false,
      false,
      false,
      true,
      false,
    ]);

    inFlight = 1;
    await send("menuOpened");
    expect(calls.at(-1)?.input).toMatchObject({
      snapshot: { providers: [{ accounts: [{ inFlight: 1 }] }] },
    });
    offline = true;
    await send("menuOpened");
    await send("menuOpened");
    offline = false;
    await send("menuOpened");
    expect(
      renders(harness, "mac")
        .slice(7)
        .map((call) => call.error),
    ).toEqual(["Couldn't refresh usage. Showing the last reading.", null]);
  } finally {
    await stop();
    vi.useRealTimers();
  }
});

test("a duplicate publication retries a failed host without redrawing its healthy peer", async () => {
  let failing = true;
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac, makeHostResponse({ id: "mini", status: "connected" })] },
      plugins: { experimental_discoverRpc: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    experimental_callHostRpc: ({ hostId }) => {
      if (hostId === "mini" && failing) throw new Error("temporary failure");
      return { status: "ok" };
    },
  });
  try {
    // Every menu so far failed on the mini, the current one included.
    await settle();
    const [healthy, failed] = [renders(harness, "mac").length, renders(harness, "mini").length];
    failing = false;
    // Neither read below changes the menu. The first retries it on the mini alone.
    for (let read = 0; read < 2; read += 1) {
      await harness.behavior.experimental_emitHostSignal("mini", "menu", { type: "menuOpened" });
      await settle();
      expect(renders(harness, "mini")).toHaveLength(failed + 1);
      expect(renders(harness, "mac")).toHaveLength(healthy);
    }
  } finally {
    await stop();
  }
});

test("a late render drops queued work after disconnect and reconnect gets the current menu", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  const mini = makeHostResponse({ id: "mini", status: "connected" });
  let connected = [mac, mini];
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { harness, stop } = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => connected },
      plugins: { experimental_discoverRpc: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    experimental_callHostRpc: async ({ hostId }) => {
      if (hostId === "mini") await held;
      return { status: "ok" };
    },
  });
  try {
    await settle();
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    connected = [mac];
    await advance(15_000);
    release();
    await settle();
    expect(renders(harness, "mini")).toHaveLength(1);
    expect(renders(harness, "mac")).toHaveLength(6);
    connected = [mac, mini];
    await advance(15_000);
    expect(renders(harness, "mini")).toHaveLength(2);
  } finally {
    release();
    await stop();
    vi.useRealTimers();
  }
});

test("every 15 seconds the menu lists hosts again and draws on newly connected Macs", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let lists = 0;
  const menu = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => (++lists === 1 ? [] : [mac]) },
      plugins: { experimental_discoverRpc: async () => [] },
      system: { config: async () => ({ primaryHostId: null }) },
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  try {
    await advance(14_000);
    expect(lists).toBe(1);
    expect(renders(menu.harness, "mac")).toEqual([]);
    await advance(2_000);
    expect(lists).toBe(2);
    expect(renders(menu.harness, "mac").at(-1)).toEqual({ refreshing: false, error: null });
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("a source read that never answers neither stops polling nor piles up", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let lists = 0;
  let discoveries = 0;
  const menu = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => (++lists === 1 ? [] : [mac]) },
      plugins: {
        // Like an SDK read that ignores its signal: it never settles.
        experimental_discoverRpc: () => {
          discoveries += 1;
          return new Promise(() => {});
        },
      },
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  try {
    await advance(60_000);
    expect(lists).toBeGreaterThan(1);
    // The Mac that connected later gets a menu that says there is no reading.
    expect(renders(menu.harness, "mac").at(-1)).toEqual({
      refreshing: false,
      error: "Couldn't read usage.",
    });
    expect(discoveries).toBe(1);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("Refresh works again after Account Pooler never answers a refresh", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let refreshes = 0;
  const menu = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: { list: async () => [mac] },
      plugins: pool(() => (++refreshes === 1 ? new Promise(() => {}) : Promise.resolve(null))),
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  try {
    await settle();
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    expect(renders(menu.harness, "mac").at(-1)?.refreshing).toBe(true);
    await advance(60_000);
    expect(renders(menu.harness, "mac").at(-1)?.refreshing).toBe(false);
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    expect(refreshes).toBe(2);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

async function waitFor(condition: () => boolean) {
  for (let attempt = 0; attempt < 200 && !condition(); attempt += 1) await sleep(5);
}

const antigravityProvider: MenuProvider = {
  id: "antigravity",
  name: "Antigravity",
  accounts: [
    {
      id: "antigravity",
      identity: "Antigravity CLI",
      plan: null,
      status: "ready",
      current: true,
      lastUsedAt: null,
      observedAt: 1,
      heldUntil: null,
      error: null,
      inFlight: 0,
      windows: [],
    },
  ],
};
const drawsAntigravity = (harness: Awaited<ReturnType<typeof startMenu>>["harness"]) =>
  harness.inspection.experimental_hostRpcCalls.some(({ input }) =>
    (input as RenderInput).snapshot.providers.some(
      ({ id, accounts }) => id === "antigravity" && accounts.length > 0,
    ),
  );

test("polls read Antigravity from cache and Refresh asks for a fresh read", async () => {
  const asked: boolean[] = [];
  const { harness, stop } = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async (_signal, refresh) => {
      asked.push(refresh);
      return null;
    },
  );
  try {
    await waitFor(() => asked.length >= 1);
    expect(asked).toStrictEqual([false]);
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await waitFor(() => asked.length >= 2);
    expect(asked).toStrictEqual([false, true]);
  } finally {
    await stop();
  }
});

test("a hung Antigravity read never holds Refresh", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let reads = 0;
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    (_signal, refresh) => {
      reads += 1;
      return refresh ? new Promise(() => {}) : Promise.resolve(null);
    },
  );
  try {
    await settle();
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    expect(renders(menu.harness, "mac").at(-1)?.refreshing).toBe(true);
    await advance(16_000);
    expect(renders(menu.harness, "mac").at(-1)?.refreshing).toBe(false);
    const before = reads;
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    expect(reads).toBe(before + 1);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("Refresh reads Antigravity while Account Pooler is still refreshing", async () => {
  let fresh = false;
  const { harness, stop } = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(() => new Promise(() => {})) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async (_signal, refresh) => {
      if (refresh) fresh = true;
      return null;
    },
  );
  try {
    await waitFor(() => renders(harness, "mac").length > 0);
    await harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await waitFor(() => fresh);
    expect(fresh).toBe(true);
    expect(renders(harness, "mac").at(-1)?.refreshing).toBe(true);
  } finally {
    await stop();
  }
});

test("a background Antigravity read is drawn as soon as it lands", async () => {
  let land: (provider: MenuProvider) => void = () => {};
  const { harness, stop } = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async (_signal, _refresh, onUpdate) => {
      land = (provider) => onUpdate?.(provider);
      return null;
    },
  );
  try {
    await waitFor(() => renders(harness, "mac").length > 0);
    expect(drawsAntigravity(harness)).toBe(false);
    // The poll's own answer lands first.
    await sleep(20);
    land(antigravityProvider);
    // Well before the next 15 s poll.
    await waitFor(() => drawsAntigravity(harness));
    expect(drawsAntigravity(harness)).toBe(true);
  } finally {
    await stop();
  }
});

test("until a host list arrives, polls start no quota readers", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let reads = 0;
  let discoveries = 0;
  let listed = false;
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: {
        hosts: {
          list: async () => {
            if (!listed) throw new Error("hosts unavailable");
            return [mac];
          },
        },
        plugins: {
          ...pool(async () => null),
          experimental_discoverRpc: async () => {
            discoveries++;
            return [{ pluginId: "account-pool" }];
          },
        },
      },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async () => {
      reads += 1;
      return null;
    },
  );
  try {
    await settle();
    expect(reads).toBe(0);
    expect(discoveries).toBe(0);
    listed = true;
    await advance(15_000);
    expect(reads).toBe(1);
    expect(discoveries).toBe(1);
    listed = false;
    await advance(15_000);
    // A transient list failure keeps the last known connected Mac.
    expect(discoveries).toBe(2);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("an unknown host gets one probe and quota polling stops after an unsupported reply", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let reads = 0;
  let discoveries = 0;
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: {
        hosts: { list: async () => [makeHostResponse({ id: "linux", status: "connected" })] },
        plugins: {
          ...pool(async () => null),
          experimental_discoverRpc: async () => {
            discoveries++;
            return [{ pluginId: "account-pool" }];
          },
        },
      },
      experimental_callHostRpc: () => ({ status: "unsupported" }),
    },
    async () => {
      reads += 1;
      return null;
    },
  );
  try {
    await settle();
    // The first poll runs before the host has answered that it cannot draw.
    expect(reads).toBe(1);
    expect(discoveries).toBe(1);
    await advance(60_000);
    expect(reads).toBe(1);
    expect(discoveries).toBe(1);
    expect(renders(menu.harness, "linux")).toHaveLength(1);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("idle heartbeats keep looking for Macs without reading accounts, then resume on reconnect", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let lists = 0;
  let discoveries = 0;
  let accountReads = 0;
  let connected: (typeof mac)[] = [];
  const linux = makeHostResponse({
    id: "linux",
    status: "connected",
    os: { family: "linux", id: "ubuntu", idLike: ["debian"], name: "Ubuntu", version: null },
  });
  const menu = await startMenu({
    dataDir: "/srv/bb",
    sdk: {
      hosts: {
        list: async () => {
          lists++;
          return connected;
        },
      },
      plugins: {
        experimental_discoverRpc: async () => {
          discoveries++;
          return [{ pluginId: "account-pool" }];
        },
        callRpc: async () => [{ ...poolAccount, inFlight: ++accountReads }],
      },
    },
    experimental_callHostRpc: () => ({ status: "ok" }),
  });
  try {
    await settle();
    connected = [linux, makeHostResponse({ id: "sleeping", status: "disconnected" })];
    await advance(300_000);
    expect(lists).toBe(21);
    expect(menu.harness.inspection.experimental_hostRpcCalls).toHaveLength(0);
    expect([discoveries, accountReads]).toEqual([0, 0]);
    connected = [linux, mac];
    await advance(30_000);
    expect([discoveries, accountReads]).toEqual([2, 2]);
    expect(renders(menu.harness, "linux")).toHaveLength(0);
    connected = [];
    await advance(30_000);
    expect([discoveries, accountReads]).toEqual([2, 2]);
    const before = renders(menu.harness, "mac").length;
    connected = [mac];
    await advance(15_000);
    expect([discoveries, accountReads]).toEqual([3, 3]);
    expect(renders(menu.harness, "mac").length).toBeGreaterThan(before);
    // A menu signal can beat the next host list. Only background reads are gated.
    connected = [];
    await advance(15_000);
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "menuOpened" });
    await settle();
    expect(discoveries).toBe(4);
    await menu.harness.behavior.experimental_emitHostSignal("mac", "menu", { type: "refresh" });
    await settle();
    expect(discoveries).toBe(5);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("a restart draws no item for a provider last known absent, even when its first read fails", async () => {
  const reading: MenuProvider = {
    id: "antigravity",
    name: "Antigravity",
    accounts: [],
    reading: true,
  };
  const { reading: _, ...unread } = reading;
  let answer: MenuProvider | null = null;
  let land: (provider: MenuProvider | null) => void = () => {};
  const { harness, service, stop } = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async (_signal, _refresh, onUpdate) => {
      land = (provider) => onUpdate?.(provider);
      return answer;
    },
  );
  const calls = harness.inspection.experimental_hostRpcCalls;
  let from = 0;
  const sent = () =>
    calls
      .slice(from)
      .map(({ input }) => (input as RenderInput).snapshot.providers.map(({ id }) => id));
  const hasReading = () =>
    (calls.slice(from).at(-1)?.input as RenderInput | undefined)?.snapshot.providers.some(
      ({ id, accounts }) => id === "codex" && accounts.length > 0,
    ) === true;
  let run = service;
  try {
    // The first start knows nothing, so each is drawn until its source says it has none.
    await waitFor(hasReading);
    expect(sent()[0]).toEqual(["codex", "claude", "antigravity"]);
    await waitFor(() => sent().at(-1)?.length === 1);
    run.controller.abort();
    await run.done;

    from = calls.length;
    answer = reading;
    run = harness.behavior.runService("menu-bar");
    await waitFor(hasReading);
    land({ ...unread, error: "Couldn't read Antigravity." });
    await sleep(20);
    expect(new Set(sent().flat())).toEqual(new Set(["codex"]));

    // Once it has an account, the next restart draws it before its reading.
    land(antigravityProvider);
    await waitFor(() => sent().at(-1)?.includes("antigravity") === true);
    run.controller.abort();
    await run.done;
    from = calls.length;
    run = harness.behavior.runService("menu-bar");
    await waitFor(() => sent().length > 0);
    expect(sent()[0]).toEqual(["codex", "antigravity"]);
  } finally {
    run.controller.abort();
    await run.done;
    await stop();
  }
});

test("a Mac that connects late first gets every provider that may have an account", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let connected: (typeof mac)[] = [];
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => connected }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    () => new Promise(() => {}),
  );
  try {
    await advance(15_000);
    connected = [mac];
    await advance(15_000);
    const first = menu.harness.inspection.experimental_hostRpcCalls[0]!;
    expect(
      (first.input as RenderInput).snapshot.providers.map(({ id, reading }) => [id, reading]),
    ).toEqual([
      ["codex", true],
      ["claude", true],
      ["antigravity", true],
    ]);
    const latest = menu.harness.inspection.experimental_hostRpcCalls.at(-1)!.input as RenderInput;
    expect(latest.snapshot.providers.map(({ id, accounts }) => [id, accounts.length])).toEqual([
      ["codex", 1],
      ["antigravity", 0],
    ]);
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});

test("a stored value that never answers neither holds back the menu nor the shutdown", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let writes = 0;
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    undefined,
    (bb) => {
      bb.storage.kv.get = () => new Promise(() => {});
      bb.storage.kv.set = () => {
        writes += 1;
        return new Promise(() => {});
      };
    },
  );
  try {
    await advance(2_000);
    expect(renders(menu.harness, "mac").length).toBeGreaterThan(0);
    expect(writes).toBeGreaterThan(0);
  } finally {
    // Stopping waits for every fiber, the hung writes included.
    await menu.stop();
    vi.useRealTimers();
  }
});

test("a slow write of what each provider had never replaces a newer one", async () => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  let land: (provider: MenuProvider | null) => void = () => {};
  let writes = 0;
  let stored: unknown;
  const menu = await startMenu(
    {
      dataDir: "/srv/bb",
      sdk: { hosts: { list: async () => [mac] }, plugins: pool(async () => null) },
      experimental_callHostRpc: () => ({ status: "ok" }),
    },
    async (_signal, _refresh, onUpdate) => {
      land = (provider) => onUpdate?.(provider);
      return { id: "antigravity", name: "Antigravity", accounts: [], reading: true };
    },
    (bb) => {
      bb.storage.kv.set = async (_key, value) => {
        writes += 1;
        if (writes === 1) await new Promise((resolve) => setTimeout(resolve, 500));
        stored = value;
      };
    },
  );
  try {
    await settle();
    expect(writes).toBe(1);
    land(antigravityProvider);
    await advance(2_000);
    expect(writes).toBe(2);
    expect(stored).toEqual({ codex: true, claude: false, antigravity: true });
  } finally {
    await menu.stop();
    vi.useRealTimers();
  }
});
