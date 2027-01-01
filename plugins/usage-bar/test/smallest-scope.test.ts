import { expect, test } from "vite-plus/test";
import { parseAntigravityUsage } from "../src/server/lib/antigravity.ts";
import { builtinAccount, measurementSchema } from "../src/server/lib/builtin.ts";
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
import { codexAccount, codexPool, RESET_T } from "./fixtures/codex-pool.ts";

/** When the live pool below was read. */
const READ_AT = Date.parse("2026-11-29T23:33:00Z");

function antigravityWindows(body: unknown): MenuWindow[] {
  const parsed = parseAntigravityUsage(body);
  if (parsed.kind !== "ok") throw new Error(`unexpected ${parsed.kind}`);
  return parsed.windows;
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

test("with both groups' weeklies used up, the one that resets last shows", () => {
  const body = structuredClone(exhaustedAntigravity);
  body.command.data.groups[1]!.buckets[0]!.remaining_fraction = 0;
  expect(shown("antigravity", agy(body), EXHAUSTED_AT)).toEqual([
    "Claude/GPT weekly",
    "Claude/GPT weekly limit reached",
    true,
  ]);
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const READ = RESET_T - 60_000;
/** codex-2 read at `readAt`, as shownAt draws it at `at`. */
const codexAt = (options: Parameters<typeof codexPool>[0], at: number, readAt = READ) =>
  shownAt("codex", codexAccount(codexPool(options), readAt), at);
const left = (label: string, limitLabel: string) => ({
  candidate: { index: label === "Session" ? 0 : 1, label, limitLabel },
  exhausted: false,
  reached: null,
  resetAt: null,
});
const usedUp = (reached: string, resetAt: number | null = null) => ({
  candidate: null,
  exhausted: true,
  reached,
  resetAt,
});

test("an exhausted status that names no limit says the account is used up, and no reset", () => {
  // Review repro: session 90% left, weekly 80% left, the pool reports the account exhausted.
  const options = {
    session: { used: 0.1, resetAt: RESET_T + 3 * HOUR, status: null },
    weekly: { used: 0.2, resetAt: RESET_T + 6 * DAY, status: null },
  };
  expect(codexAt(options, RESET_T)).toEqual(usedUp("account used up"));
  // Without a reset ahead, the status holds until the next read.
  const account = codexAccount(codexPool(options), RESET_T + 7 * DAY);
  expect(account.statusUntil).toBeNull();
  expect(shownAt("codex", account, RESET_T + 8 * DAY)).toEqual(usedUp("account used up"));
});

test("the pool's restriction names the account-wide limit before any refused window", () => {
  const resetAt = RESET_T + DAY;
  const restriction = { reason: "spend_control_reached", resetAt };
  // bb 0.50.1 sends spend control with allowed windows; bb main refuses both windows too.
  for (const status of ["allowed", "rejected"] as const) {
    const options = {
      session: { used: 0.3, resetAt: RESET_T + HOUR, status },
      weekly: { used: 0.5, resetAt: RESET_T + 6 * DAY, status },
      restriction,
    };
    expect(codexAt(options, RESET_T)).toEqual(usedUp("spend limit reached", resetAt));
    // It holds until its own reset, past the session's.
    expect(codexAt(options, RESET_T + 2 * HOUR)).toEqual(usedUp("spend limit reached", resetAt));
    expect(codexAt(options, resetAt + 1_000)).toEqual(left("Session", "session"));
  }
  // A used-up window still wins, since it names a window.
  expect(
    codexAt(
      {
        session: { used: 0.3, resetAt: RESET_T + HOUR, status: "allowed" },
        weekly: { used: 1, resetAt: RESET_T + 6 * DAY, status: "rejected" },
        restriction,
      },
      RESET_T,
    ),
  ).toMatchObject({ reached: "weekly limit reached", exhausted: true });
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
