import { expect, test } from "bun:test";
import { parseAntigravityUsage } from "../src/server/lib/antigravity.ts";
import { builtinAccount, measurementSchema } from "../src/server/lib/builtin.ts";
import { createMenuState } from "../src/server/lib/menu-state.ts";
import { NO_EXTRAS } from "../src/server/lib/extras.ts";
import { accountListSchema, type MenuWindow, poolProviders } from "../src/server/lib/pool.ts";
import { menuBarPick } from "../src/server/lib/smallest-scope.ts";
import liveAntigravity from "./fixtures/antigravity-usage-live.json";
import livePool from "./fixtures/pool-accounts.json";

const FALLBACK_SESSION = "No session reading, so this shows the next-shortest limit";

/** The live pool, recorded 2026-11-29 with identities redacted. */
const pool = poolProviders(accountListSchema.parse(livePool));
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
    windows: [{ index: 0, label: "Primary" }],
    fallback: FALLBACK_SESSION,
  });
});

test("an account with no reading has nothing to show and no fallback line", () => {
  expect(menuBarPick("claude", [])).toEqual({ windows: [], fallback: null });
});

test("the snapshot carries each account's pick and leaves its card windows unchanged", () => {
  const state = createMenuState(new AbortController().signal, () => {});
  state.setSource({ kind: "pool", providers: pool, extras: () => async () => NO_EXTRAS });
  const [codex, claude] = state.snapshot().providers;
  const account = codex!.accounts.find((account) => account.current)!;
  expect(account.windows).toEqual(current("codex").windows);
  expect(account.menuBar).toEqual({
    windows: [{ index: 0, label: "Weekly" }],
    fallback: FALLBACK_SESSION,
  });
  expect(claude!.accounts.find((account) => account.current)!.menuBar).toEqual({
    windows: [{ index: 0, label: "Weekly" }],
    fallback: null,
  });
});
