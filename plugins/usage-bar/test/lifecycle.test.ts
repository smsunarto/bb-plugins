import { expect, test, vi } from "vite-plus/test";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
