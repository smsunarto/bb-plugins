import { run } from "../../test/run.ts";
import { describe, expect, test } from "vite-plus/test";
import { CAPTAIN_DEADLINE_MS, STALL_WAKE_AFTER_MS } from "./check.ts";
import {
  endsOnAgyQuotaNotice,
  FALLBACK_HEALTH_DEADLINE_MS,
  isRateLimit,
  RETRY_GRACE_MS,
} from "./fallback.ts";
import { FALLBACK_CHECK_BUDGET_MS, HEALTH_DEADLINE_MS } from "./rung-checks.ts";
import { NOTICE } from "./store.ts";
import {
  captainSession,
  crewSpawns as spawns,
  deferred,
  expectCliOk,
  failRateLimit,
  firstResult,
  lastCrew,
  runPasses,
  sentTexts,
  sentTo,
  SERVER_HOST,
  report,
  setRole,
  sleep,
  type CaptainHost,
  type FakeOptions,
  type FakePool,
  type FakeProviderState,
  runPass,
} from "../../test/test-host.ts";

const T1 = "BBP-1";
const T2 = "BBP-2";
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

const blockersOf = (res: { stdout: string }) => firstResult(res)?.["blockers"];
const expectBlocker = (res: { stdout: string }, reason: string, fix?: unknown) =>
  expect(blockersOf(res)).toEqual([
    fix === undefined ? expect.objectContaining({ reason }) : { reason, fix },
  ]);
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
const CODEX_RUNG2 = rungLabel(2, CODEX);
const noRung = (...parts: string[]) =>
  `no rung of Implement's ladder can start now: ${parts.join("; ")}`;
const AGY_DIS = `${AGY_ID} is disabled`;
const AGY_DIS_FIX = (extra = "") => `enable ${AGY_ID}${extra} in Settings → Providers`;
const CODEX_LOGIN_FIX = (h: string) => `sign in to codex on ${h} (run \`codex login\`)`;

describe("rungs on a provider the pool does not route, such as Antigravity", () => {
  test("when every rung is ineligible (disabled, not signed in, or pool), dispatch starts nothing and refuses with each rung's reason and fix", async () => {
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

    // 2. Every rung refused by bb (disabled, not signed in -> each rung's fix, no --rung hint).
    host.pool.status = UNROUTED;
    setProviderState(host, "claude-code", {
      status: "unauthenticated",
      loginCommand: "claude login",
    });
    await expectAllRefused(
      noRung(r12, `${rungLabel(3, OPUS)}: claude-code is not signed in on ${SERVER_HOST}`),
      `${fix12}; rung 3: sign in to claude-code on ${SERVER_HOST} (run \`claude login\`), or use another rung; or add a rung in Captain settings`,
    );
  });
});

type FailureOpts = {
  rung?: string;
  reported?: boolean;
  /** The Implement ladder the thread starts on, saved before the dispatch. */
  ladder?: unknown[];
  /** Linear keeps refusing the attach, so the thread stays never-attached crew. */
  unattached?: boolean;
  hostOptions?: FakeOptions;
  /** Instructions saved on the Implement role before a reload. */
  instructions?: string;
};

async function dispatchedFailure(
  pool: FakePool,
  options: FailureOpts,
  fail: (h: CaptainHost, id: string) => void,
) {
  const setup = await ladderHost(ALL_READY, options.hostOptions);
  const { host, setLadder, impl } = setup;
  if (options.instructions) {
    setRole(host, "implement", { instructions: options.instructions });
    await host.reload();
    expectCliOk(await impl("--dry-run"));
  }
  if (options.ladder !== undefined) await setLadder(options.ladder);
  if (options.unattached) host.tasks.failing.add("taskThreadsAttach");
  await impl(...(options.rung === undefined ? [] : ["--rung", options.rung]), "--json");
  const failed = lastCrew(host);
  if (options.reported) await report(host, T1, failed);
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

describe("rate-limit fallback", () => {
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
    const pass = await runPass(host);
    hung.resolve();
    expect([pass.skipped, hasLog(host, "check skipped")]).toEqual([[], false]);
    expect([fb(failed)?.toRung, restartedRung(host)]).toEqual([2, 2]);
  });

  test("stopping a pass while its first fallback restarts stops the next restart and loses neither wake line", async () => {
    const setup = await rateLimited(CLAUDE_CAPPED);
    const { host, fb, captainId, failed: first } = setup;
    const second = await addSecondRateLimited(setup, CLAUDE_CAPPED);
    const before = spawns(host).length;

    const stopping = new AbortController();
    host.spawn.onSpawn = () => stopping.abort(new Error("pass deadline"));
    const pass = run(host.server.check.pass, stopping.signal);
    await expect(pass).rejects.toThrow("pass deadline");
    await sleep(25);

    // The second never spawned, and nothing was claimed for a message that was not sent.
    expect([spawns(host).length, sentTo(host, captainId)]).toEqual([before + 1, []]);
    for (const thread of [first, second]) {
      expect(fb(thread)?.wokeAt ?? null).toBeNull();
      expect(host.server.store.noticeSentAt(NOTICE.fallbackWake(thread))).toBeNull();
    }
    // The next pass finishes the second fallback and delivers both wakes without losing the first.
    await runPasses(host);
    expect(spawns(host)).toHaveLength(before + 2);
    const wakes = sentTexts(host, captainId);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(`${T1} Implement ${first}`);
    expect(wakes[0]).toContain(`${T2} Implement ${second}`);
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

describe("rate-limit fallback on an Antigravity quota turn left idle", () => {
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

  test("a never-attached held thread is not reused: dispatch starts a fresh one", async () => {
    const { host, impl, captainId, failed } = await heldAgy(false, { unattached: true });
    expectBlockedOnce(host, captainId, failed);
    expect(host.tasks.taskThreads.some((r) => r.threadId === failed)).toBe(false);
    await impl("--json");
    expect(spawns(host)).toHaveLength(2);
    expect(lastCrew(host)).not.toBe(failed);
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
  test("permission advice names the command that fixes it", async () => {
    const { host, roleOk, setLadder, impl } = await ladderHost(UNROUTED);
    await setLadder([ANTIGRAVITY, CODEX]);
    const force = () => impl("--rung", "1", "--dry-run", "--json");
    await roleOk("set", "implement", "--permission-mode", "auto");
    const res = await force();
    expect(res.exitCode).toBe(1);
    expect(blockersOf(res)).toMatchObject([
      {
        fix: "bb captain role set implement --permission-mode accept-edits or bb captain role set implement --permission-mode full, or use another rung",
      },
    ]);
    await roleOk("set", "implement", "--permission-mode", "full");
    expectCliOk(await force());
    expect(host.server.store.roleExecution().settings).toContain('"permissionMode":"full"');
  });
});
