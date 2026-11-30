import { expect, test } from "bun:test";
import { parseAntigravityUsage } from "../src/server/lib/antigravity.ts";
import { builtinAccount, measurementSchema } from "../src/server/lib/builtin.ts";
import { createMenuState } from "../src/server/lib/menu-state.ts";
import { NO_EXTRAS } from "../src/server/lib/extras.ts";
import {
  accountListSchema,
  type MenuAccount,
  type MenuWindow,
  poolProviders,
} from "../src/server/lib/pool.ts";
import { menuBarPick, menuBarShown } from "../src/server/lib/smallest-scope.ts";
import liveAntigravity from "./fixtures/antigravity-usage-live.json";
import exhaustedAntigravity from "./fixtures/antigravity-usage-weekly-exhausted.json";
import livePool from "./fixtures/pool-accounts.json";

const FALLBACK_SESSION = "No session reading, so this shows the next-shortest limit";

/** When the live pool below was read. */
const READ_AT = Date.parse("2026-11-29T23:33:00Z");

/** The live pool, recorded 2026-11-29 with identities redacted. */
const pool = poolProviders(accountListSchema.parse(livePool), READ_AT);
const current = (id: "codex" | "claude") =>
  pool.find((provider) => provider.id === id)!.accounts.find((account) => account.current)!;

function antigravityWindows(body: unknown): MenuWindow[] {
  const parsed = parseAntigravityUsage(body);
  if (parsed.kind !== "ok") throw new Error(`unexpected ${parsed.kind}`);
  return parsed.windows;
}

/** The recorded agy payload without the buckets `drop` names. */
function withoutBuckets(drop: (id: string) => boolean) {
  const body = structuredClone(liveAntigravity);
  for (const group of body.command.data.groups)
    group.buckets = group.buckets.filter((bucket) => !drop(bucket.id));
  return body;
}

const picked = (windows: MenuWindow[], pick: ReturnType<typeof menuBarPick>) =>
  pick.windows.map(({ index, label }) => [label, windows[index]?.windowMinutes]);

/** The recorded pool with codex-2 (session and weekly) in use and changed by `edit`. */
function codex2(edit: (account: (typeof livePool)[number]) => void, readAt = READ_AT) {
  const accounts = structuredClone(livePool);
  const account = accounts.find((account) => account.id === "codex-2")!;
  account.inFlight = 1;
  edit(account);
  return poolProviders(accountListSchema.parse(accounts), readAt)
    .flatMap((provider) => provider.accounts)
    .find((account) => account.id === "codex-2")!;
}

type Shown = Pick<MenuAccount, "status" | "windows" | "statusUntil" | "restriction">;

/** The full result: the window drawn, why the account stops, and when that resets. */
const shownAt = (provider: "codex" | "claude" | "antigravity", account: Shown, at: number) =>
  menuBarShown({ ...account, menuBar: menuBarPick(provider, account.windows) }, at);

/** What the item draws for an account at `at`: [window label, why it stops, exhausted]. */
function shown(provider: "codex" | "claude" | "antigravity", account: Shown, at: number) {
  const result = shownAt(provider, account, at);
  return result && [result.candidate?.label ?? null, result.reached, result.exhausted];
}

const agy = (body: unknown) => ({ status: "ready" as const, windows: antigravityWindows(body) });

/** agy recorded 2026-11-30 01:16Z: Gemini weekly 0% (resets 12-03 07:01Z), its session disabled at 24%. */
const EXHAUSTED_AT = Date.parse("2026-11-30T01:17:00Z");

test("Codex shows its session: the recorded account that reports both windows", () => {
  const account = pool
    .flatMap((provider) => provider.accounts)
    .find((account) => account.id === "codex-2")!;
  const pick = menuBarPick("codex", account.windows);
  expect(picked(account.windows, pick)).toEqual([["Session", 300]]);
  expect(pick.fallback).toBeNull();
});

test("Codex falls back to weekly when the recorded account reports no session", () => {
  // The live current Codex account reported only its weekly window.
  const account = current("codex");
  expect(account.id).toBe("codex-1");
  const pick = menuBarPick("codex", account.windows);
  expect(picked(account.windows, pick)).toEqual([["Weekly", 10080]]);
  expect(pick.fallback).toBe(FALLBACK_SESSION);
});

test("Claude shows its weekly limit, never the per-model weekly carve-out", () => {
  const account = current("claude");
  expect(account.windows.map((window) => window.label)).toEqual(["Weekly", "Fable weekly"]);
  const pick = menuBarPick("claude", account.windows);
  expect(picked(account.windows, pick)).toEqual([["Weekly", 10080]]);
  expect(pick.fallback).toBeNull();
});

test("Claude without a shared weekly reading falls back to its carve-out and says so", () => {
  const windows = current("claude").windows.filter((window) => window.model !== null);
  const pick = menuBarPick("claude", windows);
  expect(picked(windows, pick)).toEqual([["Fable weekly", 10080]]);
  expect(pick.fallback).toBe("No weekly reading, so this shows the next-shortest limit");
});

test("Antigravity shows both groups' sessions, not the lower weekly", () => {
  // Live: Gemini weekly 9% left, Gemini session 61%, Claude/GPT weekly 50%, session 100%.
  const windows = antigravityWindows(liveAntigravity);
  const pick = menuBarPick("antigravity", windows);
  expect(picked(windows, pick)).toEqual([
    ["Gemini session", 300],
    ["Claude/GPT session", 300],
  ]);
  expect(pick.fallback).toBeNull();
});

test("Antigravity with one group's session missing shows the other session", () => {
  const windows = antigravityWindows(withoutBuckets((id) => id === "gemini-5h"));
  const pick = menuBarPick("antigravity", windows);
  expect(picked(windows, pick)).toEqual([["Claude/GPT session", 300]]);
  expect(pick.fallback).toBeNull();
});

test("Antigravity with no session reading falls back to the weeklies and says so", () => {
  const windows = antigravityWindows(withoutBuckets((id) => id.endsWith("-5h")));
  const pick = menuBarPick("antigravity", windows);
  expect(picked(windows, pick)).toEqual([
    ["Gemini weekly", 10080],
    ["Claude/GPT weekly", 10080],
  ]);
  expect(pick.fallback).toBe(FALLBACK_SESSION);
});

test("a built-in Codex reading shows its session over weekly, model, and custom windows", () => {
  const account = builtinAccount(
    "provider-codex:local",
    { id: "local", providerId: "codex", label: "Codex", scope: { kind: "shared" } },
    measurementSchema.parse({
      observedAt: 0,
      usage: {
        status: "ok",
        windows: [
          { kind: "custom", label: "Monthly", usedPercent: 99, resetsAt: null, model: null },
          { kind: "weekly", label: "7d", usedPercent: 90, resetsAt: null, model: null },
          { kind: "weekly", label: "Fable", usedPercent: 95, resetsAt: null, model: "fable" },
          { kind: "five-hour", label: "5h", usedPercent: 10, resetsAt: null, model: null },
        ],
      },
    }),
    0,
  )!;
  const pick = menuBarPick("codex", account.windows);
  expect(picked(account.windows, pick)).toEqual([["Session", 300]]);
  expect(pick.fallback).toBeNull();
});

test("an unknown-length window stands in last, as a fallback", () => {
  const windows: MenuWindow[] = [
    { label: "Primary", usedPercent: 40, resetAt: null, windowMinutes: null, model: null },
  ];
  expect(menuBarPick("codex", windows)).toEqual({
    windows: [{ index: 0, label: "Primary", limitLabel: "Primary" }],
    limits: [],
    fallback: FALLBACK_SESSION,
  });
});

test("an account with no reading has nothing to show and no fallback line", () => {
  expect(menuBarPick("claude", [])).toEqual({ windows: [], limits: [], fallback: null });
});

test("the snapshot carries each account's pick and leaves its card windows unchanged", () => {
  const state = createMenuState(new AbortController().signal, () => {});
  state.setSource({ kind: "pool", providers: pool, extras: () => async () => NO_EXTRAS });
  const [codex, claude] = state.snapshot().providers;
  const account = codex!.accounts.find((account) => account.current)!;
  expect(account.windows).toEqual(current("codex").windows);
  expect(account.menuBar).toEqual({
    windows: [{ index: 0, label: "Weekly", limitLabel: "weekly" }],
    limits: [],
    fallback: FALLBACK_SESSION,
  });
  expect(claude!.accounts.find((account) => account.current)!.menuBar).toEqual({
    windows: [{ index: 0, label: "Weekly", limitLabel: "weekly" }],
    limits: [],
    fallback: null,
  });
});

test("a disabled agy session is no candidate; both groups' weeklies are limits", () => {
  // Gemini's session is disabled while its weekly is used up.
  const windows = antigravityWindows(exhaustedAntigravity);
  const pick = menuBarPick("antigravity", windows);
  expect(picked(windows, pick)).toEqual([["Claude/GPT session", 300]]);
  expect(pick.limits.map(({ label, limitLabel }) => [label, limitLabel])).toEqual([
    ["Gemini weekly", "Gemini weekly"],
    ["Claude/GPT weekly", "Claude/GPT weekly"],
  ]);
  expect(pick.fallback).toBeNull();
});

test("nothing used up: the item shows the lowest smallest-scope window, as before", () => {
  // Live 2026-11-29: Gemini weekly 9%, session 61%; Claude/GPT weekly 50%, session 100%.
  expect(shown("antigravity", agy(liveAntigravity), READ_AT)).toEqual([
    "Gemini session",
    null,
    false,
  ]);
  expect(
    shown(
      "codex",
      codex2(() => {}),
      READ_AT,
    ),
  ).toEqual(["Session", null, false]);
});

test("Antigravity: a used-up Gemini weekly wins over the 24% session and the other group", () => {
  expect(shownAt("antigravity", agy(exhaustedAntigravity), EXHAUSTED_AT)).toEqual({
    candidate: { index: 1, label: "Gemini weekly", limitLabel: "Gemini weekly" },
    exhausted: true,
    reached: "Gemini weekly limit reached",
    resetAt: Date.parse("2026-12-03T07:01:47Z"),
  });
});

test("once the used-up weekly resets, the item shows the smallest scope again", () => {
  // The Claude/GPT session reset (11-30 06:04Z) has passed too, so it reads 100%.
  expect(
    shown("antigravity", agy(exhaustedAntigravity), Date.parse("2026-12-03T08:00:00Z")),
  ).toEqual(["Claude/GPT session", null, false]);
});

test("a disabled agy session at 0% doesn't stay used up after its weekly resets", () => {
  // Review repro: the disabled bucket has no reset, so it never drops out on its own.
  const body = structuredClone(exhaustedAntigravity);
  body.command.data.groups[0]!.buckets[1]!.remaining_fraction = 0;
  expect(shown("antigravity", agy(body), EXHAUSTED_AT)).toEqual([
    "Gemini weekly",
    "Gemini weekly limit reached",
    true,
  ]);
  expect(shown("antigravity", agy(body), Date.parse("2026-12-03T08:00:00Z"))).toEqual([
    "Claude/GPT session",
    null,
    false,
  ]);
});

test("with both groups' weeklies used up, the one that resets last shows", () => {
  const body = structuredClone(exhaustedAntigravity);
  body.command.data.groups[1]!.buckets[0]!.remaining_fraction = 0;
  expect(shown("antigravity", agy(body), EXHAUSTED_AT)).toEqual([
    "Claude/GPT weekly",
    "Claude/GPT weekly limit reached",
    true,
  ]);
});

test("agy's disabled session blocks its group's weekly even above 0%", () => {
  const body = structuredClone(exhaustedAntigravity);
  body.command.data.groups[0]!.buckets[0]!.remaining_fraction = 0.3;
  const windows = antigravityWindows(body);
  expect(windows.filter((window) => window.blocked).map((window) => window.label)).toEqual([
    "Weekly",
  ]);
  expect(shown("antigravity", agy(body), EXHAUSTED_AT)).toEqual([
    "Gemini weekly",
    "Gemini weekly limit reached",
    true,
  ]);
  // Without the flag, the 30% weekly does not stop the account.
  delete (body.command.data.groups[0]!.buckets[1] as { disabled?: boolean }).disabled;
  expect(shown("antigravity", agy(body), EXHAUSTED_AT)).toEqual(["Gemini session", null, false]);
});

test("Codex: a used-up weekly wins over the session", () => {
  const account = codex2((account) => {
    account.limitWindows[0]!.utilization = 0.2;
    account.limitWindows[1]!.utilization = 1;
  });
  expect(shown("codex", account, EXHAUSTED_AT)).toEqual(["Weekly", "weekly limit reached", true]);
  // The same weekly at 50% leaves the session showing.
  account.windows[1]!.usedPercent = 50;
  expect(shown("codex", account, EXHAUSTED_AT)).toEqual(["Session", null, false]);
});

/** Review repro: session 40% used (resets T+3h), weekly 99.5% used (resets T), read at T-1m. */
const RESET_T = Date.parse("2026-11-30T02:00:00Z");
const exhaustedCodex = (weeklyStatus: string | null) =>
  codex2((account) => {
    account.status = "exhausted";
    account.limitWindows[0]!.utilization = 0.4;
    account.limitWindows[0]!.resetAt = RESET_T + 3 * 3_600_000;
    account.limitWindows[1]!.utilization = 0.995;
    account.limitWindows[1]!.resetAt = RESET_T;
    (account.limitWindows[1] as { status: string | null }).status = weeklyStatus;
  }, RESET_T - 60_000);

test("Codex: a window the pool refused names the limit an exhausted account hit", () => {
  const account = exhaustedCodex("rejected");
  expect(shownAt("codex", account, RESET_T - 1_000)).toEqual({
    candidate: { index: 1, label: "Weekly", limitLabel: "weekly" },
    exhausted: true,
    reached: "weekly limit reached",
    resetAt: RESET_T,
  });
  // A refused window with credits left keeps the account ready, so it stops nothing.
  expect(shown("codex", { ...account, status: "ready" }, RESET_T - 1_000)).toEqual([
    "Session",
    null,
    false,
  ]);
});

test("Codex: a stale exhausted status doesn't mark the session after the weekly resets", () => {
  for (const status of ["rejected", null]) {
    const account = exhaustedCodex(status);
    expect(account.statusUntil).toBe(RESET_T);
    expect(shownAt("codex", account, RESET_T + 1_000)).toEqual({
      candidate: { index: 0, label: "Session", limitLabel: "session" },
      exhausted: false,
      reached: null,
      resetAt: null,
    });
  }
});

test("an exhausted status that names no limit says the account is used up, and no reset", () => {
  // Review repro: session 90% left, weekly 80% left, the pool reports the account exhausted.
  const account = codex2((account) => {
    account.status = "exhausted";
    account.limitWindows[0]!.utilization = 0.1;
    account.limitWindows[1]!.utilization = 0.2;
    for (const window of account.limitWindows) (window as { status: string | null }).status = null;
  });
  expect(shownAt("codex", account, READ_AT)).toEqual({
    candidate: null,
    exhausted: true,
    reached: "account used up",
    resetAt: null,
  });
  // Before the weekly reads 0%: the review's round-1 repro, now without a guessed window.
  expect(shown("codex", exhaustedCodex(null), RESET_T - 1_000)).toEqual([
    null,
    "account used up",
    true,
  ]);
});

test("the pool's restriction names the account-wide limit and its reset", () => {
  const resetAt = Date.parse("2026-12-01T00:00:00Z");
  const account = codex2((account) => {
    account.status = "exhausted";
    account.limitWindows[0]!.utilization = 0.1;
    account.usageRestriction = { reason: "spend_control_reached", resetAt } as never;
  });
  expect(shownAt("codex", account, READ_AT)).toEqual({
    candidate: null,
    exhausted: true,
    reached: "spend limit reached",
    resetAt,
  });
  // A used-up window still wins, since it names a window.
  account.windows[1]!.usedPercent = 100;
  expect(shown("codex", account, READ_AT)).toEqual(["Weekly", "weekly limit reached", true]);
});

test("a used-up smallest scope is used up too: Claude's weekly, a weekly-only Codex", () => {
  const claude = current("claude");
  const windows = structuredClone(claude.windows);
  windows[0]!.usedPercent = 100;
  expect(shown("claude", { status: "ready", windows }, EXHAUSTED_AT)).toEqual([
    "Weekly",
    "weekly limit reached",
    true,
  ]);
  const codex = structuredClone(current("codex").windows);
  codex[0]!.usedPercent = 100;
  expect(shown("codex", { status: "ready", windows: codex }, EXHAUSTED_AT)).toEqual([
    "Weekly",
    "weekly limit reached",
    true,
  ]);
});

test("a per-model weekly at 0% never stops the item", () => {
  // claude-4 was recorded with Fable weekly used up; its shared weekly here has 60% left.
  const account = pool
    .flatMap((provider) => provider.accounts)
    .find((account) => account.id === "claude-4")!;
  const windows = structuredClone(account.windows);
  expect(windows.find((window) => window.model === "fable")!.usedPercent).toBe(100);
  windows.find((window) => window.model === null)!.usedPercent = 40;
  expect(shown("claude", { status: "ready", windows }, EXHAUSTED_AT)).toEqual([
    "Weekly",
    null,
    false,
  ]);
});

test("limit labels keep CLI names and drop agy's 'Limit Remaining'", () => {
  const unknown: MenuWindow = {
    label: "Primary",
    usedPercent: 100,
    resetAt: null,
    windowMinutes: null,
    model: null,
  };
  expect(shown("codex", { status: "ready", windows: [unknown] }, EXHAUSTED_AT)).toEqual([
    "Primary",
    "Primary limit reached",
    true,
  ]);
  const monthly = { ...unknown, label: "Monthly Limit Remaining", group: "Gemini" };
  expect(shown("antigravity", { status: "ready", windows: [monthly] }, EXHAUSTED_AT)).toEqual([
    "Gemini Monthly Limit Remaining",
    "Gemini Monthly limit reached",
    true,
  ]);
});
