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
  writeDrive,
  crewSpawns as spawns,
  deferred,
  expectCliOk,
  expectCliRefused,
  failRateLimit,
  firstResult,
  lastCrew,
  newCaptain,
  parseCliJson as json,
  runPasses,
  sentTexts,
  sentTo,
  SERVER_HOST,
  setPreset,
  sleep,
  taskCalls,
  type CaptainHost,
  type FakeOptions,
  type FakePool,
  type FakeProviderState,
} from "../../test/test-host.ts";

const T1 = "BBPLUGINS-1";
const T2 = "BBPLUGINS-2";
const IMPL = "Implement";
const FAR = 9_000_000_000_000;
const AGY_ID = "acp-antigravity";
const OPUS = { providerId: "claude-code", model: "claude-opus-5-5", reasoningLevel: "high" };
const ANTIGRAVITY = { providerId: AGY_ID, model: "gemini-4-neon", reasoningLevel: "high" };
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
const rungLabel = (n: number, r: typeof OPUS) =>
  `rung ${n} ${r.providerId} ${r.model} ${r.reasoningLevel}`;
const acct = (provider: string, status = "ready", extra: Record<string, unknown> = {}) => ({
  provider,
  enabled: true,
  status,
  ...extra,
});
const makePool = (
  accounts: NonNullable<FakePool>["accounts"],
  routing: Record<string, boolean> = { claude: true, codex: true },
): FakePool => ({ routing, accounts });
const UNROUTED: FakePool = makePool([], {});
const CAP = { utilization: 1, resetAt: FAR, status: "rejected" };
/** Claude out for Opus and Fable: one account exhausted, one with both weekly family caps hit. */
const CLAUDE_CAPPED: FakePool = makePool([
  acct("claude", "exhausted"),
  acct("claude", "ready", { familyWeekly: { opus: CAP, fable: CAP } }),
  acct("codex"),
]);
const ALL_READY: FakePool = makePool([acct("claude"), acct("codex")]);
const NONE_READY: FakePool = makePool([
  acct("claude", "exhausted"),
  acct("codex", "ready", { enabled: false }),
]);

const presetNamed = (h: CaptainHost, name: string) => h.tasks.presets.find((p) => p.name === name);
const blockersOf = (res: { stdout: string }) => firstResult(res)?.["blockers"];
const expectBlocker = (res: { stdout: string }, reason: string, fix?: unknown) =>
  expect(blockersOf(res)).toEqual([
    fix === undefined ? expect.objectContaining({ reason }) : { reason, fix },
  ]);
const anyTaskCalls = (h: CaptainHost, ...methods: string[]) =>
  methods.flatMap((m) => taskCalls(h, m));
const providerReads = (h: CaptainHost) =>
  h.sdkCalls<{ hostId?: string }>("providers.list").map((a) => a.hostId);
const addTask2 = (h: CaptainHost) => h.addTask(T2, { title: "Fix the sidebar" });
const advancePastStall = (h: CaptainHost) => h.setNow(h.now() + STALL_WAKE_AFTER_MS + 1_000);
const restartedRung = (h: CaptainHost) => h.server.store.crewRole(lastCrew(h))?.rung;
const archivedAt = (h: CaptainHost, id: string) => h.threads.get(id)?.archivedAt;
const hasLog = (h: CaptainHost, sub: string) => h.logs().some((e) => e.message.includes(sub));
const touchThread = (
  h: CaptainHost,
  id: string,
  status: "idle" | "active" | "error" = "idle",
  deltaMs = 1_000,
) => {
  if (deltaMs > 0) h.setNow(h.now() + deltaMs);
  h.updateThread(id, { status, updatedAt: h.now() });
};
const blockedLine = (failed: string) =>
  expect.stringMatching(new RegExp(`^\\[captain\\] Blocked: ${T1} Implement ${failed}`, "u"));
const expectBlockedOnce = (h: CaptainHost, cap: string, failed: string) => {
  expect(spawns(h)).toHaveLength(1);
  expect(sentTexts(h, cap)).toEqual([blockedLine(failed)]);
};

async function ladderHost(
  pool: FakePool = ALL_READY,
  options?: FakeOptions & { ladder?: unknown[] },
) {
  const { ladder, ...hostOptions } = options ?? {};
  const session = await captainSession({
    ...hostOptions,
    tasks: [{ key: T1, title: "Render PR images" }],
  });
  const { host, as, rpc } = session;
  host.pool.status = pool;
  host.pushes.length = 0;
  host.tasks.calls.length = 0;
  const setLadder = (rungs: unknown[], role = "implement") => rpc("setLadder", { role, rungs });
  if (ladder !== undefined) await setLadder(ladder);
  const expectOk = async (p: ReturnType<typeof as>) => expectCliOk(await p);
  const impl = (...extra: string[]) => as(["dispatch", T1, "--role", IMPL, ...extra]);
  return {
    ...session,
    store: host.server.store,
    fb: (id: string) => host.server.store.fallback(id),
    setLadder,
    impl,
    implOk: (...extra: string[]) => expectOk(impl(...extra)),
    implBoth: (...extra: string[]) => as(["dispatch", T1, T2, "--role", IMPL, ...extra]),
    roleOk: (...args: string[]) => expectOk(as(["role", ...args])),
  };
}

/** Replace the shared Implement preset with a legacy rung preset pinned to `machineId`. */
function pinLegacyRungPreset(h: CaptainHost, rung: number, machineId: string) {
  const template = presetNamed(h, IMPL);
  h.tasks.presets = h.tasks.presets.filter((p) => p.name !== IMPL);
  h.tasks.presets.push({
    ...template,
    id: `preset_rung${rung}`,
    name: `Captain Implement · ${rung}`,
    machineId,
  } as never);
}

describe("rung eligibility", () => {
  test("a ready account counts only while its weekly cap for the rung's model family is not hit", () => {
    const now = 1_000;
    const ok = { eligible: true };
    const cases: [typeof OPUS, FakePool, number, unknown][] = [
      [
        OPUS,
        CLAUDE_CAPPED,
        now,
        { eligible: false, reason: "no ready claude account with opus left", kind: "pool" },
      ],
      [{ ...OPUS, model: "claude-sonnet-5-5" }, CLAUDE_CAPPED, now, ok],
      // A cap whose reset has passed no longer holds the account back.
      [OPUS, CLAUDE_CAPPED, FAR + 1, ok],
      // A provider the pool does not route, or an unread pool, is never skipped.
      [CODEX, { routing: { codex: false }, accounts: [] }, now, ok],
      [OPUS, null, now, ok],
    ];
    for (const [spec, pool, at, want] of cases)
      expect(rungEligibility(spec, pool, at)).toEqual(want);
  });
});

/** Set a Tasks preset's permission mode, as a user editing it in Tasks would. */
const setPermission = (h: CaptainHost, name: string, permissionMode: string) =>
  setPreset(h, name, { permissionMode });

/** Take a provider off one machine's list, or off every machine's. */
function dropProvider(h: CaptainHost, id: string, hostId?: string) {
  const list = (h.providerList.value ?? []).filter((p) => p.id !== id);
  if (hostId === undefined) h.providerList.value = list;
  else h.providerList.byHost[hostId] = list;
}

const setCatalog = (
  h: CaptainHost,
  id: string,
  patch: Partial<{ enabled: boolean; pluginEnabled: boolean }>,
) =>
  Object.assign(
    h.providerCatalog.value!.find((p) => p.id === id)!,
    patch,
  );

/** Disable a provider in bb's server-wide catalog (Settings -> Providers or its plugin). */
const disableProvider = (h: CaptainHost, id: string, mode: "provider" | "plugin" = "provider") =>
  setCatalog(h, id, mode === "provider" ? { enabled: false } : { pluginEnabled: false });

/** Set a provider's readiness/auth state on one machine or on every machine. */
function setProviderState(
  h: CaptainHost,
  providerId: string,
  patch: Partial<Omit<FakeProviderState, "providerId">>,
  hostId?: string,
) {
  const src =
    hostId !== undefined && Object.hasOwn(h.providerStates.byHost, hostId)
      ? (h.providerStates.byHost[hostId] ?? [])
      : (h.providerStates.value ?? []);
  const next = src.map((e) =>
    Object.assign({}, e, e.providerId === providerId ? patch : undefined),
  );
  if (hostId === undefined) h.providerStates.value = next;
  else h.providerStates.byHost[hostId] = next;
}
const codexAuth = (
  h: CaptainHost,
  status: "unauthenticated" | "expired" = "unauthenticated",
  hostId?: string,
) => setProviderState(h, "codex", { status, loginCommand: "codex login" }, hostId);

const AGY_RUNG = rungLabel(1, ANTIGRAVITY);
const CODEX_RUNG1 = rungLabel(1, CODEX);
const CODEX_RUNG2 = rungLabel(2, CODEX);
const noRung = (...parts: string[]) =>
  `no rung of Implement's ladder can start now: ${parts.join("; ")}`;
const UNAVAIL_DETAIL = `${AGY_ID} is not available on ${SERVER_HOST}`;
const UNAVAIL_FIX = `install, enable or sign in to ${AGY_ID} on ${SERVER_HOST}`;
const AGY_DIS = `${AGY_ID} is disabled`;
const AGY_DIS_FIX = (extra = "") => `enable ${AGY_ID}${extra} in Settings → Providers`;
const CODEX_LOGIN_FIX = (h: string) => `sign in to codex on ${h} (run \`codex login\`)`;

type SkipCase = [string, (h: CaptainHost) => void, string, string, [typeof OPUS, typeof OPUS]?];

const PROVIDER_SKIP_CASES: SkipCase[] = [
  [
    "provider lacks the role preset's permission mode",
    (h) => setPermission(h, IMPL, "auto"),
    `${AGY_ID} does not take permission mode auto`,
    "set the Implement preset's permission to accept-edits or full",
  ],
  [
    "provider is missing from the machine's list",
    (h) => dropProvider(h, AGY_ID),
    UNAVAIL_DETAIL,
    UNAVAIL_FIX,
  ],
  [
    "listed provider is not available",
    (h) => {
      const p = h.providerList.value?.find((e) => e.id === AGY_ID);
      if (p) p.available = false;
    },
    UNAVAIL_DETAIL,
    UNAVAIL_FIX,
  ],
  [
    "provider is disabled in Settings -> Providers",
    (h) => disableProvider(h, AGY_ID),
    AGY_DIS,
    AGY_DIS_FIX(),
  ],
  [
    // A disabled provider is also skipped on a personal project whose spawn machine is unknown.
    "provider is disabled on a personal project",
    (h) => {
      disableProvider(h, AGY_ID);
      h.projectKinds.set("proj_plugins", "personal");
      setPreset(h, IMPL, { environmentKind: "project-default" });
    },
    AGY_DIS,
    AGY_DIS_FIX(),
  ],
  [
    // Disabling the supplying plugin skips the provider as disabled too.
    "supplying plugin is disabled",
    (h) => disableProvider(h, AGY_ID, "plugin"),
    AGY_DIS,
    AGY_DIS_FIX(" (plugin Antigravity (ACP))"),
  ],
  [
    // Real bb's providers.list keeps available: true when codex/claude-code is unauthenticated on a host.
    "provider is signed out even when providers.list says available",
    (h) => codexAuth(h),
    `codex is not signed in on ${SERVER_HOST}`,
    CODEX_LOGIN_FIX(SERVER_HOST),
    [CODEX, OPUS],
  ],
  [
    // An expired session is also skipped as not signed in, checked on the target host.
    "provider session is expired on the target host",
    (h) => {
      h.connectedHosts.add("host_mac");
      h.projectSources.set("proj_plugins", [{ hostId: "host_mac", isDefault: true }]);
      codexAuth(h, "expired", "host_mac");
    },
    "codex is not signed in on host_mac (session expired)",
    CODEX_LOGIN_FIX("host_mac"),
    [CODEX, OPUS],
  ],
];

describe("rungs on a provider the pool does not route, such as Antigravity", () => {
  test("dispatch starts an ACP rung when the pooled rungs are out, through its own preset", async () => {
    const { host, implOk } = await ladderHost(NONE_READY, { ladder: [OPUS, ANTIGRAVITY] });
    expect((await implOk()).stdout).toContain(`started  ${rungLabel(2, ANTIGRAVITY)}`);
    expect(spawns(host)).toMatchObject([{ ...ANTIGRAVITY, permissionMode: "full" }]);
    // Providers are read on the machine the thread spawns on: the project's default source.
    expect(providerReads(host)).toEqual([SERVER_HOST]);
  });

  test.each(PROVIDER_SKIP_CASES)(
    "skips rung 1 when %s, starts rung 2, and refuses --rung 1",
    async (_name, setup, detail, fixPrefix, ladder = [ANTIGRAVITY, CODEX]) => {
      const { host, impl, implOk } = await ladderHost(UNROUTED, { ladder });
      setup(host);
      const skip = `${rungLabel(1, ladder[0])}: ${detail}`;
      expect((await implOk("--dry-run")).stdout).toContain(
        `${rungLabel(2, ladder[1])}; skipped ${skip}`,
      );

      // Forcing the rung skips the pool, not bb: it refuses before Tasks starts a thread bb rejects.
      const forced = await impl("--rung", "1", "--json");
      expect(forced.exitCode).toBe(1);
      expectBlocker(forced, skip, `${fixPrefix}, or use another rung`);
      expect(spawns(host)).toEqual([]);

      expect(firstResult(await implOk("--json"))).toMatchObject({
        state: "started",
        rung: 2,
        providerId: ladder[1].providerId,
        skipped: [skip],
      });
    },
  );

  test("all rungs unavailable omits --rung from the fix; an unread list skips no rung", async () => {
    const { host, impl } = await ladderHost(UNROUTED, { ladder: [ANTIGRAVITY, CODEX] });
    dropProvider(host, AGY_ID);
    dropProvider(host, "codex");

    // Every rung refused by bb: --rung would refuse too, so the fix does not offer it.
    expectBlocker(
      await impl("--json"),
      noRung(
        `${AGY_RUNG}: ${UNAVAIL_DETAIL}`,
        `${CODEX_RUNG2}: codex is not available on ${SERVER_HOST}`,
      ),
      `rung 1: ${UNAVAIL_FIX}, or use another rung; rung 2: install, enable or sign in to codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
    );
    host.providerList.value = null;
    expect((await impl("--dry-run")).stdout).toContain(AGY_RUNG);
  });

  test("providers are read on the machine the thread spawns on: the preset's machine, else the project's connected source", async () => {
    const { host, impl } = await ladderHost(UNROUTED, { ladder: [ANTIGRAVITY] });
    // Antigravity is missing on the server, present on the Mac where the repo lives.
    dropProvider(host, AGY_ID, SERVER_HOST);
    host.connectedHosts.add("host_mac");
    host.projectSources.set("proj_plugins", [
      { hostId: SERVER_HOST, isDefault: false },
      { hostId: "host_mac", isDefault: true },
    ]);

    const onMac = await impl("--dry-run");
    expect(onMac.stdout).toContain("planned");
    expect(onMac.stdout).toContain(AGY_RUNG);
    expect(providerReads(host)).toEqual(["host_mac"]);

    const expectReason = async (detail: string) =>
      expectBlocker(await impl("--json"), noRung(`${AGY_RUNG}: ${detail}`));

    // A preset pinned to a machine spawns there, wherever the project lives.
    setPreset(host, IMPL, { machineId: SERVER_HOST });
    await expectReason(UNAVAIL_DETAIL);
    // A known machine that is not connected is refused, as Tasks would refuse it.
    setPreset(host, IMPL, { machineId: "host_mac" });
    host.connectedHosts.delete("host_mac");
    await expectReason("host_mac is not connected");
    setPreset(host, IMPL, { machineId: null });
    host.projectSources.set("proj_plugins", [{ hostId: "host_mac", isDefault: true }]);
    await expectReason("no connected machine holds proj_plugins");
  });

  test("dispatch reads each machine once per call, only for rungs a unit would start on", async () => {
    const { host, impl, implBoth } = await ladderHost(NONE_READY, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
    });
    addTask2(host);
    // Rung 1's legacy preset lives on an offline Mac (remove Implement so legacy rung 1 applies); the pool skips rung 1, so it is never read.
    pinLegacyRungPreset(host, 1, "host_mac");
    host.connectedHosts.add("host_mac");
    host.providerList.byHost["host_mac"] = null;

    const first = await implBoth("--json");
    expect(json(first.stdout).results.map((e) => e["rung"])).toEqual([2, 2]);
    expect(providerReads(host)).toEqual([SERVER_HOST]);
    expect(host.sdkCalls("hosts.list")).toHaveLength(1);
    expect(host.sdkCalls("projects.get")).toHaveLength(1);
    // Units that already have a live thread start nothing and read nothing.
    const beforeAgain = providerReads(host).length;
    expect((await implBoth()).stdout).toContain("exists");
    expect(providerReads(host).slice(beforeAgain)).toEqual([]);
    // --rung reads only the forced rung's machine.
    expect((await impl("--rung", "3", "--again", "--dry-run")).stdout).toContain("planned");
    expect(providerReads(host).slice(beforeAgain)).toEqual([SERVER_HOST]);
  });

  test("a rung started while the role preset was auto follows it back to full", async () => {
    const { host, setLadder, impl, implOk } = await ladderHost(UNROUTED);
    setPermission(host, IMPL, "auto");
    await impl("--rung", "2");
    expect(spawns(host)[0]).toMatchObject({ providerId: "codex", permissionMode: "auto" });

    setPermission(host, IMPL, "full");
    await setLadder([OPUS, ANTIGRAVITY]);
    await implOk("--rung", "2", "--again");
    expect(spawns(host)[1]).toMatchObject({ providerId: AGY_ID, permissionMode: "full" });
  });

  test("dispatch still skips an unauthenticated codex rung when the readiness probe takes 3.2 s", async () => {
    const { host, implOk } = await ladderHost(UNROUTED, { ladder: [CODEX, OPUS] });
    codexAuth(host);
    host.providerStates.hold = sleep(3_200);
    expect(firstResult(await implOk("--json"))).toMatchObject({
      state: "started",
      rung: 2,
      providerId: "claude-code",
      skipped: [`${CODEX_RUNG1}: codex is not signed in on ${SERVER_HOST}`],
    });
  }, 10_000);

  test("when every rung is ineligible (disabled, not signed in, not connected, or pool), dispatch starts nothing and refuses with each rung's reason and fix", async () => {
    const { host, impl } = await ladderHost(CLAUDE_CAPPED, { ladder: [ANTIGRAVITY, CODEX, OPUS] });
    disableProvider(host, AGY_ID);
    codexAuth(host);
    const r12 = `${AGY_RUNG}: ${AGY_DIS}; ${CODEX_RUNG2}: codex is not signed in on ${SERVER_HOST}`;
    const fix12 = `rung 1: ${AGY_DIS_FIX()}, or use another rung; rung 2: ${CODEX_LOGIN_FIX(SERVER_HOST)}, or use another rung`;
    const expectAllRefused = async (reason: string, fix: string) => {
      const res = await impl("--json");
      expect(res.exitCode).toBe(1);
      expectBlocker(res, reason, fix);
      expect(spawns(host)).toEqual([]);
    };

    // 1. All rungs refused by bb or pool (keeps each bb rung's own fix plus the pool --rung hint).
    await expectAllRefused(
      noRung(r12, `${rungLabel(3, OPUS)}: no ready claude account with opus left`),
      `${fix12}; bb captain dispatch ${T1} --role Implement --rung <n> to start on a rung the pool skipped anyway; bb pool status shows when accounts reset`,
    );

    // 2. Every rung refused by bb (disabled, not signed in, not connected -> each rung's fix, no --rung hint).
    // Remove the template row so the legacy rung preset supplies rung 3's offline machine.
    host.pool.status = UNROUTED;
    pinLegacyRungPreset(host, 3, "host_mac");
    await expectAllRefused(
      noRung(r12, `${rungLabel(3, OPUS)}: host_mac is not connected`),
      `${fix12}; rung 3: reconnect host_mac, or use another rung; or add a rung in Captain settings`,
    );
  });

  test("provider state checks fail open when unread or unknown, skip not_installed/unsupported_version, and probe lazily once per (host, provider)", async () => {
    // Disabled rung 1 is caught by catalog without probing providerStates for it;
    // two tasks in one dispatch share one catalog read and one providerStates read for rung 2.
    const { host, impl, implOk, implBoth } = await ladderHost(UNROUTED, {
      ladder: [ANTIGRAVITY, CODEX],
    });
    host.addTask(T2, { title: "Check memoization" });
    disableProvider(host, AGY_ID);
    expectCliOk(await implBoth("--dry-run"));
    expect(host.sdkCalls("providers.catalog")).toHaveLength(1);
    expect(host.sdkCalls("system.providerStates")).toMatchObject([
      { hostId: SERVER_HOST, providerId: "codex" },
    ]);

    // Re-enable Antigravity; unread providerStates fails open on dispatch (rung 1 picked, skipped empty).
    setCatalog(host, AGY_ID, { enabled: true });
    const ps = (providerId: string, status: FakeProviderState["status"]): FakeProviderState => ({
      providerId,
      status,
    });
    for (const states of [null, [ps(AGY_ID, "unknown"), ps("codex", "ready")]]) {
      // status: "unknown" fails open (e.g. a provider that does not report readiness).
      host.providerStates.value = states;
      expect(firstResult(await implOk("--dry-run", "--json"))).toMatchObject({
        state: "planned",
        rung: 1,
        providerId: AGY_ID,
        skipped: [],
      });
    }

    // maintenance.health: false skips the providerStates probe altogether.
    const statesBefore = host.sdkCalls("system.providerStates").length;
    const listed = host.providerList.value?.find((e) => e.id === AGY_ID);
    if (listed) listed.reportsHealth = false;
    await implOk("--dry-run");
    expect(host.sdkCalls("system.providerStates").slice(statesBefore)).toEqual([]);
    if (listed) listed.reportsHealth = true;

    // not_installed and unsupported_version are skipped with specific reasons and fixes.
    host.providerStates.value = [ps(AGY_ID, "not_installed"), ps("codex", "unsupported_version")];
    const broken = await impl("--json");
    expect(broken.exitCode).toBe(1);
    expectBlocker(
      broken,
      noRung(
        `${AGY_RUNG}: ${AGY_ID} is not installed on ${SERVER_HOST}`,
        `${CODEX_RUNG2}: codex is an unsupported version on ${SERVER_HOST}`,
      ),
      `rung 1: install ${AGY_ID} on ${SERVER_HOST}, or use another rung; rung 2: update codex on ${SERVER_HOST}, or use another rung; or add a rung in Captain settings`,
    );
  });
});

describe("bb captain dispatch on a ladder", () => {
  test("--dry-run names the rung without preset writes, and dispatch starts on the first eligible rung", async () => {
    const { host, store, as, implOk } = await ladderHost(CLAUDE_CAPPED);
    const dry = expectCliOk(
      await as(["dispatch", T1, "--role", "Review", "--dry-run", "--base-branch", "crew/x"]),
    );
    expect(anyTaskCalls(host, "createPreset", "updatePreset", "delegate")).toEqual([]);
    expect(spawns(host)).toEqual([]);
    expect(dry.stdout).toBe(
      `${T1}  -  Review  planned  rung 2 codex gpt-6-astra high; skipped rung 1 claude-code claude-fable-5-2 high: no ready claude account with fable left · preset Captain Review · 2 · machine the repo's source machine · branch crew/x\n`,
    );

    const result = await implOk();
    expect(result.stdout).toContain(
      `started  ${CODEX_RUNG2}; skipped ${rungLabel(1, OPUS)}: no ready claude account with opus left`,
    );
    expect(spawns(host)).toMatchObject([
      {
        ...CODEX,
        permissionMode: "full",
        environment: {
          type: "host",
          hostId: SERVER_HOST,
          workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
        },
      },
    ]);
    expect(anyTaskCalls(host, "createPreset", "updatePreset", "delegate")).toEqual([]);
    expect(store.crewRole(result.stdout.trim().split(/\s{2,}/u)[1] ?? "")).toMatchObject({
      role: "implement",
      rung: 2,
    });
  });

  test("--rung forces a rung even when it is not eligible; a rung past the ladder is refused", async () => {
    const { host, impl, implOk } = await ladderHost(CLAUDE_CAPPED);
    expect((await implOk("--rung", "1")).stdout).toContain(
      `started  ${rungLabel(1, OPUS)} (forced)`,
    );
    expect(spawns(host)).toMatchObject([OPUS]);
    const past = await impl("--rung", "3", "--again");
    expect(past.exitCode).not.toBe(0);
    expect(past.stdout + past.stderr).toContain("Implement's ladder has 2 rungs, not 3");
    expect(spawns(host)).toHaveLength(1);
  });

  test("with no eligible rung it refuses and starts nothing, while rerunning a live thread reports exists", async () => {
    const { host, impl, implOk } = await ladderHost(NONE_READY);
    const res = await impl("--json");
    expect([res.exitCode, spawns(host)]).toEqual([1, []]);
    expectBlocker(
      res,
      noRung(
        `${rungLabel(1, OPUS)}: no ready claude account with opus left`,
        `${CODEX_RUNG2}: no ready codex account`,
      ),
      expect.stringContaining("--rung <n>"),
    );
    host.pool.status = ALL_READY;
    await implOk();
    host.pool.status = NONE_READY;
    expect((await implOk()).stdout).toContain("exists");
    expect(spawns(host)).toHaveLength(1);
  });

  test("a ladder saved in settings is what dispatch starts on; the shared Tasks preset is untouched", async () => {
    const { host, rpc, setLadder, impl } = await ladderHost();
    const shared = { ...presetNamed(host, IMPL) };
    const sonnet = { ...OPUS, model: "claude-sonnet-5-5", reasoningLevel: "medium" };
    await setLadder([sonnet]);
    const ladders = await rpc<{ roles: { role: string; custom: boolean; rungs: unknown[] }[] }>(
      "ladders",
    );
    expect(ladders.roles.find((e) => e.role === "implement")).toMatchObject({
      custom: true,
      rungs: [{ model: "claude-sonnet-5-5" }],
    });
    expect((await impl()).stdout).toContain(rungLabel(1, sonnet));
    expect(spawns(host)[0]).toMatchObject(sonnet);
    // Tasks' own Implement preset, which other dispatches use, keeps its model.
    expect(presetNamed(host, IMPL)).toEqual(shared);
    expect(anyTaskCalls(host, "createPreset", "updatePreset")).toEqual([]);

    // A later ladder change updates the next spawn directly, still never touching Tasks presets.
    const haiku = { ...OPUS, model: "claude-haiku-5-5", reasoningLevel: "low" };
    await setLadder([haiku]);
    await impl("--again");
    expect(spawns(host)[1]).toMatchObject(haiku);
    expect(presetNamed(host, IMPL)).toEqual(shared);
  });

  test.each(["together", "concurrently"] as const)(
    "two tasks dispatched %s onto rung 2 both spawn cleanly with no preset creation",
    async (mode) => {
      const { host, as, impl, implBoth } = await ladderHost();
      addTask2(host);
      if (mode === "together") {
        expect(presetNamed(host, "Captain Implement · 2")).toBeUndefined();
        const res = expectCliOk(await implBoth("--rung", "2", "--json"));
        expect(json(res.stdout).results.map((i) => i["state"])).toEqual(["started", "started"]);
      } else {
        const res = await Promise.all([
          impl("--rung", "2"),
          as(["dispatch", T2, "--role", IMPL, "--rung", "2"]),
        ]);
        expect(res.map((r) => r.exitCode)).toEqual([0, 0]);
      }
      expect(taskCalls(host, "createPreset")).toEqual([]);
      const codex = { providerId: "codex", model: "gpt-6-astra" };
      expect(spawns(host)).toMatchObject([codex, codex]);
    },
  );
});

type FailureOpts = {
  rung?: string;
  reported?: boolean;
  /** The Implement ladder the thread starts on, saved before the dispatch. */
  ladder?: unknown[];
  /** Tasks keeps refusing the attach, so the thread stays never-attached crew. */
  unattached?: boolean;
  hostOptions?: FakeOptions;
  imported?: boolean;
};

async function dispatchedFailure(
  pool: FakePool,
  options: FailureOpts,
  fail: (h: CaptainHost, id: string) => void,
) {
  const setup = await ladderHost(ALL_READY, options.hostOptions);
  const { host, setLadder, impl } = setup;
  if (options.imported) {
    setPreset(host, IMPL, { instructions: "local launch" });
    expectCliOk(await setup.as(["role", "import"]));
    host.tasks.calls.length = 0;
    host.tasks.presets = [];
    host.tasks.failing.add("listPresets");
    host.tasks.failing.add("createPreset");
    await host.reload();
    expectCliOk(await impl("--dry-run"));
  }
  if (options.ladder !== undefined) await setLadder(options.ladder);
  if (options.unattached) host.tasks.failing.add("taskThreadsAttach");
  await impl(...(options.rung === undefined ? [] : ["--rung", options.rung]), "--json");
  const failed = lastCrew(host);
  if (options.reported) host.report(T1, failed);
  host.setNow(host.now() + 1_000);
  fail(host, failed);
  host.pool.status = pool;
  host.sent.length = 0;
  return { ...setup, failed };
}

/** A dispatched Implement thread that then fails on a rate limit bb declined to retry. */
async function rateLimited(
  pool: FakePool,
  options: FailureOpts & { decision?: "decline" | "retry" | "none"; error?: unknown } = {},
) {
  return dispatchedFailure(pool, options, (host, failed) =>
    failRateLimit(host, failed, {
      decision: options.decision,
      error: options.error,
      retryAt: FAR,
    }),
  );
}

/** Add a second task, dispatch Implement, and mirror `first`'s rate-limit error onto it. */
async function addSecondRateLimited(
  setup: Awaited<ReturnType<typeof rateLimited>>,
  pool: FakePool,
) {
  const { host, as, failed: first } = setup;
  addTask2(host);
  host.pool.status = ALL_READY;
  const second = String(
    firstResult(await as(["dispatch", T2, "--role", IMPL, "--json"]))?.["thread"],
  );
  host.pool.status = pool;
  host.updateThread(second, { status: "error", updatedAt: host.now() });
  host.events.set(second, host.events.get(first) ?? []);
  host.retryDecisions.set(second, host.retryDecisions.get(first));
  return second;
}

const INELIGIBLE_RUNG_CASES: [string, (h: CaptainHost) => void, string | null, (typeof OPUS)[]?][] =
  [
    [
      "permission mode unsupported",
      (h) => setPermission(h, IMPL, "auto"),
      `${AGY_ID} does not take permission mode auto`,
    ],
    ["provider missing", (h) => dropProvider(h, AGY_ID), null],
    ["provider disabled", (h) => disableProvider(h, AGY_ID), AGY_DIS],
    [
      "provider signed out",
      (h) => codexAuth(h),
      `codex is not signed in on ${SERVER_HOST}`,
      [OPUS, CODEX, ANTIGRAVITY],
    ],
    [
      "rung pinned to disconnected machine",
      (h) => pinLegacyRungPreset(h, 2, "host_mac"),
      "host_mac is not connected",
    ],
    [
      "role preset deleted and provider missing",
      (h) => {
        dropProvider(h, AGY_ID);
        h.tasks.presets = h.tasks.presets.filter((p) => p.name !== IMPL);
      },
      null,
    ],
  ];

const toggle = (set: Set<string>, key: string) => (set.add(key), () => set.delete(key));
const UNREAD_FALLBACK_CASES: [string, (h: CaptainHost) => () => unknown][] = [
  [
    "providers",
    (h) => {
      const saved = h.providerList.value;
      h.providerList.value = null;
      return () => (h.providerList.value = saved);
    },
  ],
  ["presets", (h) => toggle(h.tasks.failing, "listPresets")],
  ["hosts.list", (h) => toggle(h.sdkFailing, "hosts.list")],
  ["projects.get", (h) => toggle(h.sdkFailing, "projects.get")],
];

describe("rate-limit fallback", () => {
  test("restarts on the next eligible rung reading presets once, archives the failed thread, and wakes once", async () => {
    const { host, store, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    host.tasks.calls.length = 0;
    await runPasses(host);

    expect(spawns(host).slice(1)).toMatchObject([
      {
        ...CODEX,
        permissionMode: "full",
        parentThreadId: captainId,
        senderThreadId: captainId,
        parentNotifications: "stuck",
        prompt: expect.stringContaining("bb captain role show --contract"),
        origin: "plugin",
        originPluginId: "captain",
      },
    ]);
    const restarted = lastCrew(host);
    expect(restarted).not.toBe(failed);
    const config = await host.resolveConfig({
      thread: { id: restarted, parentThreadId: captainId },
      pluginMetadata: await host.bb.sdk.threads.getPluginMetadata({ threadId: restarted }),
    });
    expect(config.instructions).toContain("# Role: Implement");
    expect(config.instructions).toContain("bb captain report <key>");
    expect([taskCalls(host, "delegate"), archivedAt(host, failed) !== null]).toEqual([[], true]);
    expect(taskCalls(host, "listPresets")).toHaveLength(1);
    expect(sentTo(host, captainId).map((m) => m.senderThreadId)).toEqual([undefined]);
    expect(store.crewRole(restarted)).toMatchObject({ role: "implement", rung: 2 });
    expect(sentTexts(host, captainId)).toEqual([
      `[captain] ${T1} Implement ${failed} hit a provider rate limit on rung 1 (claude-code claude-opus-5-5 high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);
    // A second pass, and a thread.failed nudge, find nothing left to do.
    await runPasses(host);
    expect([spawns(host).length, sentTo(host, captainId).length]).toEqual([2, 1]);
  });

  test("a pass cut off between the restart and the archive is finished by the next, without a second restart", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    host.archiveFails.add(failed);
    await runPasses(host);
    expect([spawns(host).length, sentTo(host, captainId)]).toEqual([2, []]);
    host.archiveFails.delete(failed);
    await runPasses(host);
    expect([spawns(host).length, sentTo(host, captainId).length]).toEqual([2, 1]);
    expect(archivedAt(host, failed)).not.toBeNull();
  });

  test("a thread the Captain already dispatched by hand counts as the restart: no second start", async () => {
    const { host, impl, captainId, failed } = await rateLimited(CLAUDE_CAPPED);
    const manualId = String(firstResult(await impl("--again", "--json"))?.["thread"]);
    expect(manualId).not.toBe(failed);
    await runPasses(host);
    expect([spawns(host).length, archivedAt(host, failed) !== null]).toEqual([2, true]);
    expect(sentTexts(host, captainId)).toEqual([
      expect.stringContaining(`as ${manualId} with the same brief`),
    ]);
  });

  test("after the last rung it wakes the Captain as blocked, starts nothing and keeps the failed thread", async () => {
    const { host, captainId, failed } = await rateLimited(NONE_READY, { rung: "2" });
    await runPasses(host, 2);
    expect([spawns(host).length, archivedAt(host, failed)]).toEqual([1, null]);
    expect(sentTexts(host, captainId)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^\\[captain\\] Blocked: ${T1} Implement ${failed} hit a provider rate limit on rung 2 \\(codex gpt-6-astra high\\), and no later rung`,
          "u",
        ),
      ),
    ]);
  });

  test("leaves a retry bb queued to bb, and waits out the grace when provider-retry has not decided", async () => {
    const queued = await rateLimited(CLAUDE_CAPPED, { decision: "retry" });
    await runPasses(queued.host);
    expect([spawns(queued.host).length, sentTo(queued.host, queued.captainId)]).toEqual([1, []]);

    const undecided = await rateLimited(CLAUDE_CAPPED, { decision: "none" });
    await runPasses(undecided.host);
    expect(spawns(undecided.host)).toHaveLength(1);
    undecided.host.setNow(undecided.host.now() + RETRY_GRACE_MS);
    await runPasses(undecided.host);
    expect(spawns(undecided.host)).toHaveLength(2);
  });

  test("an ACP agent's quota error, which bb records as text with no errorInfo, restarts on the next rung", async () => {
    const { host, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
      error: ACP_QUOTA_ERROR,
    });
    await runPasses(host);
    expect([spawns(host).length, archivedAt(host, failed) !== null]).toEqual([2, true]);
    expect(sentTexts(host, captainId)).toEqual([
      expect.stringContaining(`${failed} hit a provider rate limit on rung 1`),
    ]);
  });

  test.each(INELIGIBLE_RUNG_CASES)(
    "passes over an ineligible rung (%s) to rung 3",
    async (_label, setup, skippedDetail, ladder = [OPUS, ANTIGRAVITY, CODEX]) => {
      const { host, fb, captainId, failed } = await rateLimited(CLAUDE_CAPPED, { ladder });
      setup(host);
      await runPasses(host);
      const skipped =
        skippedDetail !== null ? `${rungLabel(2, ladder[1]!)}: ${skippedDetail}` : null;
      expect(fb(failed)).toMatchObject({ toRung: 3, ...(skipped && { skipped: [skipped] }) });
      expect(restartedRung(host)).toBe(3);
      if (skipped)
        expect(sentTexts(host, captainId)).toEqual([
          expect.stringContaining(`Skipped ${skipped}.`),
        ]);
    },
  );

  test("fails open when providerStates throws, returns missing rows, or on an unknown spawn place, so fallback still restarts", async () => {
    for (const mutate of [
      // 1. providerStates throws (null in test host): treated as unknown, restarts on rung 2.
      (h: CaptainHost) => (h.providerStates.value = null),
      // 2. providerStates returns no row for the candidate provider: treated as unknown, restarts on rung 2.
      (h: CaptainHost) => (h.providerStates.value = []),
      // 3. Unknown spawn place (personal project-default) stays unread: false even if catalog fails.
      (h: CaptainHost) => {
        h.projectKinds.set("proj_plugins", "personal");
        setPreset(h, IMPL, { environmentKind: "project-default" });
        h.providerCatalog.value = null;
      },
    ]) {
      const { host, fb, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      mutate(host);
      await runPasses(host);
      expect([fb(failed)?.toRung, restartedRung(host)]).toEqual([2, 2]);
    }
  });

  test("a slow providerStates probe is capped inside the fallback budget and never makes the pass log check skipped", async () => {
    expect(HEALTH_DEADLINE_MS).toBeGreaterThanOrEqual(10_000);
    expect(FALLBACK_CHECK_BUDGET_MS).toBeLessThan(CAPTAIN_DEADLINE_MS);
    expect(FALLBACK_HEALTH_DEADLINE_MS).toBeLessThan(FALLBACK_CHECK_BUDGET_MS);

    const hung = deferred();
    const { host, fb, failed } = await rateLimited(CLAUDE_CAPPED, {
      ladder: [OPUS, ANTIGRAVITY, CODEX],
      hostOptions: {
        captainDeadlineMs: 400,
        fallbackCheck: { healthDeadlineMs: 60, totalBudgetMs: 120 },
      },
    });
    host.providerStates.hold = hung.promise;
    const pass = await host.server.check.pass();
    hung.resolve();
    expect([pass.skipped, hasLog(host, "check skipped")]).toEqual([[], false]);
    expect([fb(failed)?.toRung, restartedRung(host)]).toEqual([2, 2]);
  });

  test("aborting a pass after one fallback's wake is claimed stops the next spawn without losing either wake line", async () => {
    const setup = await rateLimited(CLAUDE_CAPPED);
    const { host, store, fb, captainId, failed: first } = setup;
    const second = await addSecondRateLimited(setup, CLAUDE_CAPPED);

    // Abort the pass as soon as the first fallback claims its wake notice, before the second spawns.
    const passAbort = new AbortController();
    const originalClaim = store.claimNotice.bind(store);
    let claimedFirst: string | null = null;
    const [firstKey, secondKey] = [NOTICE.fallbackWake(first), NOTICE.fallbackWake(second)];
    store.claimNotice = (key, at) => {
      const claimed = originalClaim(key, at);
      if (claimed && claimedFirst === null && (key === firstKey || key === secondKey)) {
        claimedFirst = key === firstKey ? first : second;
        passAbort.abort(new Error("pass deadline"));
      }
      return claimed;
    };

    await host.server.check.pass(passAbort.signal).catch(() => undefined);
    // Let the in-flight fallback loop settle after `withDeadline` rejected on abort.
    await sleep(25);

    expect(claimedFirst).not.toBeNull();
    const pending = claimedFirst === first ? second : first;
    // The second fallback was stopped before spawning, and the aborted pass released its claim instead of steering.
    expect([spawns(host).length, sentTo(host, captainId)]).toEqual([3, []]);
    expect([fb(pending)?.newThreadId, fb(String(claimedFirst))?.wokeAt]).toEqual([null, null]);
    // The next pass finishes the second fallback and delivers both wakes without losing the first.
    await runPasses(host);
    expect(spawns(host)).toHaveLength(4);
    const wakes = sentTexts(host, captainId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`${T1} Implement ${first}`);
    expect(wakes[0]).toContain(`${T2} Implement ${second}`);
  });

  test.each(UNREAD_FALLBACK_CASES)(
    "waits while %s is unread, then restarts on rung 3",
    async (_label, breakIt) => {
      const { host, fb, captainId, failed } = await rateLimited(CLAUDE_CAPPED, {
        ladder: [OPUS, ANTIGRAVITY, CODEX],
      });
      setPermission(host, IMPL, "auto");
      const restore = breakIt(host);

      await runPasses(host);
      expect([fb(failed), spawns(host).length, sentTo(host, captainId)]).toEqual([null, 1, []]);
      restore();
      await runPasses(host);
      expect([fb(failed)?.toRung, restartedRung(host)]).toEqual([3, 3]);
    },
  );

  test("reads only rungs after the failed one: an offline machine on a used rung blocks nothing", async () => {
    const used = await rateLimited(ALL_READY, { ladder: [OPUS, CODEX] });
    pinLegacyRungPreset(used.host, 1, "host_mac");
    used.host.connectedHosts.add("host_mac");
    used.host.providerList.byHost["host_mac"] = null;
    await runPasses(used.host);
    expect(restartedRung(used.host)).toBe(2);
    expect(providerReads(used.host)).not.toContain("host_mac");

    // After the last rung there is nothing to read: the Captain is woken as blocked.
    const last = await rateLimited(NONE_READY, { rung: "2", ladder: [OPUS, CODEX] });
    last.host.providerList.value = null;
    await runPasses(last.host);
    expect(sentTexts(last.host, last.captainId)).toEqual([
      expect.stringMatching(/^\[captain\] Blocked: /u),
    ]);
  });

  test("one pass reads each machine and project once across every failed thread", async () => {
    const setup = await rateLimited(CLAUDE_CAPPED, { ladder: [OPUS, ANTIGRAVITY, CODEX] });
    const { host, fb, failed } = setup;
    const other = await addSecondRateLimited(setup, CLAUDE_CAPPED);
    const n = (m: string) => host.sdkCalls(m).length;
    const [p0, h0, pr0] = [n("providers.list"), n("hosts.list"), n("projects.get")];
    await runPasses(host);
    expect([fb(failed)?.toRung, fb(other)?.toRung]).toEqual([2, 2]);
    expect(providerReads(host).slice(p0)).toEqual([SERVER_HOST]);
    expect(n("hosts.list") - h0).toBe(1);
    expect(n("projects.get") - pr0).toBe(1);
  });

  test("a thread that reported before it failed is not restarted", async () => {
    const { host, captainId } = await rateLimited(CLAUDE_CAPPED, { reported: true });
    await runPasses(host);
    expect(spawns(host)).toHaveLength(1);
    expect(sentTo(host, captainId).filter((m) => m.text.includes("rate limit"))).toEqual([]);
  });
});

/** agy's quota notice as bb recorded it on crew thread thr_pymjzqpk2h (2026-11-29). */
const AGY_QUOTA_TEXT =
  "\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h13m19s.\n";
const AGY = { providerId: "antigravity", model: "gemini-4-carbon", reasoningLevel: "high" };
/** A last rung of Codex with no ready account, so a fallback from rung 1 is blocked. */
const CODEX_OUT: FakePool = makePool([acct("codex", "exhausted")], { codex: true });

type FakeEvent = NonNullable<ReturnType<CaptainHost["events"]["get"]>>[number];

/**
 * One turn as bb records it for agy, in the shape of thr_pymjzqpk2h's
 * events: `turn/started`, the last agentMessage's `item/completed` (none for
 * an interrupted or empty turn), then `turn/completed` on the same turn id.
 */
function turnEvents(turnId: string, text: string | null, at = 0): FakeEvent[] {
  const scope = { kind: "turn", turnId };
  const data = { providerThreadId: "a4a5733d-f7ae-4451-bf53-9dce350f30a4" };
  return [
    { type: "turn/started", createdAt: at - 5, scope, data },
    ...(text === null
      ? []
      : [
          {
            type: "item/completed",
            createdAt: at,
            scope,
            data: { ...data, item: { type: "agentMessage", id: `${turnId}-i1`, text } },
          },
        ]),
    { type: "turn/completed", createdAt: at, scope, data: { ...data, status: "completed" } },
  ];
}

/** Run the thread for one more turn that ends on `text`, and leave it idle. */
function runAgain(h: CaptainHost, id: string, text: string | null, turnId = "da6422a8c2-t9") {
  h.setNow(h.now() + 1_000);
  h.events.set(id, [...(h.events.get(id) ?? []), ...turnEvents(turnId, text, h.now())]);
  h.updateThread(id, { status: "idle", updatedAt: h.now() });
}

/**
 * An Implement thread on the first-class Antigravity provider whose last turn
 * agy ended on its quota notice: no `provider/error`, and the thread idle.
 */
async function agyQuotaIdle(
  pool: FakePool,
  options: FailureOpts & {
    lastText?: string;
    providerId?: string;
    /** A later turn's last message, or null for a later turn with no item. */
    laterTurn?: string | null;
    pendingInteraction?: boolean;
  } = {},
) {
  return dispatchedFailure(
    pool,
    { ...options, ladder: [{ ...AGY, providerId: options.providerId ?? AGY.providerId }, CODEX] },
    (h, failed) => {
      h.events.set(failed, [
        ...turnEvents("da6422a8c2-t1", "Done.", h.now() - 700),
        ...turnEvents("da6422a8c2-t2", options.lastText ?? AGY_QUOTA_TEXT, h.now()),
      ]);
      if (options.laterTurn !== undefined) runAgain(h, failed, options.laterTurn, "da6422a8c2-t3");
      h.updateThread(failed, {
        status: "idle",
        updatedAt: h.now(),
        hasPendingInteraction: options.pendingInteraction === true,
      });
    },
  );
}

async function heldAgy(failSend = false, opts?: Parameters<typeof agyQuotaIdle>[1]) {
  const ctx = await agyQuotaIdle(CODEX_OUT, opts);
  if (failSend) ctx.host.sendFails.add(ctx.captainId);
  await runPasses(ctx.host);
  return ctx;
}

async function dispatchIdleTurn(
  h: CaptainHost,
  as: (argv: string[]) => Promise<unknown>,
  key: string,
  turnId: string,
  text: string,
  deltaMs = 1_000,
) {
  h.addTask(key, { title: `Task ${key}` });
  await as(["dispatch", key, "--role", IMPL, "--json"]);
  const id = lastCrew(h);
  if (deltaMs > 0) h.setNow(h.now() + deltaMs);
  h.events.set(id, turnEvents(turnId, text, h.now()));
  touchThread(h, id, "idle", 0);
  return id;
}

/**
 * Two Blocked wakes, one per quota turn, and the hold now open is the second
 * turn's own: its `held_seq` is the newest `turn/completed`, still held.
 */
function expectSecondBlocked(h: CaptainHost, cap: string, failed: string) {
  const secondSeq = (h.events.get(failed) ?? []).findLastIndex((e) => e.type === "turn/completed");
  expect(spawns(h)).toHaveLength(1);
  expect(h.server.store.fallback(failed)).toMatchObject({
    heldSeq: secondSeq,
    holdReleased: false,
  });
  expect(sentTexts(h, cap)).toEqual([blockedLine(failed), blockedLine(failed)]);
}

type StatusRows = { rows: { thread: string | null; state: string; note: string }[] };

describe("rate-limit fallback on an Antigravity quota turn left idle", () => {
  test("restarts on the next rung (native and ACP), archives the idle thread, and wakes once", async () => {
    const { host, captainId, failed } = await agyQuotaIdle(ALL_READY);
    await runPasses(host);
    expect(spawns(host)).toMatchObject([AGY, CODEX]);
    expect(archivedAt(host, failed)).not.toBeNull();
    const restarted = lastCrew(host);
    expect(sentTexts(host, captainId)).toEqual([
      `[captain] ${T1} Implement ${failed} hit a provider rate limit on rung 1 (antigravity gemini-4-carbon high); restarted on rung 2 (codex gpt-6-astra high) as ${restarted} with the same brief, and archived ${failed}.`,
    ]);
    advancePastStall(host);
    await runPasses(host);
    expect([spawns(host).length, sentTo(host, captainId).length]).toEqual([2, 1]);

    // The ACP route to agy falls back the same way (assumed: no ACP quota turn was observed).
    // The event shape is the first-class provider's; agy over ACP may report a JSON-RPC error instead.
    const acp = await agyQuotaIdle(ALL_READY, { providerId: AGY_ID });
    await runPasses(acp.host);
    expect([spawns(acp.host).length, archivedAt(acp.host, acp.failed) !== null]).toEqual([2, true]);
  });

  type HeldOpt = {
    stall?: boolean;
    passes?: number;
    second?: boolean;
    check?: (h: CaptainHost, id: string) => void;
  };
  test.each<[string, boolean, (h: CaptainHost, id: string) => Promise<void> | void, HeldOpt]>([
    [
      // Opening the thread marks it read: bb bumps updatedAt, but no turn runs.
      "after the last rung the thread is held as failed: one Blocked wake, even after a mark-read",
      false,
      (h, id) => touchThread(h, id),
      { stall: true, check: (h, id) => expect(archivedAt(h, id)).toBeNull() },
    ],
    [
      "a held thread runs again into another quota: its own Blocked wake, and no stall wake",
      false,
      (h, id) => runAgain(h, id, AGY_QUOTA_TEXT),
      { stall: true, second: true },
    ],
    [
      "a held thread that turns active, then idle with no new turn, gets no second Blocked",
      false,
      async (h, id) => {
        touchThread(h, id, "active");
        await runPasses(h);
        touchThread(h, id, "idle");
      },
      {
        passes: 1,
        check: (h, id) => expect(h.server.store.fallback(id)).toMatchObject({ holdReleased: true }),
      },
    ],
    [
      "a Blocked wake still owed when the thread runs again is sent once sending works",
      true,
      (h, id) => runAgain(h, id, "Picked the task back up after the reset."),
      {},
    ],
    [
      "a second quota turn after an unsent Blocked wake gets its own Blocked once sending works",
      true,
      (h, id) => runAgain(h, id, AGY_QUOTA_TEXT),
      { passes: 3, second: true },
    ],
  ])("%s", async (_name, failSend, act, opts) => {
    const { host, captainId, failed } = await heldAgy(failSend);
    await act(host, failed);
    await runPasses(host);
    if (failSend) host.sendFails.delete(captainId);
    if (opts.stall) advancePastStall(host);
    await runPasses(host, opts.passes ?? 2);
    if (opts.second) expectSecondBlocked(host, captainId, failed);
    else expectBlockedOnce(host, captainId, failed);
    opts.check?.(host, failed);
  });

  test("a held thread reads as failed in status, tell --stalled skips it, and dispatch starts fresh", async () => {
    const { host, as, impl, failed } = await heldAgy();
    advancePastStall(host);
    const status = JSON.parse((await as(["status", "--all", "--json"])).stdout) as StatusRows;
    expect(status.rows.find((r) => r.thread === failed)).toMatchObject({
      state: "failed",
      note: expect.stringContaining("quota reached; rate-limit fallback took it"),
    });
    host.sent.length = 0;
    await as(["tell", "--stalled", "--message", "Post your report."]);
    expect(sentTo(host, failed)).toEqual([]);
    const again = firstResult(await impl("--json"));
    expect([again?.["state"], spawns(host).length]).toEqual(["started", 2]);
    expect(String(again?.["thread"])).not.toBe(failed);
  });

  test("a held thread that runs again is released, never re-judges its closed turn, and stalls if it still does not report", async () => {
    const { host, fb, captainId, failed } = await heldAgy();
    const answered = host.events.get(failed) ?? [];
    expect(sentTo(host, captainId)).toHaveLength(1);
    runAgain(host, failed, "Picked the task back up after the reset.");
    await runPasses(host);
    // The blocked fallback closed with the hold: a later quota turn is judged afresh.
    expect(fb(failed)).toBeNull();
    // No live flow reads the held turn as newest after a close, since a close needs a later
    // turn: an events read that has lost the later turn stands in for one, keeping seqs.
    host.events.set(failed, answered);
    for (let i = 0; i < 2; i++) {
      touchThread(host, failed);
      await runPasses(host);
    }
    expect(fb(failed)).toBeNull();
    expect(sentTo(host, captainId).filter((m) => m.text.includes("Blocked:"))).toHaveLength(1);
    advancePastStall(host);
    await runPasses(host);
    expect(spawns(host)).toHaveLength(1);
    const wakes = sentTexts(host, captainId);
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toContain(failed);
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
      const { host, fb, failed } = await agyQuotaIdle(ALL_READY, opts);
      await runPasses(host);
      expect([spawns(host).length, archivedAt(host, failed), fb(failed)]).toEqual([1, null, null]);
    }
  });

  test("a never-attached held thread is not reused: dispatch starts a fresh one", async () => {
    const { host, impl, captainId, failed } = await heldAgy(false, { unattached: true });
    expectBlockedOnce(host, captainId, failed);
    expect(host.tasks.taskThreads.some((r) => r.threadId === failed)).toBe(false);
    await impl("--json");
    expect(spawns(host)).toHaveLength(2);
    expect(lastCrew(host)).not.toBe(failed);
  });

  test("a hold check whose events read fails costs only that hold: another thread's stall still wakes", async () => {
    const { host, fb, as, captainId, failed } = await heldAgy();
    const second = await dispatchIdleTurn(host, as, T2, "db0000000-t1", "Still on it.");
    // A mark-read moves the held thread's updatedAt, so the pass reads its events, which fail.
    touchThread(host, failed, "idle", 0);
    host.eventsFail.add(failed);
    host.sent.length = 0;

    await runPasses(host);
    advancePastStall(host);
    await runPasses(host);

    const wakes = sentTexts(host, captainId);
    expect(wakes).toEqual([
      expect.stringContaining(`stalled, no report since it fell due: ${T2} ${second}`),
    ]);
    expect(wakes[0]).not.toContain(failed);
    expect(fb(failed)?.heldSeq).not.toBeNull();
    expect(hasLog(host, `fallback hold on ${failed} not checked`)).toBe(true);
  });

  test.each([
    { sentBefore: false, when: "still unsent at the upgrade" },
    { sentBefore: true, when: "sent before the upgrade" },
  ])(
    "a hold an earlier version stamped checked, its wake $when, is read again after the upgrade",
    async ({ sentBefore }) => {
      const { host, fb, captainId, failed } = await heldAgy(true);
      runAgain(host, failed, AGY_QUOTA_TEXT);
      await runPasses(host);

      // What the version before BBP-231 saved at this point: the released hold stamped checked.
      const db = host.bb.storage.database();
      db.prepare("UPDATE fallbacks SET held_checked_at = ? WHERE failed_thread_id = ?").run(
        host.threads.get(failed)?.updatedAt,
        failed,
      );
      if (sentBefore) {
        // The earlier version then sent the owed wake, and kept skipping the hold.
        host.sendFails.delete(captainId);
        await runPasses(host);
        expect(fb(failed)?.wokeAt).toEqual(expect.any(Number));
      }
      db.prepare("DELETE FROM _bb_migrations WHERE id = ?").run(
        MIGRATIONS.findIndex((sql) => sql.includes("fallback_hold_recheck_owed")),
      );
      await host.reload();
      host.sendFails.delete(captainId);
      await runPasses(host, 3);
      expectSecondBlocked(host, captainId, failed);
    },
  );

  test("hold checks that hang stop at their budget, so the pass still sends its stall wakes", async () => {
    const { host, fb, as, captainId } = await agyQuotaIdle(CODEX_OUT, {
      hostOptions: {
        captainDeadlineMs: 1_000,
        fallbackCheck: { holdReadDeadlineMs: 300, holdReadsBudgetMs: 400 },
      },
    });
    // More than the hold checks take at once, and one fewer than the reads of who was stopped do.
    for (let n = 2; n <= 7; n++)
      await dispatchIdleTurn(host, as, `BBPLUGINS-${n}`, `dc${n}-t1`, AGY_QUOTA_TEXT, 0);
    await runPasses(host);
    const held = [...host.threads.keys()].filter((id) => fb(id)?.heldSeq != null);
    expect(held).toHaveLength(7);

    const stalling = await dispatchIdleTurn(host, as, "BBPLUGINS-17", "dd17-t1", "Still on it.");
    // Every held thread was opened since its last check, and its events read hangs.
    for (const id of held) {
      touchThread(host, id, "idle", 0);
      host.eventsHang.add(id);
    }
    host.sent.length = 0;
    await runPasses(host);
    advancePastStall(host);
    expect((await host.server.check.pass()).skipped).toEqual([]);
    expect(sentTexts(host, captainId)).toEqual([
      expect.stringContaining(`stalled, no report since it fell due: BBPLUGINS-17 ${stalling}`),
    ]);
  });

  test("a judged idle thread costs no events read until its updatedAt moves", async () => {
    const { host, store, failed } = await agyQuotaIdle(ALL_READY, { lastText: "Reporting now." });
    const reads = () =>
      host.harness.inspection.sdk
        .callsTo("threads.events.list")
        .filter(([args]) => (args as { threadId: string }).threadId === failed).length;
    await runPasses(host);
    expect(store.agyJudgedAt(failed)).toBe(host.now());
    const before = reads();
    await runPasses(host);
    expect(reads()).toBe(before);
    touchThread(host, failed);
    await runPasses(host);
    expect([reads() > before, spawns(host).length]).toEqual([true, 1]);
  });

  test("a quota turn the user stopped starts no replacement, and neither does an unread one", async () => {
    for (const unread of [false, true]) {
      const { host, failed } = await agyQuotaIdle(ALL_READY);
      if (unread) host.eventsFail.add(failed);
      else host.stopThread(failed);
      host.updateThread(failed, { updatedAt: host.now() + 1 });
      await runPasses(host);
      expect([spawns(host).length, archivedAt(host, failed)]).toEqual([1, null]);
    }
  });

  test("a failed thread the user ran again and stopped is theirs: its open fallback is dropped", async () => {
    const { host, failed, fb } = await rateLimited(ALL_READY);
    host.spawn.mode = "refuse";
    await runPasses(host);
    expect(fb(failed)).toMatchObject({ newThreadId: null });
    host.spawn.mode = "ok";
    host.setNow(host.now() + 1_000);
    host.stopThread(failed);
    const before = spawns(host).length;
    await runPasses(host);
    expect(fb(failed)).toBeNull();
    // Continued, and running again: still theirs.
    touchThread(host, failed, "active");
    await runPasses(host);
    expect([spawns(host).length - before, archivedAt(host, failed)]).toEqual([0, null]);
  });

  test("a failed thread still stopping, its events unread, is neither replaced nor archived", async () => {
    const { host, failed, fb } = await rateLimited(ALL_READY);
    host.spawn.mode = "refuse";
    await runPasses(host);
    host.spawn.mode = "ok";
    const before = spawns(host).length;
    host.updateThread(failed, { status: "stopping", updatedAt: host.now() + 1 });
    host.eventsFail.add(failed);
    await runPasses(host);
    expect([spawns(host).length - before, archivedAt(host, failed)]).toEqual([0, null]);
    expect(fb(failed)).toMatchObject({ newThreadId: null });
  });

  test("a thread Captain itself moves to another model never reads as stopped", async () => {
    const { host, as, failed } = await agyQuotaIdle(ALL_READY);
    await runPasses(host);
    expect(archivedAt(host, failed)).not.toBeNull();
    const { rows } = json<StatusRows>((await as(["status", "--all", "--json"])).stdout);
    expect(rows.map((row) => [row.thread, row.state])).toEqual(
      expect.arrayContaining([
        [lastCrew(host), "working"],
        [failed, "archived"],
      ]),
    );
  });
});

describe("endsOnAgyQuotaNotice", () => {
  test("matches agy's notice as the message's last line, alone or after streamed text", () => {
    for (const [text, want] of [
      [AGY_QUOTA_TEXT, true],
      [`\n\nWaiting for the review lenses to report back.${AGY_QUOTA_TEXT}`, true],
      [`${AGY_QUOTA_TEXT}${AGY_QUOTA_TEXT}`, true],
      [`${AGY_QUOTA_TEXT}\nResumed after the reset.`, false],
      ["Revived the coordinator after the earlier quota stop.", false],
      ["", false],
    ] as const)
      expect(endsOnAgyQuotaNotice(text)).toBe(want);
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
    const err = (detail: string, extra?: Record<string, unknown>) => ({
      message: "Provider error",
      detail,
      ...extra,
    });
    for (const [input, want] of [
      [ACP_QUOTA_ERROR, true],
      [err("Internal error: RESOURCE_EXHAUSTED"), true],
      [err("googleapi: Too Many Requests"), true],
      [err("model gemini-4-neon is out of quota until 2026-11-26T00:00:00Z"), true],
      [err("Rate limit reached, try again later"), true],
      // Other ACP failures are not rate limits, even when agy's stderr mentions its /quota command.
      [
        err(
          'ACP agent "agy" exited unexpectedly (code 1): printmode.go:332] Print mode: running slash command /quota\npanic: runtime error',
        ),
        false,
      ],
      // A provider that classified its error is believed, even when its text reads like a quota.
      [
        err(ACP_QUOTA_ERROR.detail, {
          errorInfo: { category: "max-output-tokens", providerCode: null, httpStatusCode: null },
        }),
        false,
      ],
    ] as const)
      expect(isRateLimit(input)).toBe(want);
  });
});

describe("Captain role settings", () => {
  const DEFAULT_ROLE_SETTINGS = {
    permissionMode: "full",
    environmentKind: "new-worktree",
    baseBranch: null,
    machineId: null,
    instructions: "",
  };

  test("permission advice follows the owner through import, rollback and explicit override", async () => {
    const { host, roleOk, setLadder, impl } = await ladderHost(UNROUTED);
    setPermission(host, IMPL, "auto");
    await setLadder([ANTIGRAVITY, CODEX]);
    const force = () => impl("--rung", "1", "--dry-run", "--json");
    const checkFix = async (fix: string) => {
      const res = await force();
      expect(res.exitCode).toBe(1);
      expect(blockersOf(res)).toMatchObject([{ fix }]);
    };
    const local =
      "bb captain role set implement --permission-mode accept-edits or bb captain role set implement --permission-mode full, or use another rung";
    const legacy =
      "set the Implement preset's permission to accept-edits or full, or use another rung";
    await checkFix(legacy);
    await roleOk("import");
    setPermission(host, IMPL, "full");
    await checkFix(local);
    await roleOk("set", "implement", "--permission-mode", "full");
    expectCliOk(await force());
    setPermission(host, IMPL, "auto");
    await roleOk("rollback");
    await checkFix(legacy);
    setPermission(host, IMPL, "full");
    expectCliOk(await force());
    await roleOk("set", "implement", "--permission-mode", "auto");
    await checkFix(local);
  });

  test("uses local settings across reload, new, dry-run, dispatch and rate-limit restart", async () => {
    const { host, fb, failed } = await rateLimited(CLAUDE_CAPPED, { imported: true });
    await runPasses(host);
    expect(fb(failed)).toMatchObject({ toRung: 2 });
    const starts = host.currentInspection().sdk.callsTo("threads.spawn");
    expect(starts).toHaveLength(2);
    for (const [start] of starts)
      expect(start).toMatchObject({ prompt: expect.stringContaining("local launch") });
    await newCaptain(host, ["--name", "Other", "--repo", "rampage"]);
    expect(anyTaskCalls(host, "listPresets", "createPreset")).toEqual([]);
  });

  test("previews per rung, imports a whole legacy row, keeps explicit edits and restores the prior selection", async () => {
    const { host, store, roleOk, asJson, captainId, setLadder, implOk } = await ladderHost();
    const spec = { ...CODEX, serviceTier: "fast" };
    await setLadder([spec, OPUS]);
    const ladder = store.ladderJson("implement");
    await roleOk("set", "Review", "--base-branch", " explicit ");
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
    expect(preview.json.results.slice(0, 3)).toMatchObject([
      {
        captain: captainId,
        role: "implement",
        rung: 1,
        spec,
        before: DEFAULT_ROLE_SETTINGS,
        after,
      },
      { rung: 2, before: after, after },
      { role: "review", after: { baseBranch: "explicit" } },
    ]);
    expect(store.roleExecution()).toEqual(prior);
    await roleOk("import");
    const applied = store.roleExecution();
    host.tasks.failing.add("listPresets");
    await roleOk("import");
    expect(store.roleExecution()).toEqual(applied);
    await roleOk(
      "set",
      "implement",
      "--instructions",
      "  ",
      "--machine-id",
      " ",
      "--base-branch",
      "edited",
    );
    await roleOk("import");
    expect((await asJson(["role", "show"])).json.results[0]).toMatchObject({
      settings: { ...after, machineId: null, instructions: "", baseBranch: "edited" },
    });
    await roleOk("rollback");
    expect([store.roleExecution(), store.ladderJson("implement")]).toEqual([prior, ladder]);
    host.tasks.calls.length = 0;
    host.tasks.failing.clear();
    setPreset(host, "Captain Implement · 2", {
      ...DEFAULT_ROLE_SETTINGS,
      baseBranch: "updated-v1",
    });
    expect((await implOk("--rung", "2", "--dry-run")).stdout).toContain("branch updated-v1");
    expect(taskCalls(host, "listPresets")).toHaveLength(1);
  });

  test("refuses unavailable or ambiguous v1 and retries with a case-insensitive template and missing review", async () => {
    const { host, store, as, asJson } = await ladderHost();
    const prior = store.roleExecution();
    const refused = async () => {
      expectCliRefused(await as(["role", "import"]), "retry");
      expect(store.roleExecution()).toEqual(prior);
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
    const { results } = (await asJson(["role", "import"])).json;
    expect(results[0]).toMatchObject({ after: { instructions: "template", machineId: null } });
    expect(results[2]).toMatchObject({ after: DEFAULT_ROLE_SETTINGS });
  });
});

test("replacement Review resumes the pinned second round without Implement claims", async () => {
  const s = await ladderHost();
  const { host, captainId, dispatch, as } = s;
  writeDrive(host, captainId, "repos/BBPLUGINS.md", "Repo: org/a");
  const impl = await dispatch(T1);
  host.report(T1, impl, "Final: SECRET IMPLEMENT CLAIM");
  const failed = await dispatch(T1, "Review");
  const taskId = host.tasks.tasks[0]!.id;
  const r = s.store.reviewRound(captainId, taskId)!;
  s.store.saveRound(
    {
      ...r,
      round: 2,
      priorSha: r.currentSha,
      priorBase: r.baseSha,
      currentSha: "c".repeat(40),
      findings: [
        { id: "F1", severity: "high", blocker: true, detail: "missing write", introduced: 1 },
      ],
      fixtureRefs: ["fixture-A"],
      acceptedDecisions: ["accept-A"],
      finalRound: true,
    },
    host.now(),
  );
  expectCliOk(await as(["round", "show", T1, "--json"]));
  host.setNow(host.now() + 1000);
  failRateLimit(host, failed, { retryAt: FAR });
  host.pool.status = CLAUDE_CAPPED;
  await runPasses(host);
  const replacement = lastCrew(host);
  expect(replacement).not.toBe(failed);
  const prompt = String(spawns(host).at(-1)?.["prompt"]);
  for (const part of [
    "F1",
    "fixture-A",
    "accept-A",
    "git diff " + r.currentSha + ".." + "c".repeat(40),
    '"finalRound":true',
  ])
    expect(prompt).toContain(part);
  expect(prompt).not.toContain("SECRET IMPLEMENT CLAIM");
  await host.reload();
  expect(host.server.store.reviewRound(captainId, taskId)).toMatchObject({
    reviewerThreadId: replacement,
    round: 2,
  });
});
