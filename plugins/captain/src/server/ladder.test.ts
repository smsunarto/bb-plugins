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
  captainSession,
  crewSpawns,
  deferred,
  lastCrew,
  newCaptain,
  parseCliJson as json,
  SERVER_HOST,
  type CaptainHost,
  type FakeOptions,
  type FakePool,
} from "../../test/test-host.ts";

const FAR = 9_000_000_000_000;
const OPUS = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const ANTIGRAVITY = {
  providerId: "acp-antigravity",
  model: "gemini-4-neon",
  reasoningLevel: "high",
};
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
const UNROUTED: FakePool = { routing: {}, accounts: [] };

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

const presetNamed = (host: CaptainHost, name: string) =>
  host.tasks.presets.find((preset) => preset.name === name);
const setPreset = (host: CaptainHost, name: string, patch: Record<string, unknown>) => {
  const preset = presetNamed(host, name);
  if (preset === undefined) throw new Error(`no preset ${name}`);
  Object.assign(preset, patch);
};
const toCaptain = (host: CaptainHost, captainId: string) =>
  host.sent.filter((message) => message.threadId === captainId);
const captainTexts = (host: CaptainHost, captainId: string) =>
  toCaptain(host, captainId).map((message) => message.text);
const firstResult = (res: { stdout: string }) => json(res.stdout).results[0];
const blockersOf = (res: { stdout: string }) => firstResult(res)?.["blockers"];
const taskCalls = (host: CaptainHost, ...methods: string[]) =>
  host.tasks.calls.filter((call) => methods.includes(call.method));
const restartedRung = (host: CaptainHost) => host.server.store.crewRole(lastCrew(host))?.rung;
const touchThread = (
  host: CaptainHost,
  threadId: string,
  status: "idle" | "active" | "error" = "idle",
  deltaMs = 1_000,
) => {
  if (deltaMs > 0) host.setNow(host.now() + deltaMs);
  host.updateThread(threadId, { status, updatedAt: host.now() });
};
async function passN(host: CaptainHost, count = 1) {
  let last!: Awaited<ReturnType<typeof host.server.check.pass>>;
  for (let i = 0; i < count; i++) last = await host.server.check.pass();
  return last;
}
const blockedLine = (failed: string) =>
  expect.stringMatching(new RegExp(`^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed}`, "u"));

async function ladderHost(pool: FakePool = ALL_READY, options?: FakeOptions) {
  const session = await captainSession({
    ...options,
    tasks: [{ key: "BBPLUGINS-1", title: "Render PR images" }],
  });
  const { host, as, rpc } = session;
  host.pool.status = pool;
  host.pushes.length = 0;
  host.tasks.calls.length = 0;
  const setLadder = (rungs: unknown[], role = "implement") => rpc("setLadder", { role, rungs });
  const impl = (...extra: string[]) =>
    as(["dispatch", "BBPLUGINS-1", "--role", "Implement", ...extra]);
  return { ...session, setLadder, impl };
}

/** Replace the shared Implement preset with a legacy rung preset pinned to `machineId`. */
function pinLegacyRungPreset(host: CaptainHost, rung: number, machineId: string) {
  const template = presetNamed(host, "Implement");
  host.tasks.presets = host.tasks.presets.filter((preset) => preset.name !== "Implement");
  host.tasks.presets.push({
    ...template,
    id: `preset_rung${rung}`,
    name: `Captain Implement · ${rung}`,
    machineId,
  } as never);
}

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

/** Set a Tasks preset's permission mode, as a user editing it in Tasks would. */
const setPermission = (host: CaptainHost, name: string, permissionMode: string) =>
  setPreset(host, name, { permissionMode });

/** Take a provider off one machine's list, or off every machine's. */
function dropProvider(host: CaptainHost, id: string, hostId?: string) {
  const list = (host.providerList.value ?? []).filter((provider) => provider.id !== id);
  if (hostId === undefined) host.providerList.value = list;
  else host.providerList.byHost[hostId] = list;
}

function setCatalog(
  host: CaptainHost,
  id: string,
  patch: Partial<{ enabled: boolean; pluginEnabled: boolean }>,
) {
  const entry = host.providerCatalog.value?.find((provider) => provider.id === id);
  if (entry === undefined) throw new Error(`no catalog entry ${id}`);
  Object.assign(entry, patch);
}

/** Disable a provider in bb's server-wide catalog (Settings -> Providers or its plugin). */
const disableProvider = (host: CaptainHost, id: string, mode: "provider" | "plugin" = "provider") =>
  setCatalog(host, id, mode === "provider" ? { enabled: false } : { pluginEnabled: false });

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
  const next = source.map((entry) =>
    entry.providerId === providerId ? Object.assign({}, entry, patch) : Object.assign({}, entry),
  );
  if (hostId === undefined) host.providerStates.value = next;
  else host.providerStates.byHost[hostId] = next;
}

describe("rungs on a provider the pool does not route, such as Antigravity", () => {
  test("dispatch starts an ACP rung when the pooled rungs are out, through its own preset", async () => {
    const { host, setLadder, impl } = await ladderHost(NONE_READY);
    await setLadder([OPUS, ANTIGRAVITY]);

    const result = await impl();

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
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    setPermission(host, "Implement", "auto");
    await setLadder([ANTIGRAVITY, CODEX]);

    const auto = await impl("--dry-run");
    expect(auto.stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto`,
    );

    // Forcing the rung skips the pool, not bb: it refuses before Tasks starts a thread bb rejects.
    const forced = await impl("--rung", "1", "--json");
    expect(forced.exitCode).toBe(1);
    expect(blockersOf(forced)).toEqual([
      {
        reason:
          "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto",
        fix: "set the Implement preset's permission to accept-edits or full, or use another rung",
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("a provider missing from a machine's list counts as unavailable; an unread list skips no rung", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([ANTIGRAVITY, CODEX]);
    dropProvider(host, "acp-antigravity");

    expect((await impl("--dry-run")).stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
    );

    expect(blockersOf(await impl("--rung", "1", "--json"))).toEqual([
      {
        reason: `rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
        fix: `install, enable or sign in to acp-antigravity on ${SERVER_HOST}, or use another rung`,
      },
    ]);

    // Every rung refused by bb: --rung would refuse too, so the fix does not offer it.
    dropProvider(host, "codex");
    expect(blockersOf(await impl("--json"))).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}; rung 2 codex gpt-6-astra high: codex is not available on ${SERVER_HOST}`,
        fix: `rung 1: install, enable or sign in to acp-antigravity on ${SERVER_HOST}, or use another rung; rung 2: install, enable or sign in to codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
      },
    ]);

    host.providerList.value = null;
    expect((await impl("--dry-run")).stdout).toContain("rung 1 acp-antigravity gemini-4-neon high");
  });

  test("providers are read on the machine the thread spawns on: the preset's machine, else the project's connected source", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([ANTIGRAVITY]);
    // Antigravity is missing on the server, present on the Mac where the repo lives.
    dropProvider(host, "acp-antigravity", SERVER_HOST);
    host.connectedHosts.add("host_mac");
    host.projectSources.set("proj_plugins", [
      { hostId: SERVER_HOST, isDefault: false },
      { hostId: "host_mac", isDefault: true },
    ]);

    const onMac = await impl("--dry-run");
    expect(onMac.stdout).toContain("planned");
    expect(onMac.stdout).toContain("rung 1 acp-antigravity gemini-4-neon high");
    expect(host.providerList.reads).toEqual(["host_mac"]);

    const expectReason = async (reason: string) =>
      expect(blockersOf(await impl("--json"))).toEqual([expect.objectContaining({ reason })]);

    // A preset pinned to a machine spawns there, wherever the project lives.
    setPreset(host, "Implement", { machineId: SERVER_HOST });
    await expectReason(
      `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
    );

    // A known machine that is not connected is refused, as Tasks would refuse it.
    setPreset(host, "Implement", { machineId: "host_mac" });
    host.connectedHosts.delete("host_mac");
    await expectReason(
      "no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: host_mac is not connected",
    );

    setPreset(host, "Implement", { machineId: null });
    host.projectSources.set("proj_plugins", [{ hostId: "host_mac", isDefault: true }]);
    await expectReason(
      "no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: no connected machine holds proj_plugins",
    );
  });

  test("a listed provider that is not available is skipped", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([ANTIGRAVITY, CODEX]);
    const antigravity = host.providerList.value?.find((p) => p.id === "acp-antigravity");
    if (antigravity !== undefined) antigravity.available = false;

    const result = await impl("--dry-run");

    expect(result.stdout).toContain(
      `rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not available on ${SERVER_HOST}`,
    );
  });

  test("dispatch reads each machine once per call, only for rungs a unit would start on", async () => {
    const { host, as, setLadder, impl } = await ladderHost(NONE_READY);
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    await setLadder([OPUS, ANTIGRAVITY, CODEX]);
    // Rung 1's legacy preset lives on an offline Mac (remove Implement so legacy rung 1 applies); the pool skips rung 1, so it is never read.
    pinLegacyRungPreset(host, 1, "host_mac");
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
    const forced = await impl("--rung", "3", "--again", "--dry-run");
    expect(forced.stdout).toContain("planned");
    expect(host.providerList.reads).toEqual([SERVER_HOST]);
  });

  test("a rung started while the role preset was auto follows it back to full", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    setPermission(host, "Implement", "auto");
    await impl("--rung", "2");
    expect(crewSpawns(host)[0]).toMatchObject({ providerId: "codex", permissionMode: "auto" });

    setPermission(host, "Implement", "full");
    await setLadder([OPUS, ANTIGRAVITY]);
    const result = await impl("--rung", "2", "--again");

    expect(result.exitCode).toBe(0);
    expect(crewSpawns(host)[1]).toMatchObject({
      providerId: "acp-antigravity",
      permissionMode: "full",
    });
  });

  test("dispatch skips a disabled provider (Settings -> Providers or plugin) and refuses --rung on it", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([ANTIGRAVITY, CODEX]);
    disableProvider(host, "acp-antigravity", "provider");

    const dryRun = await impl("--dry-run");
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain(
      "rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
    );

    const started = await impl("--json");
    expect(started.exitCode).toBe(0);
    expect(firstResult(started)).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "codex",
      skipped: ["rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled"],
    });

    const forced = await impl("--rung", "1", "--again", "--json");
    expect(forced.exitCode).toBe(1);
    expect(blockersOf(forced)).toEqual([
      {
        reason: "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
        fix: "enable acp-antigravity in Settings → Providers, or use another rung",
      },
    ]);

    // A disabled provider is also skipped on a personal project whose spawn machine is unknown.
    host.projectKinds.set("proj_plugins", "personal");
    setPreset(host, "Implement", { environmentKind: "project-default" });
    const personal = await impl("--again", "--dry-run");
    expect(personal.exitCode).toBe(0);
    expect(personal.stdout).toContain(
      "rung 2 codex gpt-6-astra high; skipped rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
    );

    // Disabling the supplying plugin skips the provider as disabled too.
    host.projectKinds.set("proj_plugins", "standard");
    setPreset(host, "Implement", { environmentKind: "new-worktree" });
    setCatalog(host, "acp-antigravity", { enabled: true, pluginEnabled: false });
    const pluginDisabled = await impl("--rung", "1", "--again", "--json");
    expect(pluginDisabled.exitCode).toBe(1);
    expect(blockersOf(pluginDisabled)).toEqual([
      {
        reason: "rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled",
        fix: "enable acp-antigravity (plugin Antigravity (ACP)) in Settings → Providers, or use another rung",
      },
    ]);
  });

  test("dispatch skips a signed-out or expired provider on the target host even when providers.list says available", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([CODEX, OPUS]);
    // Real bb's providers.list keeps available: true when codex/claude-code is unauthenticated on a host.
    setProviderState(host, "codex", { status: "unauthenticated", loginCommand: "codex login" });

    const dryRun = await impl("--dry-run");
    expect(dryRun.exitCode).toBe(0);
    expect(dryRun.stdout).toContain(
      `rung 2 claude-code claude-opus-5-5 high; skipped rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`,
    );

    const started = await impl("--json");
    expect(started.exitCode).toBe(0);
    expect(firstResult(started)).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "claude-code",
      skipped: [`rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`],
    });

    const forced = await impl("--rung", "1", "--again", "--json");
    expect(forced.exitCode).toBe(1);
    expect(blockersOf(forced)).toEqual([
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
    const expired = await impl("--again", "--dry-run");
    expect(expired.exitCode).toBe(0);
    expect(expired.stdout).toContain(
      "rung 2 claude-code claude-opus-5-5 high; skipped rung 1 codex gpt-6-astra high: codex is not signed in on host_mac (session expired)",
    );
  });

  test("dispatch still skips an unauthenticated codex rung when the readiness probe takes 3.2 s", async () => {
    const { host, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([CODEX, OPUS]);
    setProviderState(host, "codex", { status: "unauthenticated", loginCommand: "codex login" });
    host.providerStates.hold = new Promise<void>((resolve) => {
      setTimeout(resolve, 3_200);
    });

    const result = await impl("--json");
    expect(result.exitCode).toBe(0);
    expect(firstResult(result)).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "claude-code",
      skipped: [`rung 1 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}`],
    });
  }, 10_000);

  test("when every rung is ineligible (disabled, not signed in, not connected, or pool), dispatch starts nothing and refuses with each rung's reason and fix", async () => {
    const { host, setLadder, impl } = await ladderHost(CLAUDE_CAPPED);
    await setLadder([ANTIGRAVITY, CODEX, OPUS]);
    disableProvider(host, "acp-antigravity");
    setProviderState(host, "codex", { status: "unauthenticated", loginCommand: "codex login" });

    // 1. All rungs refused by bb or pool (keeps each bb rung's own fix plus the pool --rung hint).
    const withPool = await impl("--json");
    expect(withPool.exitCode).toBe(1);
    expect(blockersOf(withPool)).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled; rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}; rung 3 claude-code claude-opus-5-5 high: no ready claude account with opus left`,
        fix: `rung 1: enable acp-antigravity in Settings → Providers, or use another rung; rung 2: sign in to codex on ${SERVER_HOST} (run \`codex login\`), or use another rung; bb captain dispatch BBPLUGINS-1 --role Implement --rung <n> to start on a rung the pool skipped anyway; bb pool status shows when accounts reset`,
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);

    // 2. Every rung refused by bb (disabled, not signed in, not connected -> each rung's fix, no --rung hint).
    // Remove the template row so the legacy rung preset supplies rung 3's offline machine.
    host.pool.status = UNROUTED;
    pinLegacyRungPreset(host, 3, "host_mac");
    const allBb = await impl("--json");
    expect(allBb.exitCode).toBe(1);
    expect(blockersOf(allBb)).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is disabled; rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}; rung 3 claude-code claude-opus-5-5 high: host_mac is not connected`,
        fix: `rung 1: enable acp-antigravity in Settings → Providers, or use another rung; rung 2: sign in to codex on ${SERVER_HOST} (run \`codex login\`), or use another rung; rung 3: reconnect host_mac, or use another rung; or add a rung in Captain settings`,
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("provider state checks fail open when unread or unknown, skip not_installed/unsupported_version, and probe lazily once per (host, provider)", async () => {
    const { host, as, setLadder, impl } = await ladderHost(UNROUTED);
    host.addTask("BBPLUGINS-2", { title: "Check memoization" });
    await setLadder([ANTIGRAVITY, CODEX]);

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
    setCatalog(host, "acp-antigravity", { enabled: true });
    for (const states of [
      null,
      // status: "unknown" fails open (e.g. a provider that does not report readiness).
      [
        { providerId: "acp-antigravity", status: "unknown" as const },
        { providerId: "codex", status: "ready" as const },
      ],
    ]) {
      host.providerStates.value = states;
      const res = await impl("--dry-run", "--json");
      expect(res.exitCode).toBe(0);
      expect(firstResult(res)).toMatchObject({
        state: "planned",
        rung: 1,
        providerId: "acp-antigravity",
        skipped: [],
      });
    }

    // maintenance.health: false skips the providerStates probe altogether.
    host.providerStates.reads.length = 0;
    const listed = host.providerList.value?.find((entry) => entry.id === "acp-antigravity");
    if (listed !== undefined) listed.reportsHealth = false;
    expect((await impl("--dry-run")).exitCode).toBe(0);
    expect(host.providerStates.reads).toEqual([]);
    if (listed !== undefined) listed.reportsHealth = true;

    // not_installed and unsupported_version are skipped with specific reasons and fixes.
    host.providerStates.value = [
      { providerId: "acp-antigravity", status: "not_installed" },
      { providerId: "codex", status: "unsupported_version" },
    ];
    const broken = await impl("--json");
    expect(broken.exitCode).toBe(1);
    expect(blockersOf(broken)).toEqual([
      {
        reason: `no rung of Implement's ladder can start now: rung 1 acp-antigravity gemini-4-neon high: acp-antigravity is not installed on ${SERVER_HOST}; rung 2 codex gpt-6-astra high: codex is an unsupported version on ${SERVER_HOST}`,
        fix: `rung 1: install acp-antigravity on ${SERVER_HOST}, or use another rung; rung 2: update codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
      },
    ]);
  });
});

describe("bb captain dispatch on a ladder", () => {
  test("starts on the first rung with an eligible account, directly via threads.spawn, and says which", async () => {
    const { host, impl } = await ladderHost(CLAUDE_CAPPED);

    const result = await impl();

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
    expect(taskCalls(host, "createPreset", "updatePreset", "delegate")).toEqual([]);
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
    expect(taskCalls(host, "createPreset", "updatePreset", "delegate")).toEqual([]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("--rung forces a rung even when it is not eligible; a rung past the ladder is refused", async () => {
    const { host, impl } = await ladderHost(CLAUDE_CAPPED);

    const forced = await impl("--rung", "1");
    expect(forced.exitCode).toBe(0);
    expect(forced.stdout).toContain("started  rung 1 claude-code claude-opus-5-5 high (forced)");
    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({
        providerId: "claude-code",
        model: "claude-opus-5-5",
        reasoningLevel: "high",
      }),
    ]);

    const past = await impl("--rung", "3", "--again");
    expect(past.exitCode).not.toBe(0);
    expect(past.stdout + past.stderr).toContain("Implement's ladder has 2 rungs, not 3");
    expect(crewSpawns(host)).toHaveLength(1);
  });

  test("with no eligible rung it refuses, names each rung's reason, and starts nothing", async () => {
    const { host, impl } = await ladderHost(NONE_READY);

    const result = await impl("--json");

    expect(result.exitCode).toBe(1);
    expect(blockersOf(result)).toEqual([
      {
        reason:
          "no rung of Implement's ladder can start now: rung 1 claude-code claude-opus-5-5 high: no ready claude account with opus left; rung 2 codex gpt-6-astra high: no ready codex account",
        fix: expect.stringContaining("--rung <n>"),
      },
    ]);
    expect(crewSpawns(host)).toEqual([]);
  });

  test("a rerun with no eligible rung reports the live thread as exists, not refused", async () => {
    const { host, impl } = await ladderHost(ALL_READY);
    expect((await impl()).exitCode).toBe(0);
    host.pool.status = NONE_READY;

    const rerun = await impl();

    expect(rerun.exitCode).toBe(0);
    expect(rerun.stdout).toContain("exists");
    expect(crewSpawns(host)).toHaveLength(1);
  });

  test("a ladder saved in settings is what dispatch starts on; the shared Tasks preset is untouched", async () => {
    const { host, rpc, setLadder, impl } = await ladderHost();
    const shared = { ...presetNamed(host, "Implement") };
    await setLadder([
      { providerId: "claude-code", model: "claude-sonnet-5-5", reasoningLevel: "medium" },
    ]);
    const ladders = (await rpc("ladders", {})) as {
      roles: { role: string; custom: boolean; rungs: unknown[] }[];
    };
    expect(ladders.roles.find((entry) => entry.role === "implement")).toMatchObject({
      custom: true,
      rungs: [{ model: "claude-sonnet-5-5" }],
    });

    const result = await impl();

    expect(result.stdout).toContain("rung 1 claude-code claude-sonnet-5-5 medium");
    expect(crewSpawns(host)[0]).toMatchObject({
      providerId: "claude-code",
      model: "claude-sonnet-5-5",
      reasoningLevel: "medium",
    });
    // Tasks' own Implement preset, which other dispatches use, keeps its model.
    expect(presetNamed(host, "Implement")).toEqual(shared);
    expect(taskCalls(host, "createPreset", "updatePreset")).toEqual([]);

    // A later ladder change updates the next spawn directly, still never touching Tasks presets.
    await setLadder([
      { providerId: "claude-code", model: "claude-haiku-5-5", reasoningLevel: "low" },
    ]);
    await impl("--again");
    expect(crewSpawns(host)[1]).toMatchObject({
      providerId: "claude-code",
      model: "claude-haiku-5-5",
      reasoningLevel: "low",
    });
    expect(presetNamed(host, "Implement")).toEqual(shared);
  });

  test("two tasks dispatched together or concurrently onto rung 2 both spawn cleanly with no preset creation", async () => {
    const batch = await ladderHost();
    batch.host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    expect(presetNamed(batch.host, "Captain Implement · 2")).toBeUndefined();
    const res = await batch.as([
      "dispatch",
      "BBPLUGINS-1",
      "BBPLUGINS-2",
      "--role",
      "Implement",
      "--rung",
      "2",
      "--json",
    ]);
    expect(res.exitCode).toBe(0);
    expect(json(res.stdout).results.map((item) => item["state"])).toEqual(["started", "started"]);
    expect(taskCalls(batch.host, "createPreset")).toEqual([]);
    expect(crewSpawns(batch.host)).toEqual([
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
    ]);

    const concurrent = await ladderHost();
    concurrent.host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    const [one, two] = await Promise.all([
      concurrent.as(["dispatch", "BBPLUGINS-1", "--role", "Implement", "--rung", "2"]),
      concurrent.as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--rung", "2"]),
    ]);
    expect([one.exitCode, two.exitCode]).toEqual([0, 0]);
    expect(taskCalls(concurrent.host, "createPreset")).toEqual([]);
    expect(crewSpawns(concurrent.host)).toEqual([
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
    imported?: boolean;
  } = {},
) {
  const setup = await ladderHost(ALL_READY, options.hostOptions);
  const { host, setLadder, impl } = setup;
  if (options.imported) {
    setPreset(host, "Implement", { instructions: "local launch" });
    expect((await setup.as(["role", "import"])).exitCode).toBe(0);
    host.tasks.calls.length = 0;
    host.tasks.presets = [];
    host.tasks.failing.add("listPresets");
    host.tasks.failing.add("createPreset");
    await host.reload();
    expect((await impl("--dry-run")).exitCode).toBe(0);
  }
  if (options.ladder !== undefined) await setLadder(options.ladder);
  const started = await impl(
    ...(options.rung === undefined ? [] : ["--rung", options.rung]),
    "--json",
  );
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

/** Add a second task, dispatch Implement, and mirror `first`'s rate-limit error onto it. */
async function addSecondRateLimited(
  setup: Awaited<ReturnType<typeof rateLimited>>,
  pool: FakePool,
) {
  const { host, as, failed: first } = setup;
  host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
  host.pool.status = ALL_READY;
  const dispatched = await as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
  const second = String(firstResult(dispatched)?.["thread"]);
  host.pool.status = pool;
  host.updateThread(second, { status: "error", updatedAt: host.now() });
  host.events.set(second, host.events.get(first) ?? []);
  host.retryDecisions.set(second, host.retryDecisions.get(first));
  return second;
}

const INELIGIBLE_RUNG_CASES = [
  {
    label: "permission mode unsupported",
    ladder: [OPUS, ANTIGRAVITY, CODEX],
    setup: (host: CaptainHost) => setPermission(host, "Implement", "auto"),
    skipped:
      "Skipped rung 2 acp-antigravity gemini-4-neon high: acp-antigravity does not take permission mode auto.",
  },
  {
    label: "provider missing",
    ladder: [OPUS, ANTIGRAVITY, CODEX],
    setup: (host: CaptainHost) => dropProvider(host, "acp-antigravity"),
    skipped: null,
  },
  {
    label: "provider disabled",
    ladder: [OPUS, ANTIGRAVITY, CODEX],
    setup: (host: CaptainHost) => disableProvider(host, "acp-antigravity"),
    skipped: "Skipped rung 2 acp-antigravity gemini-4-neon high: acp-antigravity is disabled.",
  },
  {
    label: "provider signed out",
    ladder: [OPUS, CODEX, ANTIGRAVITY],
    setup: (host: CaptainHost) =>
      setProviderState(host, "codex", { status: "unauthenticated", loginCommand: "codex login" }),
    skipped: `Skipped rung 2 codex gpt-6-astra high: codex is not signed in on ${SERVER_HOST}.`,
  },
];

const UNREAD_FALLBACK_CASES = [
  {
    label: "providers",
    breakIt: (h: CaptainHost) => {
      h.providerList.value = null;
    },
    restore: (h: CaptainHost) => {
      h.providerList.value = [
        { id: "claude-code", available: true, permissionModes: ["accept-edits", "auto", "full"] },
        { id: "codex", available: true, permissionModes: ["accept-edits", "auto", "full"] },
        { id: "acp-antigravity", available: true, permissionModes: ["accept-edits", "full"] },
      ];
    },
  },
  {
    label: "presets",
    breakIt: (h: CaptainHost) => h.tasks.failing.add("listPresets"),
    restore: (h: CaptainHost) => h.tasks.failing.delete("listPresets"),
  },
  {
    label: "hosts.list",
    breakIt: (h: CaptainHost) => h.sdkFailing.add("hosts.list"),
    restore: (h: CaptainHost) => h.sdkFailing.delete("hosts.list"),
  },
  {
    label: "projects.get",
    breakIt: (h: CaptainHost) => h.sdkFailing.add("projects.get"),
    restore: (h: CaptainHost) => h.sdkFailing.delete("projects.get"),
  },
];

describe("rate-limit fallback", () => {
  test("restarts the task and role on the next eligible rung, archives the failed thread, and wakes the Captain once", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED);

    await passN(host);

    expect(crewSpawns(host).slice(1)).toEqual([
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
    expect(taskCalls(host, "delegate")).toEqual([]);
    const restarted = lastCrew(host);
    expect(restarted).not.toBe(failed);
    expect(host.server.store.crewRole(restarted)).toMatchObject({ role: "implement", rung: 2 });
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId).map((message) => message.senderThreadId)).toEqual([
      undefined,
    ]);
    expect(captainTexts(host, captainId)).toEqual([
      `[captain] BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 1 (claude-code claude-opus-5-5 high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);

    // A second pass, and a thread.failed nudge, find nothing left to do.
    await passN(host);
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("a pass cut off between the restart and the archive is finished by the next, without a second restart", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    host.archiveFails.add(failed);

    await passN(host);
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toEqual([]);

    host.archiveFails.delete(failed);
    await passN(host);
    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("a thread the Captain already dispatched by hand counts as the restart: no second start", async () => {
    const { host, impl, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    const manualId = String(firstResult(await impl("--again", "--json"))?.["thread"]);
    expect(manualId).not.toBe(failed);

    await passN(host);

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`as ${manualId} with the same brief`),
    ]);
  });

  test("after the last rung it wakes the Captain as blocked, starts nothing and keeps the failed thread", async () => {
    const { host, captainId, failed } = await rateLimited(NONE_READY, { rung: "2" });

    await passN(host, 2);

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.threads.get(failed)?.archivedAt).toBeNull();
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^\\[captain\\] Blocked: BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 2 \\(codex gpt-6-astra high\\), and no later rung`,
          "u",
        ),
      ),
    ]);
  });

  test("leaves a retry bb queued to bb, and waits out the grace when provider-retry has not decided", async () => {
    const queued = await rateLimited(CLAUDE_CAPPED, { decision: "retry" });
    await passN(queued.host);
    expect(crewSpawns(queued.host)).toHaveLength(1);
    expect(toCaptain(queued.host, queued.captainId)).toEqual([]);

    const undecided = await rateLimited(CLAUDE_CAPPED, { decision: "none" });
    await passN(undecided.host);
    expect(crewSpawns(undecided.host)).toHaveLength(1);
    undecided.host.setNow(undecided.host.now() + RETRY_GRACE_MS);
    await passN(undecided.host);
    expect(crewSpawns(undecided.host)).toHaveLength(2);
  });

  test("an ACP agent's quota error, which bb records as text with no errorInfo, restarts on the next rung", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
      error: ACP_QUOTA_ERROR,
    });

    await passN(host);

    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`${failed} hit a provider rate limit on rung 1`),
    ]);
  });

  test.each(INELIGIBLE_RUNG_CASES)(
    "passes over an ineligible rung ($label) to rung 3",
    async ({ ladder, setup, skipped }) => {
      const { host, captainId } = await rateLimited(CLAUDE_CAPPED, { ladder });
      setup(host);
      await passN(host);
      expect(restartedRung(host)).toBe(3);
      if (skipped !== null) {
        expect(captainTexts(host, captainId)).toEqual([expect.stringContaining(skipped)]);
      }
    },
  );

  test("fails open when providerStates throws, returns missing rows, or on an unknown spawn place, so fallback still restarts", async () => {
    for (const mutate of [
      // 1. providerStates throws (null in test host): treated as unknown, restarts on rung 2.
      (host: CaptainHost) => {
        host.providerStates.value = null;
      },
      // 2. providerStates returns no row for the candidate provider: treated as unknown, restarts on rung 2.
      (host: CaptainHost) => {
        host.providerStates.value = [];
      },
      // 3. Unknown spawn place (personal project-default) stays unread: false even if catalog fails.
      (host: CaptainHost) => {
        host.projectKinds.set("proj_plugins", "personal");
        setPreset(host, "Implement", { environmentKind: "project-default" });
        host.providerCatalog.value = null;
      },
    ]) {
      const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      mutate(host);
      await passN(host);
      expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 2 });
      expect(restartedRung(host)).toBe(2);
    }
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
    const pass = await passN(host);
    hung.resolve();

    expect(pass.skipped).toEqual([]);
    expect(host.logs().some((entry) => entry.message.includes("check skipped"))).toBe(false);
    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 2 });
    expect(restartedRung(host)).toBe(2);
  });

  test("aborting a pass after one fallback's wake is claimed stops the next spawn without losing either wake line", async () => {
    const setup = await rateLimited(CLAUDE_CAPPED);
    const { host, captainId, failed: first } = setup;
    const second = await addSecondRateLimited(setup, CLAUDE_CAPPED);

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
    await passN(host);
    expect(crewSpawns(host)).toHaveLength(4);
    const wakes = captainTexts(host, captainId);
    expect(wakes).toHaveLength(1);
    expect(wakes.join("\n")).toContain(`BBPLUGINS-1 Implement ${first}`);
    expect(wakes.join("\n")).toContain(`BBPLUGINS-2 Implement ${second}`);
  });

  test.each(UNREAD_FALLBACK_CASES)(
    "waits while $label is unread, then restarts on rung 3",
    async ({ breakIt, restore }) => {
      const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      setPermission(host, "Implement", "auto");
      breakIt(host);

      await passN(host);
      expect(host.server.store.fallback(failed)).toBeNull();
      expect(crewSpawns(host)).toHaveLength(1);
      expect(toCaptain(host, captainId)).toEqual([]);

      restore(host);
      await passN(host);
      expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 3 });
      expect(restartedRung(host)).toBe(3);
    },
  );

  test("a rung pinned to a machine that is not connected is passed over", async () => {
    const { host, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
    });
    pinLegacyRungPreset(host, 2, "host_mac");

    await passN(host);

    expect(host.server.store.fallback(failed)).toMatchObject({
      toRung: 3,
      skipped: ["rung 2 acp-antigravity gemini-4-neon high: host_mac is not connected"],
    });
  });

  test("reads only rungs after the failed one: an offline machine on a used rung blocks nothing", async () => {
    const used = await rateLimited(ALL_READY, { ladder: [OPUS, CODEX] });
    pinLegacyRungPreset(used.host, 1, "host_mac");
    used.host.connectedHosts.add("host_mac");
    used.host.providerList.byHost["host_mac"] = null;
    await passN(used.host);
    expect(restartedRung(used.host)).toBe(2);
    expect(used.host.providerList.reads).not.toContain("host_mac");

    // After the last rung there is nothing to read: the Captain is woken as blocked.
    const last = await rateLimited(NONE_READY, { rung: "2", ladder: [OPUS, CODEX] });
    last.host.providerList.value = null;
    await passN(last.host);
    expect(captainTexts(last.host, last.captainId)).toEqual([
      expect.stringMatching(/^\[captain\] Blocked: /u),
    ]);
  });

  test("one pass reads each machine and project once across every failed thread", async () => {
    const setup = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    const { host, failed } = setup;
    const other = await addSecondRateLimited(setup, CLAUDE_CAPPED);
    host.providerList.reads.length = 0;
    host.sdkReads.hostsList = 0;
    host.sdkReads.projectsGet = 0;

    await passN(host);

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

    await passN(host);

    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 3 });
  });

  test("reads Tasks' presets once per pass, for both picking the rung and starting it", async () => {
    const { host } = await rateLimited(CLAUDE_CAPPED);
    host.tasks.calls.length = 0;

    await passN(host);

    expect(crewSpawns(host)).toHaveLength(2);
    expect(taskCalls(host, "listPresets")).toHaveLength(1);
  });

  test("a thread that reported before it failed is not restarted", async () => {
    const { host, captainId } = await rateLimited(CLAUDE_CAPPED, { reported: true });

    await passN(host);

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
  const { host, setLadder, impl } = setup;
  await setLadder([{ ...AGY, providerId: options.providerId ?? AGY.providerId }, CODEX]);
  if (options.unattached === true) host.tasks.failing.add("taskThreadsAttach");
  await impl("--json");
  const failed = lastCrew(host);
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
  expect(captainTexts(host, captainId)).toEqual([blockedLine(failed), blockedLine(failed)]);
}

type StatusRows = { rows: { thread: string | null; state: string; note: string }[] };

describe("rate-limit fallback on an Antigravity quota turn left idle", () => {
  test("restarts on the next rung, archives the idle thread, and wakes the Captain once", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(ALL_READY);

    await passN(host);

    expect(crewSpawns(host)).toEqual([
      expect.objectContaining({ providerId: "antigravity", model: "gemini-4-carbon" }),
      expect.objectContaining({ providerId: "codex", model: "gpt-6-astra" }),
    ]);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
    const restarted = lastCrew(host);
    expect(captainTexts(host, captainId)).toEqual([
      `[captain] BBPLUGINS-1 Implement ${failed} hit a provider rate limit on rung 1 (antigravity gemini-4-carbon high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);

    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await passN(host);
    expect(crewSpawns(host)).toHaveLength(2);
    expect(toCaptain(host, captainId)).toHaveLength(1);
  });

  test("after the last rung the thread is held as failed: one Blocked wake, even after a mark-read", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);

    await passN(host);
    // Opening the thread marks it read: bb bumps updatedAt, but no turn runs.
    touchThread(host, failed);
    await passN(host);
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await passN(host, 2);

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.threads.get(failed)?.archivedAt).toBeNull();
    expect(captainTexts(host, captainId)).toEqual([blockedLine(failed)]);
  });

  test("a held thread reads as failed in status, tell --stalled skips it, and dispatch starts fresh", async () => {
    const { host, as, impl, failed } = await agyQuotaIdle(CODEX_OUT);
    await passN(host);
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);

    const status = JSON.parse((await as(["status", "--all", "--json"])).stdout) as StatusRows;
    expect(status.rows.find((row) => row.thread === failed)).toMatchObject({
      state: "failed",
      note: expect.stringContaining("quota reached; rate-limit fallback took it"),
    });

    host.sent.length = 0;
    await as(["tell", "--stalled", "--message", "Post your report."]);
    expect(host.sent.filter((message) => message.threadId === failed)).toEqual([]);

    const again = firstResult(await impl("--json"));
    expect(again?.["state"]).toBe("started");
    expect(String(again?.["thread"])).not.toBe(failed);
    expect(crewSpawns(host)).toHaveLength(2);
  });

  test("a held thread that runs again is released, and stalls as before when it still does not report", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await passN(host);
    expect(toCaptain(host, captainId)).toHaveLength(1);

    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await passN(host);
    // The blocked fallback closed with the hold: a later quota turn is judged afresh.
    expect(host.server.store.fallback(failed)).toBeNull();
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await passN(host);

    expect(crewSpawns(host)).toHaveLength(1);
    const wakes = captainTexts(host, captainId);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toContain(failed);
  });

  test("the ACP route to agy falls back the same way (assumed: no ACP quota turn was observed)", async () => {
    // The event shape is the first-class provider's; agy over ACP may report a JSON-RPC error instead.
    const { host, failed } = await agyQuotaIdle(ALL_READY, { providerId: "acp-antigravity" });
    await passN(host);
    expect(crewSpawns(host)).toHaveLength(2);
    expect(host.threads.get(failed)?.archivedAt).not.toBeNull();
  });

  test("an idle thread that is not an agy quota turn is left to the stall check", async () => {
    for (const opts of [
      // A normal last message.
      { lastText: "Implemented the change; reporting now." },
      // The notice quoted inside prose, not as agy's last line.
      {
        lastText: `The crew thread printed "${AGY_QUOTA_TEXT.trim()}" and went idle; fallback should catch it.`,
      },
      // A provider that does not run agy.
      { providerId: "claude-code" },
      // A thread that already reported.
      { reported: true },
      // A thread run again after the quota turn, whose last turn ended normally.
      { laterTurn: "Resumed after the reset; tests pass." },
      // An interrupted or empty later turn, with no item of its own after the quota turn.
      { laterTurn: null },
      // A thread waiting on a question or approval.
      { pendingInteraction: true },
    ]) {
      const { host, failed } = await agyQuotaIdle(ALL_READY, opts);
      await passN(host);
      expect(crewSpawns(host)).toHaveLength(1);
      expect(host.threads.get(failed)?.archivedAt).toBeNull();
      expect(host.server.store.fallback(failed)).toBeNull();
    }
  });

  test("a held thread runs again into another quota: its own Blocked wake, and no stall wake", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await passN(host);

    runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
    await passN(host);
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await passN(host, 2);

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.server.store.fallback(failed)?.heldSeq).not.toBeNull();
    expect(captainTexts(host, captainId)).toEqual([blockedLine(failed), blockedLine(failed)]);
  });

  test("a never-attached held thread is not reused: dispatch starts a fresh one", async () => {
    const { host, impl, captainId, failed } = await agyQuotaIdle(CODEX_OUT, { unattached: true });
    await passN(host);
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
    expect(host.tasks.taskThreads.some((row) => row.threadId === failed)).toBe(false);

    await impl("--json");
    expect(crewSpawns(host)).toHaveLength(2);
    expect(lastCrew(host)).not.toBe(failed);
  });

  test("a hold check whose events read fails costs only that hold: another thread's stall still wakes", async () => {
    const { host, as, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await passN(host);
    host.addTask("BBPLUGINS-2", { title: "Fix the sidebar" });
    await as(["dispatch", "BBPLUGINS-2", "--role", "Implement", "--json"]);
    const second = lastCrew(host);
    host.setNow(host.now() + 1_000);
    host.events.set(second, turnEvents("db0000000-t1", "Still on it.", host.now()));
    touchThread(host, second, "idle", 0);
    // A mark-read moves the held thread's updatedAt, so the pass reads its events, which fail.
    touchThread(host, failed, "idle", 0);
    host.eventsFail.add(failed);
    host.sent.length = 0;

    await passN(host);
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    await passN(host);

    const wakes = captainTexts(host, captainId);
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
    await passN(host);

    touchThread(host, failed, "active");
    await passN(host);
    touchThread(host, failed, "idle");
    await passN(host, 2);

    expect(crewSpawns(host)).toHaveLength(1);
    expect(host.server.store.fallback(failed)).toMatchObject({ holdReleased: true });
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
  });

  test("a Blocked wake still owed when the thread runs again is sent once sending works", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    host.sendFails.add(captainId);
    await passN(host);

    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await passN(host);
    host.sendFails.delete(captainId);
    await passN(host, 2);

    expect(crewSpawns(host)).toHaveLength(1);
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`Blocked: BBPLUGINS-1 Implement ${failed}`),
    ]);
  });

  test("a second quota turn after an unsent Blocked wake gets its own Blocked once sending works", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    host.sendFails.add(captainId);
    await passN(host);

    runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
    await passN(host);
    host.sendFails.delete(captainId);
    await passN(host, 3);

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
      await passN(host);
      runAgain(host, failed, "da6422a8c2-t9", AGY_QUOTA_TEXT);
      await passN(host);

      // What the version before BBP-231 saved at this point: the released hold stamped checked.
      const db = host.bb.storage.database();
      db.prepare("UPDATE fallbacks SET held_checked_at = ? WHERE failed_thread_id = ?").run(
        host.threads.get(failed)?.updatedAt,
        failed,
      );
      if (sentBefore) {
        // The earlier version then sent the owed wake, and kept skipping the hold.
        host.sendFails.delete(captainId);
        await passN(host);
        expect(host.server.store.fallback(failed)?.wokeAt).toEqual(expect.any(Number));
      }
      db.prepare("DELETE FROM _bb_migrations WHERE id = ?").run(
        MIGRATIONS.findIndex((sql) => sql.includes("fallback_hold_recheck_owed")),
      );
      await host.reload();
      host.sendFails.delete(captainId);
      await passN(host, 3);

      expectSecondBlocked(host, captainId, failed);
    },
  );

  test("a turn a closed hold already answered is never judged again, even when read as the newest", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(CODEX_OUT);
    await passN(host);
    const answered = host.events.get(failed) ?? [];
    runAgain(host, failed, "da6422a8c2-t9", "Picked the task back up after the reset.");
    await passN(host);
    expect(host.server.store.fallback(failed)).toBeNull();

    // No live flow reads the held turn as newest after a close, since a close needs a later
    // turn: an events read that has lost the later turn stands in for one, keeping seqs.
    host.events.set(failed, answered);
    touchThread(host, failed);
    await passN(host);
    touchThread(host, failed);
    await passN(host);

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
      const id = lastCrew(host);
      host.events.set(id, turnEvents(`dc${n}-t1`, AGY_QUOTA_TEXT, host.now()));
      touchThread(host, id, "idle", 0);
    }
    await passN(host);
    const held = [...host.threads.keys()].filter(
      (id) => host.server.store.fallback(id)?.heldSeq != null,
    );
    expect(held).toHaveLength(16);

    host.addTask("BBPLUGINS-17", { title: "Fix the sidebar" });
    await as(["dispatch", "BBPLUGINS-17", "--role", "Implement", "--json"]);
    const stalling = lastCrew(host);
    host.setNow(host.now() + 1_000);
    host.events.set(stalling, turnEvents("dd17-t1", "Still on it.", host.now()));
    touchThread(host, stalling, "idle", 0);
    // Every held thread was opened since its last check, and its events read hangs.
    for (const id of held) {
      touchThread(host, id, "idle", 0);
      host.eventsHang.add(id);
    }
    host.sent.length = 0;

    await passN(host);
    host.setNow(host.now() + STALL_WAKE_AFTER_MS + 1_000);
    const pass = await passN(host);

    expect(pass.skipped).toEqual([]);
    expect(captainTexts(host, captainId)).toEqual([
      expect.stringContaining(`stalled, no report since it fell due: BBPLUGINS-17 ${stalling}`),
    ]);
  });

  test("a judged idle thread costs no events read until its updatedAt moves", async () => {
    const { host, failed } = await agyQuotaIdle(ALL_READY, { lastText: "Reporting now." });
    const readFailed = () =>
      host.logs().filter((entry) => entry.message.includes(`events of ${failed} failed`)).length;
    await passN(host);
    expect(host.server.store.agyJudgedAt(failed)).toBe(host.now());

    // Any events read now fails and is logged; an unchanged thread must not read.
    host.eventsFail.add(failed);
    await passN(host);
    expect(readFailed()).toBe(0);

    touchThread(host, failed);
    await passN(host);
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

describe("Captain role settings", () => {
  test("permission advice follows the owner through import, rollback and explicit override", async () => {
    const { host, as, setLadder, impl } = await ladderHost(UNROUTED);
    setPermission(host, "Implement", "auto");
    await setLadder([ANTIGRAVITY, CODEX]);
    const force = () => impl("--rung", "1", "--dry-run", "--json");
    const checkFix = async (fix: string) => {
      const result = await force();
      expect(result.exitCode).toBe(1);
      expect(blockersOf(result)).toMatchObject([{ fix }]);
    };
    const local =
      "bb captain role set implement --permission-mode accept-edits or bb captain role set implement --permission-mode full, or use another rung";
    const legacy =
      "set the Implement preset's permission to accept-edits or full, or use another rung";
    await checkFix(legacy);
    expect((await as(["role", "import"])).exitCode).toBe(0);
    setPermission(host, "Implement", "full");
    await checkFix(local);
    const setMode = (mode: string) => as(["role", "set", "implement", "--permission-mode", mode]);
    expect((await setMode("full")).exitCode).toBe(0);
    expect((await force()).exitCode).toBe(0);
    setPermission(host, "Implement", "auto");
    expect((await as(["role", "rollback"])).exitCode).toBe(0);
    await checkFix(legacy);
    setPermission(host, "Implement", "full");
    expect((await force()).exitCode).toBe(0);
    expect((await setMode("auto")).exitCode).toBe(0);
    await checkFix(local);
  });
  test("uses local settings across reload, new, dry-run, dispatch and rate-limit restart", async () => {
    const { host, failed } = await rateLimited(CLAUDE_CAPPED, { imported: true });
    await passN(host);
    expect(host.server.store.fallback(failed)).toMatchObject({ toRung: 2 });
    const starts = host.currentInspection().sdk.callsTo("threads.spawn");
    expect(starts).toHaveLength(2);
    for (const [start] of starts)
      expect(start).toMatchObject({ prompt: expect.stringContaining("local launch") });
    await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    expect(taskCalls(host, "listPresets", "createPreset")).toEqual([]);
  });
  test("previews per rung, imports a whole legacy row, keeps explicit edits and restores the prior selection", async () => {
    const { host, as, asJson, captainId, setLadder, impl } = await ladderHost();
    const { store } = host.server;
    const spec = { ...CODEX, serviceTier: "fast" };
    await setLadder([spec, OPUS]);
    const ladder = store.ladderJson("implement");
    expect((await as(["role", "set", "Review", "--base-branch", " explicit "])).exitCode).toBe(0);
    setPreset(host, "Review", { baseBranch: "ignored" });
    pinLegacyRungPreset(host, 2, " mac ");
    setPreset(host, "Captain Implement · 2", {
      permissionMode: "auto",
      environmentKind: "project-default",
      instructions: " hello ",
      baseBranch: "  ",
    });
    const prior = store.roleExecution();
    const preview = await asJson(["role", "import", "--dry-run"]);
    const after = {
      permissionMode: "auto",
      environmentKind: "project-default",
      baseBranch: null,
      machineId: "mac",
      instructions: "hello",
    };
    expect(preview.json.results[0]).toMatchObject({
      captain: captainId,
      role: "implement",
      rung: 1,
      spec,
      before: {
        permissionMode: "full",
        environmentKind: "new-worktree",
        baseBranch: null,
        machineId: null,
        instructions: "",
      },
      after,
    });
    expect(preview.json.results[1]).toMatchObject({ rung: 2, before: after, after });
    expect(preview.json.results[2]).toMatchObject({
      role: "review",
      after: { baseBranch: "explicit" },
    });
    expect(store.roleExecution()).toEqual(prior);
    expect((await as(["role", "import"])).exitCode).toBe(0);
    const applied = store.roleExecution();
    host.tasks.failing.add("listPresets");
    expect((await as(["role", "import"])).exitCode).toBe(0);
    expect(store.roleExecution()).toEqual(applied);
    expect(
      (
        await as([
          "role",
          "set",
          "implement",
          "--instructions",
          "  ",
          "--machine-id",
          " ",
          "--base-branch",
          "edited",
        ])
      ).exitCode,
    ).toBe(0);
    expect((await as(["role", "import"])).exitCode).toBe(0);
    expect((await asJson(["role", "show"])).json.results[0]).toMatchObject({
      settings: { ...after, machineId: null, instructions: "", baseBranch: "edited" },
    });
    expect((await as(["role", "rollback"])).exitCode).toBe(0);
    expect(store.roleExecution()).toEqual(prior);
    expect(store.ladderJson("implement")).toBe(ladder);
    host.tasks.calls.length = 0;
    host.tasks.failing.clear();
    setPreset(host, "Captain Implement · 2", {
      machineId: null,
      environmentKind: "new-worktree",
      baseBranch: "updated-v1",
      permissionMode: "full",
    });
    const restored = await impl("--rung", "2", "--dry-run");
    expect(restored.exitCode).toBe(0);
    expect(restored.stdout).toContain("branch updated-v1");
    expect(taskCalls(host, "listPresets")).toHaveLength(1);
  });
  test("refuses unavailable or ambiguous v1 and retries with a case-insensitive template and missing review", async () => {
    const { host, as, asJson } = await ladderHost();
    const prior = host.server.store.roleExecution();
    const refused = async () => {
      const result = await as(["role", "import"]);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("retry");
      expect(host.server.store.roleExecution()).toEqual(prior);
    };
    host.tasks.failing.add("listPresets");
    await refused();
    host.tasks.failing.clear();
    const template = { id: "a", name: "IMPLEMENT", instructions: " template ", machineId: "  " };
    host.tasks.presets.push(template);
    await refused();
    host.tasks.presets = [
      { id: "b", name: "Captain Implement · 1", machineId: "mac" },
      { id: "c", name: "Captain Implement · 2", machineId: "pc" },
    ];
    await refused();
    host.tasks.presets.push(template);
    const result = await asJson(["role", "import"]);
    expect(result.json.results[0]).toMatchObject({
      after: { instructions: "template", machineId: null },
    });
    expect(result.json.results[2]).toMatchObject({
      after: {
        instructions: "",
        machineId: null,
        baseBranch: null,
        permissionMode: "full",
        environmentKind: "new-worktree",
      },
    });
  });
});
