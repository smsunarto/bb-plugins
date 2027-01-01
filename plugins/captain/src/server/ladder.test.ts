import { describe, expect, test } from "vite-plus/test";
import { STALL_WAKE_AFTER_MS } from "./check.ts";
import { isRateLimit } from "./fallback.ts";
import {
  captainSession,
  crewSpawns as spawns,
  expectCliOk,
  failRateLimit,
  firstResult,
  lastCrew,
  runPasses,
  sentTexts,
  sentTo,
  report,
  setRole,
  type CaptainHost,
  type FakeOptions,
  type FakePool,
} from "../../test/test-host.ts";

const T1 = "BBP-1";
const T2 = "BBP-2";
const IMPL = "Implement";
const FAR = 9_000_000_000_000;
const AGY_ID = "acp-antigravity";
const ANTIGRAVITY = { providerId: AGY_ID, model: "gemini-4-neon", reasoningLevel: "high" };
const CODEX = { providerId: "codex", model: "gpt-6-astra", reasoningLevel: "high" };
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
const advancePastStall = (h: CaptainHost) => h.setNow(h.now() + STALL_WAKE_AFTER_MS + 1_000);
const archivedAt = (h: CaptainHost, id: string) => h.threads.get(id)?.archivedAt;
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
