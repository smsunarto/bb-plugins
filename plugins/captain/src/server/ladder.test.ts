import { describe, expect, test } from "vitest";
import { CAPTAIN_DEADLINE_MS, STALL_WAKE_AFTER_MS } from "./check.ts";
import {
  endsOnAgyQuotaNotice,
  FALLBACK_HEALTH_DEADLINE_MS,
  isRateLimit,
  RETRY_GRACE_MS,
} from "./fallback.ts";
import { rungEligibility } from "./ladder.ts";
import { FALLBACK_CHECK_BUDGET_MS, HEALTH_DEADLINE_MS } from "./rung-checks.ts";
import { MIGRATIONS, NOTICE } from "./store.ts";
import {
  captainHost,
  crewSpawns,
  deferred,
  newCaptain,
  SERVER_HOST,
  type CaptainHost,
  type FakeOptions,
  type FakePool,
} from "../../test/test-host.ts";

type Json = {
  ok: boolean;
  results: Record<string, unknown>[];
  blockers: { reason: string; fix: string }[];
};
const json = (stdout: string) => JSON.parse(stdout) as Json;
const FAR = 9_000_000_000_000;

/** Claude out for Opus and Fable: one account exhausted, one with both weekly family caps hit. */
const CLAUDE_CAPPED: FakePool = {
  routing: { claude: true, codex: true },
  accounts: [
    { provider: "claude", enabled: true, status: "exhausted" },
    {
      provider: "claude",
      enabled: true,
      status: "ready",
      familyWeekly: {
        opus: { utilization: 1, resetAt: FAR, status: "rejected" },
        fable: { utilization: 1, resetAt: FAR, status: "rejected" },
      },
    },
    { provider: "codex", enabled: true, status: "ready" },
  ],
};
const ALL_READY: FakePool = {
  routing: { claude: true, codex: true },
  accounts: [
    { provider: "claude", enabled: true, status: "ready" },
    { provider: "codex", enabled: true, status: "ready" },
  ],
};
const NONE_READY: FakePool = {
  routing: { claude: true, codex: true },
  accounts: [
    { provider: "claude", enabled: true, status: "exhausted" },
    { provider: "codex", enabled: false, status: "ready" },
  ],
};

async function ladderHost(pool: FakePool = ALL_READY, options?: FakeOptions) {
  const host = await captainHost(options);
  const captainId = await newCaptain(host);
  host.addTask("BBPLUGINS-1", { title: "Render PR images" });
  host.pool.status = pool;
  host.pushes.length = 0;
  host.tasks.calls.length = 0;
  const as = (argv: string[]) => host.harness.behavior.runCli(argv, { threadId: captainId });
  return { host, captainId, as };
}

const presetNamed = (host: CaptainHost, name: string) =>
  host.tasks.presets.find((preset) => preset.name === name);
const toCaptain = (host: CaptainHost, captainId: string) =>
  host.sent.filter((message) => message.threadId === captainId);

describe("rung eligibility", () => {
  test("a ready account counts only while its weekly cap for the rung's model family is not hit", () => {
    const now = 1_000;
    const rung = (model: string) => ({ providerId: "claude-code", model, reasoningLevel: "high" });
    expect(rungEligibility(rung("claude-opus-5-5"), CLAUDE_CAPPED, now)).toEqual({
      eligible: false,
      reason: "no ready claude account with opus left",
      kind: "pool",
    });
    expect(rungEligibility(rung("claude-sonnet-5-5"), CLAUDE_CAPPED, now)).toEqual({
      eligible: true,
    });
    // A cap whose reset has passed no longer holds the account back.
    expect(rungEligibility(rung("claude-opus-5-5"), CLAUDE_CAPPED, FAR + 1)).toEqual({
      eligible: true,
    });
    // A provider the pool does not route, or an unread pool, is never skipped.
    expect(
      rungEligibility(
        { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" },
        { routing: { codex: false }, accounts: [] },
        now,
      ),
    ).toEqual({ eligible: true });
    expect(rungEligibility(rung("claude-opus-5-5"), null, now)).toEqual({ eligible: true });
  });
});

const ANTIGRAVITY = {
  providerId: "acp-antigravity",
  model: "gemini-4-neon",
  reasoningLevel: "high",
};
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };

/** Set a Tasks preset's permission mode, as a user editing it in Tasks would. */
function setPermission(host: CaptainHost, name: string, mode: string) {
  const preset = presetNamed(host, name);
  if (preset === undefined) throw new Error(`no preset ${name}`);
  preset.permissionMode = mode;
}

/** Take a provider off one machine's list, or off every machine's. */
function dropProvider(host: CaptainHost, id: string, hostId?: string) {
  const list = (host.providerList.value ?? []).filter((provider) => provider.id !== id);
  if (hostId === undefined) host.providerList.value = list;
  else host.providerList.byHost[hostId] = list;
}

/** Disable a provider in bb's server-wide catalog (Settings -> Providers or its plugin). */
function disableProvider(host: CaptainHost, id: string, mode: "provider" | "plugin" = "provider") {
  const entry = host.providerCatalog.value?.find((provider) => provider.id === id);
  if (entry === undefined) throw new Error(`no catalog entry ${id}`);
  if (mode === "provider") entry.enabled = false;
  else entry.pluginEnabled = false;
}

/** Set a provider's readiness/auth state on one machine or on every machine. */
function setProviderState(
  host: CaptainHost,
  providerId: string,
  patch: Partial<{
    status:
      | "ready"
      | "unauthenticated"
      | "expired"
      | "not_installed"
      | "unsupported_version"
      | "unknown";
    loginCommand: string | null;
    localLoginCommand: string | null;
    statusMessage: string | null;
  }>,
  hostId?: string,
) {
  const source =
    hostId !== undefined && Object.hasOwn(host.providerStates.byHost, hostId)
      ? (host.providerStates.byHost[hostId] ?? [])
      : (host.providerStates.value ?? []);
  const next = [];
  for (const entry of source) {
    next.push(entry.providerId === providerId ? Object.assign({}, entry, patch) : { ...entry });
  }
  if (hostId === undefined) host.providerStates.value = next;
  else host.providerStates.byHost[hostId] = next;
}

describe("rungs on a provider the pool does not route, such as Antigravity", () => {
  test("dispatch starts an ACP rung when the pooled rungs are out, through its own preset", async () => {
    const { host, as } = await ladderHost(NONE_READY);
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        ANTIGRAVITY,
      ],
    });

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("started  rung 2 acp-antigravity gemini-4-neon high");
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({
        providerId: "acp-antigravity",
        model: "gemini-4-neon",
        reasoningLevel: "high",
        permissionMode: "full",
      }),
    ]);
    // Providers are read on the machine the thread spawns on: the project's default source.
    expect(host.providerList.reads).toEqual([SERVER_HOST]);
  });

  test("a rung whose provider lacks the role preset's permission mode is skipped, and a forced one refused", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    setPermission(host, "Implement", "auto");
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX],
    });

    const auto = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(auto.stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto`,
    );

    // Forcing the rung skips the pool, not bb: it refuses before Tasks starts a thread bb rejects.
    const forced = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "1",
      "--json",
    ]);
    expect(forced.exitCode).toBe(1);
    expect(json(forced.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason:
          "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto",
        fix: "set the Implement preset's permission to accept-edits or full, or use another rung",
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("a provider missing from a machine's list counts as unavailable; an unread list skips no rung", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX],
    });
    dropProvider(host, "acp-antigravity");

    const missing = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(missing.stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
    );

    const forced = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "1",
      "--json",
    ]);
    expect(json(forced.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
        fix: `install, enable or sign in to acp-antigravity on ${SERVER_HOST}, or use another rung`,
      },
    ]);

    // Every rung refused by bb: --rung would refuse too, so the fix does not offer it.
    dropProvider(host, "codex");
    const none = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(json(none.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}; rung 2 codex gpt-6-astra high: codex is not available on ${SERVER_HOST}`,
        fix: `rung 1: install, enable or sign in to acp-antigravity on ${SERVER_HOST}, or use another rung; rung 2: install, enable or sign in to codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
      },
    ]);

    host.providerList.value = null;
    const unread = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(unread.stdout).toContain("rung 1 acp-antigravity gemini-4-neon high");
  });

  test("providers are read on the machine the thread spawns on: the preset's machine, else the project's connected source", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", { role: "implement", rungs: [ANTIGRAVITY] });
    // Antigravity is missing on the server, present on the Mac where the repo lives.
    dropProvider(host, "acp-antigravity", SERVER_HOST);
    host.connectedHosts.add("host_mac");
    host.projectSources.set("proj_plugins", [
      { hostId: SERVER_HOST, isDefault: false },
      { hostId: "host_mac", isDefault: true },
    ]);

    const onMac = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(onMac.stdout).toContain("planned");
    expect(onMac.stdout).toContain("rung 1 acp-antigravity gemini-4-neon high");
    expect(host.providerList.reads).toEqual(["host_mac"]);

    // A preset pinned to a machine spawns there, wherever the project lives.
    const implement = presetNamed(host, "Implement");
    if (implement !== undefined) implement.machineId = SERVER_HOST;
    const pinned = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(json(pinned.stdout).results[0]?.["blockers"]).toEqual([
      expect.objectContaining({
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
      }),
    ]);

    // A known machine that is not connected is refused, as Tasks would refuse it.
    if (implement !== undefined) implement.machineId = "host_mac";
    host.connectedHosts.delete("host_mac");
    const asleep = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(json(asleep.stdout).results[0]?.["blockers"]).toEqual([
      expect.objectContaining({
        reason:
          "no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: host_mac is not connected",
      }),
    ]);
    if (implement !== undefined) implement.machineId = null;
    host.projectSources.set("proj_plugins", [{ hostId: "host_mac", isDefault: true }]);
    const noSource = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(json(noSource.stdout).results[0]?.["blockers"]).toEqual([
      expect.objectContaining({
        reason:
          "no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: no connected machine holds proj_plugins",
      }),
    ]);
  });

  test("a listed provider that is not available is skipped", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX],
    });
    const antigravity = host.providerList.value?.find((p) => p.id === "acp-antigravity");
    if (antigravity !== undefined) antigravity.available = false;

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);

    expect(result.stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
    );
  });

  test("dispatch reads each machine once per call, only for rungs a unit would start on", async () => {
    const { host, as } = await ladderHost(NONE_READY);
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        ANTIGRAVITY,
        CODEX,
      ],
    });
    // Rung 1's legacy preset lives on an offline Mac (remove Implement so legacy rung 1 applies); the pool skips rung 1, so it is never read.
    const implementTemplate = presetNamed(host, "Implement");
    host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");
    host.tasks.presets.push({
      ...implementTemplate,
      id: "preset_rung1",
      name: "Captain Implement · 1",
      machineId: "host_mac",
    } as never);
    host.connectedHosts.add("host_mac");
    host.providerList.byHost["host_mac"] = null;

    const first = await as([
      "dispatch",
      "BBPLUGINS-1",
      "BBPLUGINS-2",
      "--role",
      "Implement",
      "--json",
    ]);
    expect(json(first.stdout).results.map((entry) => entry["rung"])).toEqual([2, 2]);
    expect(host.providerList.reads).toEqual([SERVER_HOST]);
    expect(host.sdkReads).toEqual({ hostsList: 1, projectsGet: 1 });

    // Units that already have a live thread start nothing and read nothing.
    host.providerList.reads.length = 0;
    const again = await as(["dispatch", "BBPLUGINS-1", "BBPLUGINS-2", "--role", "Implement"]);
    expect(again.stdout).toContain("exists");
    expect(host.providerList.reads).toEqual([]);

    // --rung reads only the forced rung's machine.
    const forced = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "3",
      "--again",
      "--dry-run",
    ]);
    expect(forced.stdout).toContain("planned");
    expect(host.providerList.reads).toEqual([SERVER_HOST]);
  });

  test("a rung started while the role preset was auto follows it back to full", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    setPermission(host, "Implement", "auto");
    await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--rung", "2"]);
    expect(crewSpawns(host)[0]).toMatchObject({
      providerId: "codex",
      permissionMode: "auto",
    });

    setPermission(host, "Implement", "full");
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [
        { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" },
        ANTIGRAVITY,
      ],
    });
    const result = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "2",
      "--again",
    ]);

    expect(result.exitCode).toBe(0);
    expect(crewSpawns(host)[1]).toMatchObject({
      providerId: "acp-antigravity",
      permissionMode: "full",
    });
  });

  test("dispatch skips a disabled provider (Settings -> Providers or plugin) and refuses --rung on it", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX],
    });
    disableProvider(host, "acp-antigravity", "provider");

    const dryRun = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain(
      "rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
    );

    const started = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(started.exitCode).toBe(0);
    expect(json(started.stdout).results[0]).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "codex",
      skipped: ["rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled"],
    });

    const forced = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "1",
      "--again",
      "--json",
    ]);
    expect(forced.exitCode).toBe(1);
    expect(json(forced.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
        fix: "enable acp-antigravity in Settings → Providers, or use another rung",
      },
    ]);

    // A disabled provider is also skipped on a personal project whose spawn machine is unknown.
    host.projectKinds.set("proj_plugins", "personal");
    const implement = presetNamed(host, "Implement");
    if (implement !== undefined) implement.environmentKind = "project-default";
    const personal = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--again",
      "--dry-run",
    ]);
    expect(personal.exitCode).toBe(0);
    expect(personal.stdout).toContain(
      "rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
    );

    // Disabling the supplying plugin skips the provider as disabled too.
    host.projectKinds.set("proj_plugins", "standard");
    if (implement !== undefined) implement.environmentKind = "new-worktree";
    const entry = host.providerCatalog.value?.find((p) => p.id === "acp-antigravity");
    if (entry !== undefined) {
      entry.enabled = true;
      entry.pluginEnabled = false;
    }
    const pluginDisabled = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "1",
      "--again",
      "--json",
    ]);
    expect(pluginDisabled.exitCode).toBe(1);
    expect(json(pluginDisabled.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
        fix: "enable acp-antigravity (plugin Antigravity (ACP)) in Settings → Providers, or use another rung",
      },
    ]);
  });

  test("dispatch skips a signed-out or expired provider on the target host even when providers.list says available", async () => {
    const { host, as } = await ladderHost();
    const claude = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [CODEX, claude],
    });
    // Real bb's providers.list keeps available: true when codex/claude-code is unauthenticated on a host.
    setProviderState(host, "codex", {
      status: "unauthenticated",
      loginCommand: "codex login",
    });

    const dryRun = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain(
      `rung 2 claude-code claude-opus-5-5 high; skipped rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`,
    );

    const started = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(started.exitCode).toBe(0);
    expect(json(started.stdout).results[0]).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "claude-code",
      skipped: [`rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`],
    });

    const forced = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "1",
      "--again",
      "--json",
    ]);
    expect(forced.exitCode).toBe(1);
    expect(json(forced.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`,
        fix: `sign in to codex on ${SERVER_HOST} (run \`codex login\`), or use another rung`,
      },
    ]);

    // An expired session is also skipped as not signed in, checked on the target host.
    host.connectedHosts.add("host_mac");
    host.projectSources.set("proj_plugins", [{ hostId: "host_mac", isDefault: true }]);
    setProviderState(host, "codex", { status: "ready" });
    setProviderState(host, "codex", { status: "expired", loginCommand: "codex login" }, "host_mac");
    const expired = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--again",
      "--dry-run",
    ]);
    expect(expired.exitCode).toBe(0);
    expect(expired.stdout).toContain(
      "rung 2 claude-code claude-opus-5-5 high; skipped rung 1 codex gpt-6-astra high: codex is not signed in on host_mac (session expired)",
    );
  });

  test("dispatch still skips an unauthenticated codex rung when the readiness probe takes 3.2 s", async () => {
    const { host, as } = await ladderHost();
    const claude = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    host.pool.status = { routing: {}, accounts: [] };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [CODEX, claude],
    });
    setProviderState(host, "codex", {
      status: "unauthenticated",
      loginCommand: "codex login",
    });
    host.providerStates.hold = new Promise<void>((resolve) => {
      setTimeout(resolve, 3_200);
    });

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(result.exitCode).toBe(0);
    expect(json(result.stdout).results[0]).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "claude-code",
      skipped: [`rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`],
    });
  }, 10_000);

  test("when every rung is ineligible (disabled, not signed in, not connected, or pool), dispatch starts nothing and refuses with each rung's reason and fix", async () => {
    const { host, as } = await ladderHost(CLAUDE_CAPPED);
    const opus = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX, opus],
    });
    disableProvider(host, "acp-antigravity");
    setProviderState(host, "codex", { status: "unauthenticated", loginCommand: "codex login" });

    // 1. All rungs refused by bb or pool (keeps each bb rung's own fix plus the pool --rung hint).
    const withPool = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(withPool.exitCode).toBe(1);
    expect(json(withPool.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled; rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}; rung 3 claude-code claude-opus-5-5 high: no ready claude account with opus left`,
        fix: `rung 1: enable acp-antigravity in Settings → Providers, or use another rung; rung 2: sign in to codex on ${SERVER_HOST} (run \`codex login\`), or use another rung; bb captain dispatch BBPLUGINS-1 --role Implement --rung <n> to start on a rung the pool skipped anyway; bb pool status shows when accounts reset`,
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);

    // 2. Every rung refused by bb (disabled, not signed in, not connected -> each rung's fix, no --rung hint).
    // Remove the template row so the legacy rung preset supplies rung 3's offline machine.
    host.pool.status = { routing: {}, accounts: [] };
    const implementTemplate = presetNamed(host, "Implement");
    host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");
    host.tasks.presets.push({
      ...implementTemplate,
      id: "preset_rung3",
      name: "Captain Implement · 3",
      machineId: "host_mac",
    } as never);
    const allBb = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(allBb.exitCode).toBe(1);
    expect(json(allBb.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled; rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}; rung 3 claude-code claude-opus-5-5 high: host_mac is not connected`,
        fix: `rung 1: enable acp-antigravity in Settings → Providers, or use another rung; rung 2: sign in to codex on ${SERVER_HOST} (run \`codex login\`), or use another rung; rung 3: reconnect host_mac, or use another rung; or add a rung in Captain settings`,
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("provider state checks fail open when unread or unknown, skip not_installed/unsupported_version, and probe lazily once per (host, provider)", async () => {
    const { host, as } = await ladderHost();
    host.pool.status = { routing: {}, accounts: [] };
    host.addTask("BBPLUGINS-2", { title: "Check memoization" });
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [ANTIGRAVITY, CODEX],
    });

    // Disabled rung 1 is caught by catalog without probing providerStates for it;
    // two tasks in one dispatch share one catalog read and one providerStates read for rung 2.
    disableProvider(host, "acp-antigravity");
    const memo = await as([
      "dispatch",
      "BBPLUGINS-1",
      "BBPLUGINS-2",
      "--role",
      "Implement",
      "--dry-run",
    ]);
    expect(memo.exitCode).toBe(0);
    expect(host.providerCatalog.reads).toBe(1);
    expect(host.providerStates.reads).toEqual([{ hostId: SERVER_HOST, providerId: "codex" }]);

    // Re-enable Antigravity; unread providerStates fails open on dispatch (rung 1 picked, skipped empty).
    const cat = host.providerCatalog.value?.find((entry) => entry.id === "acp-antigravity");
    if (cat !== undefined) cat.enabled = true;
    host.providerStates.value = null;
    const unread = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--dry-run",
      "--json",
    ]);
    expect(unread.exitCode).toBe(0);
    expect(json(unread.stdout).results[0]).toMatchObject({
      state: "planned",
      rung: 1,
      providerId: "acp-antigravity",
      skipped: [],
    });

    // status: "unknown" fails open (e.g. a provider that does not report readiness).
    host.providerStates.value = [
      { providerId: "acp-antigravity", status: "unknown" },
      { providerId: "codex", status: "ready" },
    ];
    const unknown = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--dry-run",
      "--json",
    ]);
    expect(unknown.exitCode).toBe(0);
    expect(json(unknown.stdout).results[0]).toMatchObject({
      state: "planned",
      rung: 1,
      providerId: "acp-antigravity",
      skipped: [],
    });

    // maintenance.health: false skips the providerStates probe altogether.
    host.providerStates.reads.length = 0;
    const listed = host.providerList.value?.find((entry) => entry.id === "acp-antigravity");
    if (listed !== undefined) listed.reportsHealth = false;
    const noHealth = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--dry-run"]);
    expect(noHealth.exitCode).toBe(0);
    expect(host.providerStates.reads).toEqual([]);
    if (listed !== undefined) listed.reportsHealth = true;

    // not_installed and unsupported_version are skipped with specific reasons and fixes.
    host.providerStates.value = [
      { providerId: "acp-antigravity", status: "not_installed" },
      { providerId: "codex", status: "unsupported_version" },
    ];
    const broken = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    expect(broken.exitCode).toBe(1);
    expect(json(broken.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not installed on ${SERVER_HOST}; rung 2 codex gpt-6-astra high: codex is an unsupported version on ${SERVER_HOST}`,
        fix: `rung 1: install acp-antigravity on ${SERVER_HOST}, or use another rung; rung 2: update codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
      },
    ]);
  });
});

describe("bb captain dispatch on a ladder", () => {
  test("starts on the first rung with an eligible account, directly via threads.spawn, and says which", async () => {
    const { host, as } = await ladderHost(CLAUDE_CAPPED);

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(
      "started  rung 2 codex gpt-6-astra high; skipped rung 1 claude-code claude-opus-5-5 high: no ready claude account with opus left",
    );
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({
        providerId: "codex",
        model: "gpt-6-astra",
        reasoningLevel: "high",
        permissionMode: "full",
        environment: {
          type: "host",
          hostId: SERVER_HOST,
          workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
        },
      }),
    ]);
    expect(
      host.tasks.calls.filter((call) =>
        ["createPreset", "updatePreset", "delegate"].includes(call.method),
      ),
    ).toEqual([]);
    const threadId = result.stdout.trim().split(/\s{2,}/u)[1] ?? "";
    expect(host.server.store.crewRole(threadId)).toMatchObject({ role: "implement", rung: 2 });
  });

  test("--dry-run names the rung it would use and changes no preset", async () => {
    const { host, as } = await ladderHost(CLAUDE_CAPPED);

    const result = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Review",
      "--dry-run",
      "--base-branch",
      "crew/x",
    ]);

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(
      "BBPLUGINS-1  -  Review  planned  rung 2 codex gpt-6-astra high; skipped rung 1 claude-code claude-fable-5-2 high: no ready claude account with fable left · preset Captain Review · 2 · machine the repo's source machine · branch crew/x\n",
    );
    const writes = host.tasks.calls.filter((call) =>
      ["createPreset", "updatePreset", "delegate"].includes(call.method),
    );
    expect(writes).toEqual([]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("--rung forces a rung even when it is not eligible; a rung past the ladder is refused", async () => {
    const { host, as } = await ladderHost(CLAUDE_CAPPED);

    const forced = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--rung", "1"]);
    expect(forced.exitCode).toBe(0);
    expect(forced.stdout).toContain("started  rung 1 claude-code claude-opus-5-5 high (forced)");
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
      }),
    ]);

    const past = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--rung",
      "3",
      "--again",
    ]);
    expect(past.exitCode).not.toBe(0);
    expect(past.stdout + past.stderr).toContain("Implement's ladder has 2 rungs, not 3");
    expect(crewSpawns(host)).toHaveLength(1);
  });

  test("with no eligible rung it refuses, names each rung's reason, and starts nothing", async () => {
    const { host, as } = await ladderHost(NONE_READY);

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(json(result.stdout).results[0]?.["blockers"]).toEqual([
      {
        reason:
          "no rung of Implement's ladder can start now: rung 1 claude-code claude-opus-5-5 high: no ready claude account with opus left; rung 2 codex gpt-6-astra high: no ready codex account",
        fix: expect.stringContaining("--rung <n>"),
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("a rerun with no eligible rung reports the live thread as exists, not refused", async () => {
    const { host, as } = await ladderHost(ALL_READY);
    const first = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);
    expect(first.exitCode).toBe(0);
    host.pool.status = NONE_READY;

    const rerun = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);

    expect(rerun.exitCode).toBe(0);
    expect(rerun.stdout).toContain("exists");
    expect(crewSpawns(host)).toHaveLength(1);
  });

  test("a ladder saved in settings is what dispatch starts on; the shared Tasks preset is untouched", async () => {
    const { host, as } = await ladderHost();
    const shared = { ...presetNamed(host, "Implement") };
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [{ providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium" }],
    });
    const ladders = (await host.harness.behavior.callRpc("ladders", {})) as {
      roles: { role: string; custom: boolean; rungs: unknown[] }[];
    };
    expect(ladders.roles.find((entry) => entry.role === "implement")).toMatchObject({
      custom: true,
      rungs: [{ model: "claude-sonnet-5-5" }],
    });

    const result = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement"]);

    expect(result.stdout).toContain("rung 1 claude-code claude-sonnet-5-5 medium");
    expect(crewSpawns(host)[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-sonnet-5-5",
      reasoningLevel: "medium",
    });
    // Tasks' own Implement preset, which other dispatches use, keeps its model.
    expect(presetNamed(host, "Implement")).toEqual(shared);
    expect(
      host.tasks.calls.filter((call) => ["createPreset", "updatePreset"].includes(call.method)),
    ).toEqual([]);

    // A later ladder change updates the next spawn directly, still never touching Tasks presets.
    await host.harness.behavior.callRpc("setLadder", {
      role: "implement",
      rungs: [{ providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" }],
    });
    await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--again"]);
    expect(crewSpawns(host)[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-5-5",
      reasoningLevel: "low",
    });
    expect(presetNamed(host, "Implement")).toEqual(shared);
  });

  test("one dispatch of two tasks onto rung 2 starts both without creating rung presets in Tasks", async () => {
    const { host, as } = await ladderHost();
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    expect(presetNamed(host, "Captain Implement · 2")).toBeUndefined();

    const result = await as([
      "dispatch",
      "BBPLUGINS-1",
      "BBPLUGINS-2",
      "--role",
      "Implement",
      "--rung",
      "2",
      "--json",
    ]);

    expect(result.exitCode).toBe(0);
    expect(json(result.stdout).results.map((item) => item["state"])).toEqual([
      "started",
      "started",
    ]);
    expect(host.tasks.calls.filter((call) => call.method === "createPreset")).toEqual([]);
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
    ]);
  });

  test("two dispatch commands at once onto rung 2 both spawn cleanly with no preset collision", async () => {
    const { host, as } = await ladderHost();
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });

    const [one, two] = await Promise.all([
      as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--rung", "2"]),
      as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--rung", "2"]),
    ]);

    expect([one.exitCode, two.exitCode]).toEqual([0, 0]);
    expect(host.tasks.calls.filter((call) => call.method === "createPreset")).toEqual([]);
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
    ]);
  });
});

/** A dispatched Implement thread that then fails on a rate limit bb declined to retry. */
async function rateLimited(
  pool: FakePool,
  options: {
    rung?: string;
    decision?: "decline" | "retry" | "none";
    reported?: boolean;
    error?: unknown;
    /** The Implement ladder the thread starts on, saved before the dispatch. */
    ladder?: unknown[];
    hostOptions?: FakeOptions;
  } = {},
) {
  const setup = await ladderHost(ALL_READY, options.hostOptions);
  const { host, as } = setup;
  if (options.ladder !== undefined) {
    await host.harness.behavior.callRpc("setLadder", { role: "implement", rungs: options.ladder });
  }
  const argv = ["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"];
  const started = await as(options.rung === undefined ? argv : [...argv, "--rung", options.rung]);
  const failed = String(json(started.stdout).results[0]?.["thread"]);
  if (options.reported === true) host.report("BBPLUGINS-1", failed);
  host.setNow(host.now() + 1_000);
  host.updateThread(failed, { status: "error", updatedAt: host.now() });
  host.events.set(failed, [
    {
      type: "provider/error",
      createdAt: host.now(),
      data: options.error ?? {
        message: "Provider error",
        detail:
          "API Error: Request rejected (429) · No Account Pooler account is currently eligible.",
        errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
      },
    },
  ]);
  const decision = options.decision ?? "decline";
  if (decision !== "none") {
    host.retryDecisions.set(failed, {
      requestId: "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: FAR },
      decision:
        decision === "decline"
          ? { kind: "decline", reason: "beyond-maximum-wait" }
          : { kind: "retry", reason: "scheduled", sendAt: host.now() + 60_000 },
    });
  }
  host.pool.status = pool;
  host.sent.length = 0;
  return { ...setup, failed };
}

describe("rate-limit fallback", () => {
  test("restarts the task and role on the next eligible rung, archives the failed thread, and wakes the Captain once", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED);

    await host.server.check.pass();

    const restarts = crewSpawns(host).slice(1);
    expect(restarts).toEqual([
      expect.objectContaining({
        providerId: "codex",
        model: "gpt-6-astra",
        reasoningLevel: "high",
        permissionMode: "full",
        parentThreadId: captainId,
        senderThreadId: captainId,
        parentNotifications: "stuck",
        prompt: expect.stringContaining("# Role: Implement"),
        origin: "plugin",
        originPluginId: "captain",
      }),
    ]);
    expect(host.tasks.calls.filter((call) => call.method === "delegate")).toEqual([]);
    const restarted = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(restarted).not.toBe(failed);
    expect(host.server.store.crewRole(restarted)).toMatchObject({ role: "implement", rung: 2 });
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId).map((message) => message.senderThreadId)).toEqual([
      undefined,
    ]);
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      `[captain] BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 1 (claude-code claude-opus-5-5 high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);

    // A second pass, and a thread.failed nudge, find nothing left to do.
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("a pass cut off between the restart and the archive is finished by the next, without a second restart", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    host.archiveFails.add(failed);

    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toEqual([]);

    host.archiveFails.delete(failed);
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("a thread the Captain already dispatched by hand counts as the restart: no second start", async () => {
    const { host, as, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    const manual = await as([
      "dispatch",
      "BBPLUGINS-1",
      "--role",
      "Implement",
      "--again",
      "--json",
    ]);
    const manualId = String(json(manual.stdout).results[0]?.["thread"]);
    expect(manualId).not.toBe(failed);

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`as ${manualId} with the same brief`),
    ]);
  });

  test("after the last rung it wakes the Captain as blocked, starts nothing and keeps the failed thread", async () => {
    const { host, captainId, failed } = await rateLimited(NONE_READY, { rung: "2" });

    await host.server.check.pass();
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.threads.get(failed)?.archivedAt).toBeNull();
    const wakes = toCaptain(host, captainId).map((message) => message.text);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toMatch(
      new RegExp(
        `^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 2 \\(codex gpt-6-astra high\\), and no later rung`,
        "u",
      ),
    );
  });

  test("leaves a retry bb queued to bb, and waits out the grace when provider-retry has not decided", async () => {
    const queued = await rateLimited(CLAUDE_CAPPED, { decision: "retry" });
    await queued.host.server.check.pass();
    expect(crewSpawns(queued.host)).toHaveLength(1);
    expect(toCaptain(queued.host, queued.captainId)).toEqual([]);

    const undecided = await rateLimited(CLAUDE_CAPPED, { decision: "none" });
    await undecided.host.server.check.pass();
    expect(crewSpawns(undecided.host)).toHaveLength(1);
    undecided.host.setNow(undecided.host.now() + RETRY_GRACE_MS);
    await undecided.host.server.check.pass();
    expect(crewSpawns(undecided.host)).toHaveLength(2);
  });

  test("an ACP agent's quota error, which bb records as text with no errorInfo, restarts on the next rung", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
      error: ACP_QUOTA_ERROR,
    });

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`${failed} hit a provider rate limit on rung 1`),
    ]);
  });

  const OPUS = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
  const restartedRung = (host: CaptainHost) => {
    const restarted = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    return host.server.store.crewRole(restarted)?.rung;
  };

  test("passes over a rung bb would refuse: a provider lacking the role preset's mode, or missing", async () => {
    const mode = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    setPermission(mode.host, "Implement", "auto");
    await mode.host.server.check.pass();
    expect(restartedRung(mode.host)).toBe(3);
    expect(toCaptain(mode.host, mode.captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(
        "Skipped rung 2 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto.",
      ),
    ]);

    const missing = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    dropProvider(missing.host, "acp-antigravity");
    await missing.host.server.check.pass();
    expect(restartedRung(missing.host)).toBe(3);
  });

  test("never restarts onto a disabled or signed-out provider, skipping to the next eligible rung", async () => {
    const disabled = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    disableProvider(disabled.host, "acp-antigravity");
    await disabled.host.server.check.pass();
    expect(restartedRung(disabled.host)).toBe(3);
    expect(toCaptain(disabled.host, disabled.captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(
        "Skipped rung 2 acp-antigravity gemini-4-neon high: acp-antigravity is disabled.",
      ),
    ]);

    const signedOut = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, CODEX, ANTIGRAVITY] });
    setProviderState(signedOut.host, "codex", {
      status: "unauthenticated",
      loginCommand: "codex login",
    });
    await signedOut.host.server.check.pass();
    expect(restartedRung(signedOut.host)).toBe(3);
    expect(toCaptain(signedOut.host, signedOut.captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(
        `Skipped rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}.`,
      ),
    ]);
  });

  test("fails open when providerStates throws, returns missing rows, or on an unknown spawn place, so fallback still restarts", async () => {
    // 1. providerStates throws (null in test host): treated as unknown, restarts on rung 2.
    const throwsState = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    throwsState.host.providerStates.value = null;
    await throwsState.host.server.check.pass();
    expect(throwsState.host.server.store.fallback(throwsState.failed)).toMatchObject({ toRung: 2 });
    expect(restartedRung(throwsState.host)).toBe(2);

    // 2. providerStates returns no row for the candidate provider: treated as unknown, restarts on rung 2.
    const missingRow = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    missingRow.host.providerStates.value = [];
    await missingRow.host.server.check.pass();
    expect(missingRow.host.server.store.fallback(missingRow.failed)).toMatchObject({ toRung: 2 });
    expect(restartedRung(missingRow.host)).toBe(2);

    // 3. Unknown spawn place (personal project-default) stays unread: false even if catalog fails.
    const personal = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    personal.host.projectKinds.set("proj_plugins", "personal");
    const implement = presetNamed(personal.host, "Implement");
    if (implement !== undefined) implement.environmentKind = "project-default";
    personal.host.providerCatalog.value = null;
    await personal.host.server.check.pass();
    expect(personal.host.server.store.fallback(personal.failed)).toMatchObject({ toRung: 2 });
    expect(restartedRung(personal.host)).toBe(2);
  });

  test("a slow providerStates probe is capped inside the fallback budget and never makes the pass log check skipped", async () => {
    expect(HEALTH_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
    expect(FALLBACK_CHECK_BUDGET_MS).toBeLessThan(CAPTAIN_DEADLINE_MS);
    expect(FALLBACK_HEALTH_DEADLINE_MS).toBeLessThan(FALLBACK_CHECK_BUDGET_MS);

    const hung = deferred();
    const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
      hostOptions: {
        captainDeadlineMs: 400,
        fallbackCheck: { healthDeadlineMs: 60, totalBudgetMs: 120 },
      },
    });
    host.providerStates.hold = hung.promise;
    const pass = await host.server.check.pass();
    hung.resolve();

    expect(pass.skipped).toEqual([]);
    expect(host.logs().some((entry) => entry.message.includes("check skipped"))).toBe(false);
    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 2 });
    expect(restartedRung(host)).toBe(2);
  });

  test("aborting a pass after one fallback's wake is claimed stops the next spawn without losing either wake line", async () => {
    const { host, as, captainId, failed: first } = await rateLimited(CLAUDE_CAPPED);
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    host.pool.status = ALL_READY;
    const dispatchedSecond = await as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
    const second = String(json(dispatchedSecond.stdout).results[0]?.["thread"]);
    host.pool.status = CLAUDE_CAPPED;
    host.updateThread(second, { status: "error", updatedAt: host.now() });
    host.events.set(second, host.events.get(first) ?? []);
    host.retryDecisions.set(second, host.retryDecisions.get(first));

    // Abort the pass as soon as the first fallback claims its wake notice, before the second spawns.
    const passAbort = new AbortController();
    const originalClaim = host.server.store.claimNotice.bind(host.server.store);
    let claimedFirst: string | null = null;
    const firstKey = NOTICE.fallbackWake(first);
    const secondKey = NOTICE.fallbackWake(second);
    host.server.store.claimNotice = (key, at) => {
      const claimed = originalClaim(key, at);
      if (claimed && claimedFirst === null && (key === firstKey || key === secondKey)) {
        claimedFirst = key === firstKey ? first : second;
        passAbort.abort(new Error("pass deadline"));
      }
      return claimed;
    };

    await host.server.check.pass(passAbort.signal).catch(() => undefined);
    // Let the in-flight fallback loop settle after `withDeadline` rejected on abort.
    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(claimedFirst).not.toBeNull();
    const pending = claimedFirst === first ? second : first;
    // The second fallback was stopped before spawning, and the aborted pass released its claim instead of steering.
    expect(crewSpawns(host)).toHaveLength(3);
    expect(host.server.store.fallback(pending)?.newThreadId).toBeNull();
    expect(host.server.store.fallback(String(claimedFirst))?.wokeAt).toBeNull();
    expect(toCaptain(host, captainId)).toEqual([]);

    // The next pass finishes the second fallback and delivers both wakes without losing the first.
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(4);
    const wakes = toCaptain(host, captainId).map((message) => message.text);
    expect(wakes).toHaveLength(1);
    expect(wakes.join("\n")).toContain(`BBPLUGINS-1 Implement ${first}`);
    expect(wakes.join("\n")).toContain(`BBPLUGINS-2 Implement ${second}`);
  });

  test("opens nothing while presets or a provider list are unread, then picks the right rung on a later pass", async () => {
    for (const unread of ["providers", "presets"] as const) {
      const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      setPermission(host, "Implement", "auto");
      if (unread === "providers") host.providerList.value = null;
      else host.tasks.failing.add("listPresets");

      await host.server.check.pass();
      expect(host.server.store.fallback(failed)).toBeNull();
      expect(crewSpawns(host)).toHaveLength(1);
      expect(toCaptain(host, captainId)).toEqual([]);

      host.providerList.value = [
        { id: "claude-code", available: true, permissionModes: ["accept-edits", "auto", "full"] },
        { id: "codex", available: true, permissionModes: ["accept-edits", "auto", "full"] },
        { id: "acp-antigravity", available: true, permissionModes: ["accept-edits", "full"] },
      ];
      host.tasks.failing.delete("listPresets");
      await host.server.check.pass();
      expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 3 });
      expect(restartedRung(host)).toBe(3);
    }
  });

  test("waits while a candidate rung's machine or project cannot be read, then restarts", async () => {
    for (const failing of ["hosts.list", "projects.get"]) {
      const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      setPermission(host, "Implement", "auto");
      host.sdkFailing.add(failing);

      await host.server.check.pass();
      expect(host.server.store.fallback(failed)).toBeNull();
      expect(crewSpawns(host)).toHaveLength(1);

      host.sdkFailing.delete(failing);
      await host.server.check.pass();
      expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 3 });
    }
  });

  test("a rung pinned to a machine that is not connected is passed over", async () => {
    const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
    });
    const implementTemplate = presetNamed(host, "Implement");
    host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");
    host.tasks.presets.push({
      ...implementTemplate,
      id: "preset_rung2",
      name: "Captain Implement · 2",
      machineId: "host_mac",
    } as never);

    await host.server.check.pass();

    expect(host.server.store.fallback(failed)).toMatchObject({
      toRung: 3,
      skipped: ["rung 2 acp-antigravity gemini-4-neon high: host_mac is not connected"],
    });
  });

  test("reads only rungs after the failed one: an offline machine on a used rung blocks nothing", async () => {
    const used = await rateLimited(ALL_READY, { ladder: [OPUS, CODEX] });
    const implementTemplate = presetNamed(used.host, "Implement");
    used.host.tasks.presets = used.host.tasks.presets.filter(
      (preset) => preset.name !== "Implement",
    );
    used.host.tasks.presets.push({
      ...implementTemplate,
      id: "preset_rung1",
      name: "Captain Implement · 1",
      machineId: "host_mac",
    } as never);
    used.host.connectedHosts.add("host_mac");
    used.host.providerList.byHost["host_mac"] = null;
    await used.host.server.check.pass();
    expect(restartedRung(used.host)).toBe(2);
    expect(used.host.providerList.reads).not.toContain("host_mac");

    // After the last rung there is nothing to read: the Captain is woken as blocked.
    const last = await rateLimited(NONE_READY, { rung: "2", ladder: [OPUS, CODEX] });
    last.host.providerList.value = null;
    await last.host.server.check.pass();
    expect(toCaptain(last.host, last.captainId).map((message) => message.text)).toEqual([
      expect.stringMatching(/^\[captain\] Blocked: /u),
    ]);
  });

  test("one pass reads each machine and project once across every failed thread", async () => {
    const { host, as, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
    });
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    host.pool.status = ALL_READY;
    const second = await as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
    const other = String(json(second.stdout).results[0]?.["thread"]);
    host.pool.status = CLAUDE_CAPPED;
    host.updateThread(other, { status: "error", updatedAt: host.now() });
    host.events.set(other, host.events.get(failed) ?? []);
    host.retryDecisions.set(other, host.retryDecisions.get(failed));
    host.providerList.reads.length = 0;
    host.sdkReads.hostsList = 0;
    host.sdkReads.projectsGet = 0;

    await host.server.check.pass();

    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 2 });
    expect(host.server.store.fallback(other)).toMatchObject({ toRung: 2 });
    expect(host.providerList.reads).toEqual([SERVER_HOST]);
    expect(host.sdkReads).toEqual({ hostsList: 1, projectsGet: 1 });
  });

  test("with the role preset deleted, rungs are checked as Captain's role spec would make them", async () => {
    const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
    });
    dropProvider(host, "acp-antigravity");
    host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");

    await host.server.check.pass();

    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 3 });
  });

  test("reads Tasks' presets once per pass, for both picking the rung and starting it", async () => {
    const { host } = await rateLimited(CLAUDE_CAPPED);
    host.tasks.calls.length = 0;

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.tasks.calls.filter((call) => call.method === "listPresets")).toHaveLength(1);
  });

  test("a thread that reported before it failed is not restarted", async () => {
    const { host, captainId } = await rateLimited(CLAUDE_CAPPED, { reported: true });

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(toCaptain(host, captainId).filter((m) => m.text.includes("rate limit"))).toEqual([]);
  });
});

/** agy's quota notice as bb recorded it on crew thread thr_pymjzqpk2h (2026-11-29). */
const AGY_QUOTA_TEXT =
  "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h13m19s.\n";
const AGY = { providerId: "antigravity", model: "gemini-4-carbon", reasoningLevel: "high" };
/** A last rung of Codex with no ready account, so a fallback from rung 1 is blocked. */
const CODEX_OUT: FakePool = {
  routing: { codex: true },
  accounts: [{ provider: "codex", enabled: true, status: "exhausted" }],
};

type FakeEvent = NonNullable<ReturnType<CaptainHost["events"]["get"]>>[number];

/**
 * One turn as bb records it for agy, in the shape of thr_pymjzqpk2h's
 * events: `turn/started`, the last agentMessage's `item/completed` (none for
 * an interrupted or empty turn), then `turn/completed` on the same turn id.
 */
function turnEvents(turnId: string, text: string | null, at = 0): FakeEvent[] {
  const scope = { kind: "turn", turnId };
  const data = { providerThreadId: "a4a5733d-f7ae-4451-bf53-9dce350f30a4" };
  const item = { type: "agentMessage", id: `${turnId}-i1`, text };
  return [
    { type: "turn/started", createdAt: at - 5, scope, data },
    ...(text === null
      ? []
      : [{ type: "item/completed", createdAt: at, scope, data: { ...data, item } }]),
    { type: "turn/completed", createdAt: at, scope, data: { ...data, status: "completed" } },
  ];
}

/** Run the thread for one more turn that ends on `text`, and leave it idle. */
function runAgain(host: CaptainHost, threadId: string, turnId: string, text: string | null) {
  host.setNow(host.now() + 1_000);
  host.events.set(threadId, [
    ...(host.events.get(threadId) ?? []),
    ...turnEvents(turnId, text, host.now()),
  ]);
  host.updateThread(threadId, { status: "idle", updatedAt: host.now() });
}

/**
 * An Implement thread on the first-class Antigravity provider whose last turn
 * agy ended on its quota notice: no `provider/error`, and the thread idle.
 */
async function agyQuotaIdle(
  pool: FakePool,
  options: {
    reported?: boolean;
    lastText?: string;
    providerId?: string;
    /** A later turn's last message, or null for a later turn with no item. */
    laterTurn?: string | null;
    pendingInteraction?: boolean;
    /** Tasks keeps refusing the attach, so the thread stays never-attached crew. */
    unattached?: boolean;
    hostOptions?: FakeOptions;
  } = {},
) {
  const setup = await ladderHost(ALL_READY, options.hostOptions);
  const { host, as } = setup;
  await host.harness.behavior.callRpc("setLadder", {
    role: "implement",
    rungs: [{ ...AGY, providerId: options.providerId ?? AGY.providerId }, CODEX],
  });
  if (options.unattached === true) host.tasks.failing.add("taskThreadsAttach");
  await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
  const failed = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
  if (options.reported === true) host.report("BBPLUGINS-1", failed);
  host.setNow(host.now() + 1_000);
  host.events.set(failed, [
    ...turnEvents("da6422a8c2-t1", "Done.", host.now() - 700),
    ...turnEvents("da6422a8c2-t2", options.lastText ?? AGY_QUOTA_TEXT, host.now()),
  ]);
  if (options.laterTurn !== undefined) {
    runAgain(host, failed, "da6422a8c2-t3", options.laterTurn);
  }
  host.updateThread(failed, {
    status: "idle",
    updatedAt: host.now(),
    hasPendingInteraction: options.pendingInteraction === true,
  });
  host.pool.status = pool;
  host.sent.length = 0;
  return { ...setup, failed };
}

/**
 * Two Blocked wakes, one per quota turn, and the hold now open is the second
 * turn's own: its `held_seq` is the newest `turn/completed`, still held.
 */
function expectSecondBlocked(host: CaptainHost, captainId: string, failed: string) {
  const events = host.events.get(failed) ?? [];
  const secondSeq = events.findLastIndex((event) => event.type === "turn/completed");
  expect(crewSpawns(host)).toHaveLength(1);
  expect(host.server.store.fallback(failed)).toMatchObject({
    heldSeq: secondSeq,
    holdReleased: false,
  });
  const blocked = new RegExp(`^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed}`, "u");
  expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
    expect.stringMatching(blocked),
    expect.stringMatching(blocked),
  ]);
}

type StatusRows = { rows: { thread: string | null; state: string; note: string }[] };

describe("rate-limit fallback on an Antigravity quota turn left idle", () => {
  test("restarts on the next rung, archives the idle thread, and wakes the Captain once", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(ALL_READY);

    await host.server.check.pass();

    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({ providerId: "antigravity", model: "gemini-4-carbon" }),
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
    ]);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    const restarted = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      `[captain] BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 1 (antigravity gemini-4-carbon high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);

    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await host.server.check.pass();
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("after the last rung the thread is held as failed: one Blocked wake, even after a mark-read", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);

    await host.server.check.pass();
    // Opening the thread marks it read: bb bumps updatedAt, but no turn runs.
    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    await host.server.check.pass();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await host.server.check.pass();
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.threads.get(failed)?.archivedAt).toBeNull();
    const wakes = toCaptain(host, captainId).map((message) => message.text);
    expect(wakes).toEqual([
      expect.stringMatching(
        new RegExp(`^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed}`, "u"),
      ),
    ]);
  });

  test("a held thread reads as failed in status, tell --stalled skips it, and dispatch starts fresh", async () => {
    const { host, as, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);

    const status = JSON.parse((await as(["status", "--all", "--json"])).stdout) as StatusRows;
    expect(status.rows.find((row) => row.thread === failed)).toMatchObject({
      state: "failed",
      note: expect.stringContaining("quota reached; rate-limit fallback took it"),
    });

    host.sent.length = 0;
    await as(["tell", "--stalled", "--message", "Post your report."]);
    expect(host.sent.filter((message) => message.threadId === failed)).toEqual([]);

    const again = await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);
    const thread = String(json(again.stdout).results[0]?.["thread"]);
    expect(json(again.stdout).results[0]?.["state"]).toBe("started");
    expect(thread).not.toBe(failed);
    expect(crewSpawns(host)).toHaveLength(2);
  });

  test("a held thread that runs again is released, and stalls as before when it still does not report", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();
    expect(toCaptain(host, captainId)).toHaveLength(1);

    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await host.server.check.pass();
    // The blocked fallback closed with the hold: a later quota turn is judged afresh.
    expect(host.server.store.fallback(failed)).toBeNull();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    const wakes = toCaptain(host, captainId).map((message) => message.text);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toContain(failed);
  });

  test("the ACP route to agy falls back the same way (assumed: no ACP quota turn was observed)", async () => {
    // The event shape is the first-class provider's; agy over ACP may report a JSON-RPC error instead.
    const { host, failed } = await agyQuotaIdle(ALL_READY, { providerId: "acp-antigravity" });

    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
  });

  test("an idle thread that is not an agy quota turn is left to the stall check", async () => {
    const cases = [
      // A normal last message.
      await agyQuotaIdle(ALL_READY, { lastText: "Implemented the change; reporting now." }),
      // The notice quoted inside prose, not as agy's last line.
      await agyQuotaIdle(ALL_READY, {
        lastText: `The crew thread printed "${AGY_QUOTA_TEXT.trim()}" and went idle; fallback should catch it.`,
      }),
      // A provider that does not run agy.
      await agyQuotaIdle(ALL_READY, { providerId: "claude-code" }),
      // A thread that already reported.
      await agyQuotaIdle(ALL_READY, { reported: true }),
      // A thread run again after the quota turn, whose last turn ended normally.
      await agyQuotaIdle(ALL_READY, { laterTurn: "Resumed after the reset; tests pass." }),
      // An interrupted or empty later turn, with no item of its own after the quota turn.
      await agyQuotaIdle(ALL_READY, { laterTurn: null }),
      // A thread waiting on a question or approval.
      await agyQuotaIdle(ALL_READY, { pendingInteraction: true }),
    ];
    for (const { host, failed } of cases) {
      await host.server.check.pass();
      expect(crewSpawns(host)).toHaveLength(1);
      expect(host.threads.get(failed)?.archivedAt).toBeNull();
      expect(host.server.store.fallback(failed)).toBeNull();
    }
  });

  test("a held thread runs again into another quota: its own Blocked wake, and no stall wake", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();

    runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
    await host.server.check.pass();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await host.server.check.pass();
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.server.store.fallback(failed)?.heldSeq).not.toBeNull();
    const blocked = new RegExp(`^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed}`, "u");
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringMatching(blocked),
      expect.stringMatching(blocked),
    ]);
  });

  test("a never-attached held thread is not reused: dispatch starts a fresh one", async () => {
    const { host, as, captainId, failed } = await agyQuotaIdle(CODEX_OUT, { unattached: true });
    await host.server.check.pass();
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
    expect(host.tasks.taskThreads.some((row) => row.threadId === failed)).toBe(false);

    await as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--json"]);

    expect(crewSpawns(host)).toHaveLength(2);
    const fresh = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew"));
    expect(fresh).not.toBe(failed);
  });

  test("a hold check whose events read fails costs only that hold: another thread's stall still wakes", async () => {
    const { host, as, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    await as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
    const second = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host.setNow(host.now() + 1_000);
    host.events.set(second, turnEvents("db0000000-t1", "Still on it.", host.now()));
    host.updateThread(second, { status: "idle", updatedAt: host.now() });
    // A mark-read moves the held thread's updatedAt, so the pass reads its events, which fail.
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    host.eventsFail.add(failed);
    host.sent.length = 0;

    await host.server.check.pass();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await host.server.check.pass();

    const wakes = toCaptain(host, captainId).map((message) => message.text);
    expect(wakes).toEqual([
      expect.stringContaining(`stalled, no report since it fell due: BBPLUGINS-2 ${second}`),
    ]);
    expect(wakes[0]).not.toContain(failed);
    expect(host.server.store.fallback(failed)?.heldSeq).not.toBeNull();
    expect(
      host.logs().some((entry) => entry.message.includes(`fallback hold on ${failed} not checked`)),
    ).toBe(true);
  });

  test("a held thread that turns active, then idle with no new turn, gets no second Blocked", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();

    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "active", updatedAt: host.now() });
    await host.server.check.pass();
    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    await host.server.check.pass();
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.server.store.fallback(failed)).toMatchObject({ holdReleased: true });
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
  });

  test("a Blocked wake still owed when the thread runs again is sent once sending works", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    host.sendFails.add(captainId);
    await host.server.check.pass();

    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await host.server.check.pass();
    host.sendFails.delete(captainId);
    await host.server.check.pass();
    await host.server.check.pass();

    expect(crewSpawns(host)).toHaveLength(1);
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
  });

  test("a second quota turn after an unsent Blocked wake gets its own Blocked once sending works", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    host.sendFails.add(captainId);
    await host.server.check.pass();

    runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
    await host.server.check.pass();
    host.sendFails.delete(captainId);
    await host.server.check.pass();
    await host.server.check.pass();
    await host.server.check.pass();

    expectSecondBlocked(host, captainId, failed);
  });

  test.each([
    { sentBefore: false, when: "still unsent at the upgrade" },
    { sentBefore: true, when: "sent before the upgrade" },
  ])(
    "a hold an earlier version stamped checked, its wake $when, is read again after the upgrade",
    async ({ sentBefore }) => {
      const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
      host.sendFails.add(captainId);
      await host.server.check.pass();
      runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
      await host.server.check.pass();

      // What the version before BBP-231 saved at this point: the released hold stamped checked.
      const db = host.bb.storage.database();
      db.prepare("UPDATE fallbacks SET held_checked_at = ? WHERE failed_thread_id = ?").run(
        host.threads.get(failed)?.updatedAt,
        failed,
      );
      if (sentBefore) {
        // The earlier version then sent the owed wake, and kept skipping the hold.
        host.sendFails.delete(captainId);
        await host.server.check.pass();
        expect(host.server.store.fallback(failed)?.wokeAt).toEqual(expect.any(Number));
      }
      db.prepare("DELETE FROM _bb_migrations WHERE id = ?").run(
        MIGRATIONS.findIndex((sql) => sql.includes("fallback_hold_recheck_owed")),
      );
      await host.reload();
      host.sendFails.delete(captainId);
      await host.server.check.pass();
      await host.server.check.pass();
      await host.server.check.pass();

      expectSecondBlocked(host, captainId, failed);
    },
  );

  test("a turn a closed hold already answered is never judged again, even when read as the newest", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await host.server.check.pass();
    const answered = host.events.get(failed) ?? [];
    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await host.server.check.pass();
    expect(host.server.store.fallback(failed)).toBeNull();

    // No live flow reads the held turn as newest after a close, since a close needs a later
    // turn: an events read that has lost the later turn stands in for one, keeping seqs.
    host.events.set(failed, answered);
    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    await host.server.check.pass();
    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    await host.server.check.pass();

    expect(host.server.store.fallback(failed)).toBeNull();
    expect(
      toCaptain(host, captainId).filter((message) => message.text.includes("Blocked:")),
    ).toHaveLength(1);
  });

  test("hold checks that hang stop at their budget, so the pass still sends its stall wakes", async () => {
    const { host, as, captainId } = await agyQuotaIdle(CODEX_OUT, {
      hostOptions: {
        captainDeadlineMs: 1_000,
        fallbackCheck: { holdReadDeadlineMs: 300, holdReadsBudgetMs: 400 },
      },
    });
    for (let n = 2; n <= 16; n++) {
      host.addTask(`BBPLUGINS-${n}`, { title: `Task ${n}` });
      await as(["dispatch", `BBPLUGINS-${n}`, "--role", "Implement", "--json"]);
      const id = [...host.threads.keys()].findLast((key) => key.startsWith("thr_crew")) ?? "";
      host.events.set(id, turnEvents(`dc${n}-t1`, AGY_QUOTA_TEXT, host.now()));
      host.updateThread(id, { status: "idle", updatedAt: host.now() });
    }
    await host.server.check.pass();
    const held = [...host.threads.keys()].filter(
      (id) => host.server.store.fallback(id)?.heldSeq != null,
    );
    expect(held).toHaveLength(16);

    host.addTask("BBPLUGINS-17", { title: "Fix the sidebar" });
    await as(["dispatch", "BBPLUGINS-17", "--role", "Implement", "--json"]);
    const stalling = [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";
    host.setNow(host.now() + 1_000);
    host.events.set(stalling, turnEvents("dd17-t1", "Still on it.", host.now()));
    host.updateThread(stalling, { status: "idle", updatedAt: host.now() });
    // Every held thread was opened since its last check, and its events read hangs.
    for (const id of held) {
      host.updateThread(id, { status: "idle", updatedAt: host.now() });
      host.eventsHang.add(id);
    }
    host.sent.length = 0;

    await host.server.check.pass();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    const pass = await host.server.check.pass();

    expect(pass.skipped).toEqual([]);
    expect(toCaptain(host, captainId).map((message) => message.text)).toEqual([
      expect.stringContaining(`stalled, no report since it fell due: BBPLUGINS-17 ${stalling}`),
    ]);
  });

  test("a judged idle thread costs no events read until its updatedAt moves", async () => {
    const { host, failed } = await agyQuotaIdle(ALL_READY, { lastText: "Reporting now." });
    const readFailed = () =>
      host.logs().filter((entry) => entry.message.includes(`events of ${failed} failed`)).length;
    await host.server.check.pass();
    expect(host.server.store.agyJudgedAt(failed)).toBe(host.now());

    // Any events read now fails and is logged; an unchanged thread must not read.
    host.eventsFail.add(failed);
    await host.server.check.pass();
    expect(readFailed()).toBe(0);

    host.setNow(host.now() + 1_000);
    host.updateThread(failed, { status: "idle", updatedAt: host.now() });
    await host.server.check.pass();
    expect(readFailed()).toBe(1);
    expect(crewSpawns(host)).toHaveLength(1);
  });
});

describe("endsOnAgyQuotaNotice", () => {
  test("matches agy's notice as the message's last line, alone or after streamed text", () => {
    expect(endsOnAgyQuotaNotice(AGY_QUOTA_TEXT)).toBe(true);
    expect(
      endsOnAgyQuotaNotice(`\n\nWaiting for the review lenses to report back.${AGY_QUOTA_TEXT}`),
    ).toBe(true);
    expect(endsOnAgyQuotaNotice(`${AGY_QUOTA_TEXT}${AGY_QUOTA_TEXT}`)).toBe(true);
    expect(endsOnAgyQuotaNotice(`${AGY_QUOTA_TEXT}\nResumed after the reset.`)).toBe(false);
    expect(endsOnAgyQuotaNotice("Revived the coordinator after the earlier quota stop.")).toBe(
      false,
    );
    expect(endsOnAgyQuotaNotice("")).toBe(false);
  });
});

/**
 * The `provider/error` data bb recorded on a test instance (bb 0.50.1) when an
 * ACP agent answered `session/prompt` with a JSON-RPC error. The envelope is
 * bb's real one; the text is the quota message the Antigravity CLI (`agy`)
 * ships, served by a stand-in agent because no real quota error was observed.
 */
const ACP_QUOTA_ERROR = {
  providerThreadId: "fake-346648-1",
  message: "Provider error",
  detail: "Internal error: You have exhausted your quota on this model.",
};

describe("isRateLimit", () => {
  test("reads quota wording only from errors no provider classified", () => {
    expect(isRateLimit(ACP_QUOTA_ERROR)).toBe(true);
    for (const detail of [
      "Internal error: RESOURCE_EXHAUSTED",
      "googleapi: Too Many Requests",
      "model gemini-4-neon is out of quota until 2026-11-26T00:00:00Z",
      "Rate limit reached, try again later",
    ]) {
      expect(isRateLimit({ message: "Provider error", detail })).toBe(true);
    }
    // Other ACP failures are not rate limits, even when agy's stderr mentions its /quota command.
    expect(
      isRateLimit({
        message: "Provider error",
        detail:
          'ACP agent "agy" exited unexpectedly (code 1): printmode.go:332] Print mode: running slash command /quota\npanic: runtime error',
      }),
    ).toBe(false);
    // A provider that classified its error is believed, even when its text reads like a quota.
    expect(
      isRateLimit({
        message: "Provider error",
        detail: ACP_QUOTA_ERROR.detail,
        errorInfo: { category: "max-output-tokens", providerCode: null, httpStatusCode: null },
      }),
    ).toBe(false);
  });
});
