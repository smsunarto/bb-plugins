import type { PluginMentionSearchContext } from "@get-bb/plugin-sdk";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { InstalledPluginRecord } from "./installed-catalog";
import plugin, { SDK_READ_TIMEOUT_MS } from "./server";

function installed(overrides: Partial<InstalledPluginRecord> = {}): InstalledPluginRecord {
  return {
    app: { bundle: null, hasApp: false },
    capabilities: [],
    cliCommand: null,
    collections: [],
    description: "Plugin description",
    enabled: true,
    handlerStats: { count: 0, errorCount: 0, maxMs: 0, totalMs: 0 },
    hasSettings: false,
    icon: null,
    iconUrl: null,
    icons: {},
    id: "github",
    isOrphanedBuiltin: false,
    logoDarkUrl: null,
    logoUrl: null,
    name: "GitHub",
    offeredBy: null,
    provenance: "direct",
    providerIds: [],
    publisherLabel: null,
    rootDir: "/plugins/github",
    schedules: [],
    screenshots: [],
    services: [],
    source: "path:/plugins/github",
    sourceDisplay: "/plugins/github",
    sourceNotice: null,
    status: "running",
    statusDetail: null,
    updateState: {},
    version: "1.0.0",
    ...overrides,
  };
}

const context: PluginMentionSearchContext = {
  trigger: "#",
  query: "",
  projectId: null,
  threadId: null,
  experimental_signal: new AbortController().signal,
};
afterEach(() => vi.useRealTimers());
async function setup(plugins = [installed()]) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "at-plugin",
    sdk: {
      plugins: { list: async () => ({ plugins }) },
    },
  });
  // Disposing removes the fake host's storage dir.
  onTestFinished(() => harness.lifecycle.dispose());
  plugin(bb);
  const provider = harness.inspection.registrations.mentionProviders[0];
  if (!provider) throw new Error("Missing provider");
  return { provider, harness, plugins };
}
describe("installed mentions", () => {
  it("browses all usable plugins and never queries Community even on a miss", async () => {
    const { provider, harness } = await setup(
      Array.from({ length: 9 }, (_, i) => installed({ id: `tool-${i}`, name: `Tool ${i}` })),
    );
    expect(await provider.search({ ...context, query: "plugins" })).toHaveLength(9);
    expect(await provider.search({ ...context, query: "tool" })).toHaveLength(6);
    expect(await provider.search({ ...context, query: "missing" })).toEqual([]);
    expect(harness.inspection.sdk.calls.every((call) => call.path === "plugins.list")).toBe(true);
  });
  it("disambiguates matching names beyond the limit and refreshes on the next query", async () => {
    const { provider, plugins } = await setup([
      installed({ id: "git", name: "Local Tools" }),
      ...Array.from({ length: 5 }, (_, i) =>
        installed({ id: `tool-${i}`, name: `Git Tools ${i}` }),
      ),
      installed({ id: "other", name: "local\tTOOLS", description: "Supports Git" }),
    ]);
    const rows = await provider.search({ ...context, query: "  GIT " });
    expect(rows).toHaveLength(6);
    expect(rows[0]?.subtitle).toBe("git · Plugin description");
    expect(rows.some((row) => row.id === "other")).toBe(false);
    plugins.splice(1);
    expect(await provider.search({ ...context, query: "tools" })).toMatchObject([
      { id: "git", subtitle: "Plugin description" },
    ]);
  });
  it("skips inventory for searches cancelled before dispatch", async () => {
    const { provider, harness } = await setup();
    const controller = new AbortController();
    const cancelled = { ...context, experimental_signal: controller.signal };
    const pending = provider.search(cancelled);
    controller.abort();
    expect(await pending).toEqual([]);
    expect(await provider.search(cancelled)).toEqual([]);
    expect(harness.inspection.sdk.callsTo("plugins.list")).toHaveLength(0);
  });
  it("releases a superseded search even when the SDK ignores cancellation", async () => {
    vi.useFakeTimers();
    const { provider, harness } = await setup();
    const controller = new AbortController();
    const read = Promise.withResolvers<{ plugins: InstalledPluginRecord[] }>();
    let signal: AbortSignal | undefined;
    harness.inspection.sdk.stub("plugins.list", (args: { signal: AbortSignal }) => {
      signal = args.signal;
      return read.promise;
    });
    const pending = provider.search({ ...context, experimental_signal: controller.signal });
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(false);
    controller.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(await pending).toEqual([]);
    harness.inspection.sdk.stub("plugins.list", async () => ({ plugins: [installed()] }));
    expect(await provider.search({ ...context, query: "git" })).toMatchObject([{ id: "github" }]);
    read.resolve({ plugins: [] });
  });
  it("resolves using current metadata and blocks removed or disabled targets", async () => {
    const { provider, plugins, harness } = await setup();
    const [item] = await provider.search(context);
    if (!item) throw new Error("Missing item");
    plugins[0]!.name = "Renamed GitHub";
    expect((await provider.resolve(item.id)).context).toContain('Name: "Renamed GitHub"');
    plugins[0]!.status = "error";
    await expect(provider.resolve(item.id)).rejects.toThrow(
      "Renamed GitHub is not running right now. Check it in Plugins settings, or remove #Renamed GitHub and send again.",
    );
    plugins[0]!.enabled = false;
    await expect(provider.resolve(item.id)).rejects.toThrow(
      "Renamed GitHub is turned off. Turn it on in Plugins settings, or remove #Renamed GitHub and send again.",
    );
    plugins.pop();
    await expect(provider.resolve(item.id)).rejects.toThrow("no longer installed");
    expect(harness.inspection.sdk.callsTo("plugins.list")).toHaveLength(5);
  });
  it("rejects malformed IDs without reading inventory", async () => {
    const { provider, harness } = await setup();
    await expect(provider.resolve("bad:identity")).rejects.toThrow("invalid");
    expect(harness.inspection.sdk.calls).toEqual([]);
  });
  it("isolates failed reads and gives a useful send error", async () => {
    const { provider, harness } = await setup();
    harness.inspection.sdk.stub("plugins.list", () => {
      throw new Error("private diagnostic");
    });
    expect(await provider.search(context)).toEqual([]);
    await expect(provider.resolve("github")).rejects.toThrow("could not be verified");
  });
  it("searches the last list while a read is slow or fails", async () => {
    vi.useFakeTimers();
    const { provider, harness } = await setup();
    expect(await provider.search(context)).toMatchObject([{ id: "github" }]);
    harness.inspection.sdk.stub("plugins.list", () => new Promise(() => {}));
    const slow = provider.search({ ...context, query: "git" });
    await vi.advanceTimersByTimeAsync(SDK_READ_TIMEOUT_MS);
    expect(await slow).toMatchObject([{ id: "github" }]);
    harness.inspection.sdk.stub("plugins.list", () => {
      throw new Error("offline");
    });
    expect(await provider.search({ ...context, query: "git" })).toMatchObject([{ id: "github" }]);
    expect(await provider.search({ ...context, query: "missing" })).toEqual([]);
  });
  it("bounds a stalled read and aborts its SDK request", async () => {
    vi.useFakeTimers();
    const { provider, harness } = await setup();
    let signal: AbortSignal | undefined;
    harness.inspection.sdk.stub("plugins.list", (args) => {
      signal = (args as { signal: AbortSignal }).signal;
      return new Promise(() => {});
    });
    const pending = provider.search(context);
    await vi.advanceTimersByTimeAsync(SDK_READ_TIMEOUT_MS);
    expect(await pending).toEqual([]);
    expect(signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
