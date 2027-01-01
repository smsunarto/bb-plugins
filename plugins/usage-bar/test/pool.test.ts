import { expect, test } from "vite-plus/test";
import { type AccountSummary, poolProviders } from "../src/server/lib/pool.ts";

const NO_FAMILIES = { fable: null, sonnet: null, opus: null, haiku: null, other: null };

function account(overrides: Partial<AccountSummary>): AccountSummary {
  return {
    id: "id",
    provider: "codex",
    label: "label",
    email: null,
    subscriptionType: null,
    rateLimitTier: null,
    enabled: true,
    priority: 1,
    lastUsedAt: null,
    familyWeekly: NO_FAMILIES,
    limitWindows: [],
    observedAt: null,
    heldUntil: null,
    error: null,
    inFlight: 0,
    status: "ready",
    ...overrides,
  };
}

test("Claude shows weekly and each model's weekly window with its Max tier, but no session", () => {
  const [claude] = poolProviders([
    account({
      provider: "claude",
      label: "Scott",
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
      limitWindows: [
        { slot: "primary", windowMinutes: 300, utilization: 0.9, resetAt: 100 },
        { slot: "secondary", windowMinutes: 10080, utilization: 0.52, resetAt: 200 },
      ],
      familyWeekly: { ...NO_FAMILIES, fable: { utilization: 0.58, resetAt: 300 } },
    }),
  ]);
  expect(claude?.accounts[0]?.identity).toBe("Scott");
  expect(claude?.accounts[0]?.plan).toBe("Max 20x");
  expect(claude?.accounts[0]?.windows).toEqual([
    { label: "Weekly", usedPercent: 52, resetAt: 200, windowMinutes: 10080, model: null },
    { label: "Fable weekly", usedPercent: 58, resetAt: 300, windowMinutes: 10080, model: "fable" },
  ]);
});
