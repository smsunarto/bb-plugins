import { expect, test } from "vite-plus/test";
import { type AccountSummary, accountListSchema, poolProviders } from "../src/server/lib/pool.ts";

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

test("parses the pool's account list and ignores fields it does not read", () => {
  const raw = {
    ...account({ id: "a" }),
    kind: "oauth",
    codexAccountId: "x",
    usageRestriction: null,
    limitWindows: [
      {
        slot: "primary",
        windowMinutes: 300,
        utilization: 0.25,
        resetAt: 1,
        status: "allowed",
        observedAt: 1,
        source: "usage",
      },
    ],
  };
  const [parsed] = accountListSchema.parse([raw]);
  expect(parsed?.limitWindows).toEqual([
    { slot: "primary", windowMinutes: 300, utilization: 0.25, resetAt: 1, status: "allowed" },
  ]);
  expect(parsed?.usageRestriction).toBeNull();
  // An older pool without the fields, or an odd value, still parses.
  const odd = {
    ...raw,
    usageRestriction: "blocked",
    limitWindows: [{ ...raw.limitWindows[0], status: 1 }],
  };
  expect(accountListSchema.parse([odd])[0]).toMatchObject({
    usageRestriction: null,
    limitWindows: [{ status: null }],
  });
  expect(accountListSchema.parse([account({})])[0]?.usageRestriction).toBeUndefined();
});

test("Codex windows read as Session then Weekly, skipping the empty header placeholder", () => {
  const providers = poolProviders(
    [
      account({
        email: "me@example.com",
        subscriptionType: "team",
        limitWindows: [
          { slot: "secondary", windowMinutes: 10080, utilization: 0.87, resetAt: 2000 },
          { slot: "primary", windowMinutes: 300, utilization: 0, resetAt: 1000 },
          { slot: "secondary", windowMinutes: null, utilization: 0, resetAt: 5 },
        ],
      }),
    ],
    500,
  );
  expect(providers).toEqual([
    {
      id: "codex",
      name: "Codex",
      accounts: [
        {
          id: "id",
          identity: "me@example.com",
          plan: "Team",
          status: "ready",
          statusUntil: null,
          restriction: null,
          current: true,
          lastUsed: false,
          lastUsedAt: null,
          observedAt: null,
          heldUntil: null,
          error: null,
          inFlight: 0,
          windows: [
            { label: "Session", usedPercent: 0, resetAt: 1000, windowMinutes: 300, model: null },
            { label: "Weekly", usedPercent: 87, resetAt: 2000, windowMinutes: 10080, model: null },
          ],
        },
      ],
    },
  ]);
});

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

test("a Codex window of unknown length keeps its usage under its slot name", () => {
  const [codex] = poolProviders([
    account({
      limitWindows: [
        { slot: "secondary", windowMinutes: null, utilization: 0.85, resetAt: 9 },
        { slot: "primary", windowMinutes: 300, utilization: 0.1, resetAt: 1 },
      ],
    }),
  ]);
  expect(codex?.accounts[0]?.windows).toEqual([
    { label: "Session", usedPercent: 10, resetAt: 1, windowMinutes: 300, model: null },
    { label: "Secondary", usedPercent: 85, resetAt: 9, windowMinutes: null, model: null },
  ]);
});

test.each([
  [300, "Session"],
  [1440, "Daily"],
  [10080, "Weekly"],
  [2880, "2d"],
  [43200, "30d"],
  [60, "1h"],
  [90, "90m"],
])("a %i-minute Codex window reads %s", (windowMinutes, label) => {
  const [codex] = poolProviders([
    account({ limitWindows: [{ slot: "primary", windowMinutes, utilization: 0.5, resetAt: 1 }] }),
  ]);
  expect(codex?.accounts[0]?.windows).toEqual([
    { label, usedPercent: 50, resetAt: 1, windowMinutes, model: null },
  ]);
});

test("negative pool priorities sort ahead of the default", () => {
  const parsed = accountListSchema.parse([
    account({ id: "B", priority: -5 }),
    account({ id: "A", priority: -10 }),
    account({ id: "C", priority: 1 }),
  ]);
  expect(poolProviders(parsed)[0]?.accounts.map((entry) => entry.id)).toEqual(["A", "B", "C"]);
});

test("each account reports the pool's last recorded use", () => {
  const providers = poolProviders([
    account({ id: "used", lastUsedAt: 1234 }),
    account({ id: "fresh", priority: 2 }),
  ]);
  expect(providers[0]?.accounts.map(({ id, lastUsedAt }) => [id, lastUsedAt])).toEqual([
    ["used", 1234],
    ["fresh", null],
  ]);
});

test("an account with requests in flight is current over a later recorded use", () => {
  const providers = poolProviders([
    account({ id: "a", priority: 1, lastUsedAt: 10, inFlight: 1 }),
    account({ id: "b", priority: 2, lastUsedAt: 90 }),
  ]);
  expect(providers[0]?.accounts.find((entry) => entry.current)?.id).toBe("a");
});

test("with nothing in flight, the most recently used enabled account is current", () => {
  const providers = poolProviders([
    account({ id: "third", priority: 3, lastUsedAt: 50 }),
    account({ id: "first", priority: 1, lastUsedAt: 10 }),
    account({ id: "second", priority: 2, lastUsedAt: 90 }),
    account({ id: "off", priority: 0, lastUsedAt: 999, enabled: false, status: "disabled" }),
  ]);
  expect(providers[0]?.accounts.map(({ id, current }) => [id, current])).toEqual([
    ["off", false],
    ["first", false],
    ["second", true],
    ["third", false],
  ]);
});

test("an unused pool marks its first enabled account current, and empty providers vanish", () => {
  const providers = poolProviders([
    account({ id: "b", priority: 2 }),
    account({ id: "a", priority: 1 }),
  ]);
  expect(providers.map((provider) => provider.id)).toEqual(["codex"]);
  expect(providers[0]?.accounts.find((entry) => entry.current)?.id).toBe("a");
});

test("the pool's active flag names the current account over the guess", () => {
  const providers = poolProviders([
    account({ id: "busy", priority: 1, lastUsedAt: 90, inFlight: 2, active: false }),
    account({ id: "next", priority: 2, active: true }),
  ]);
  expect(providers[0]?.accounts.find((entry) => entry.current)?.id).toBe("next");
});

test("when spread marks several accounts active, the first by priority is current", () => {
  const providers = poolProviders([
    account({ id: "c", priority: 3, active: true, lastUsedAt: 90 }),
    account({ id: "a", priority: 1, active: false }),
    account({ id: "b", priority: 2, active: true }),
  ]);
  expect(providers[0]?.accounts.filter((entry) => entry.current).map(({ id }) => id)).toEqual([
    "b",
  ]);
});

test("with no account marked active, or no flag at all, the guess stands in", () => {
  const none = poolProviders([
    account({ id: "a", priority: 1, lastUsedAt: 10, active: false }),
    account({ id: "b", priority: 2, lastUsedAt: 90, active: false }),
  ]);
  expect(none[0]?.accounts.find((entry) => entry.current)?.id).toBe("b");
  // bb 0.51's pool sends no `active` field; the list still parses.
  const { active: _active, ...legacy } = account({ id: "old", lastUsedAt: 5 });
  const parsed = accountListSchema.parse([legacy]);
  expect(parsed[0]?.active).toBeUndefined();
  expect(poolProviders(parsed)[0]?.accounts[0]?.current).toBe(true);
  // A malformed flag reads as absent instead of failing the whole list.
  expect(accountListSchema.parse([{ ...legacy, active: "yes" }])[0]?.active).toBeUndefined();
});

test("a disabled account the pool still marks active is never current", () => {
  // Under `stay`, disabling the account in use keeps its `active` mark (bb 0.52 hub.ts:564-567).
  const parsed = accountListSchema.parse([
    {
      ...account({ id: "off", priority: 1, lastUsedAt: 90, active: true }),
      enabled: false,
      status: "disabled",
    },
    { ...account({ id: "ready", priority: 2, lastUsedAt: 10 }), active: false },
  ]);
  const accounts = poolProviders(parsed)[0]?.accounts ?? [];
  expect(accounts.map(({ id, current }) => [id, current])).toEqual([
    ["off", false],
    ["ready", true],
  ]);
});

test("Last used follows the latest use, apart from where the next conversation goes", () => {
  const accounts =
    poolProviders([
      account({ id: "first", priority: 1, lastUsedAt: 10, active: true }),
      account({ id: "recent", priority: 2, lastUsedAt: 90, active: true }),
      account({ id: "never", priority: 3, lastUsedAt: null, active: true }),
      account({ id: "off", priority: 4, lastUsedAt: 999, enabled: false, status: "disabled" }),
    ])[0]?.accounts ?? [];
  expect(accounts.map(({ id, current, lastUsed }) => [id, current, lastUsed])).toEqual([
    ["first", true, false],
    ["recent", false, true],
    ["never", false, false],
    ["off", false, false],
  ]);
});

test("invalid timestamps and fractional native integers preserve valid quota without crashing", () => {
  const parsed = accountListSchema.parse([
    account({
      provider: "claude",
      limitWindows: [
        { slot: "secondary", windowMinutes: 10080, utilization: 0.25, resetAt: 1e308 },
      ],
      observedAt: 1e308,
      heldUntil: 1e308,
      inFlight: 1.5,
      priority: 1.5,
    }),
  ]);
  expect(poolProviders(parsed)[0]?.accounts[0]).toMatchObject({
    observedAt: null,
    heldUntil: null,
    inFlight: 0,
    windows: [
      { label: "Weekly", usedPercent: 25, resetAt: null, windowMinutes: 10080, model: null },
    ],
  });
  expect(
    accountListSchema.safeParse([account({ id: "same" }), account({ id: "same" })]).success,
  ).toBe(false);
});

test("the pool's refused windows and restriction reach the menu", () => {
  const read = (overrides: Partial<AccountSummary>) =>
    poolProviders([account({ status: "exhausted", ...overrides })], 100)[0]!.accounts[0]!;
  const refused = read({
    limitWindows: [
      { slot: "primary", windowMinutes: 300, utilization: 0.4, resetAt: 400, status: "allowed" },
      {
        slot: "secondary",
        windowMinutes: 10080,
        utilization: 0.9,
        resetAt: 900,
        status: "Rejected",
      },
    ],
  });
  expect(refused.windows.map((window) => [window.label, window.rejected])).toEqual([
    ["Session", undefined],
    ["Weekly", true],
  ]);
  // The status holds until the first reset after the read.
  expect(refused.statusUntil).toBe(400);
  const restrictions = [
    ["spend_control_reached", "spend limit reached"],
    ["workspace_member_credits_depleted", "workspace credits used up"],
    ["workspace_owner_usage_limit_reached", "workspace usage limit reached"],
    ["something_new", null],
  ] as const;
  for (const [reason, reached] of restrictions)
    expect(read({ usageRestriction: { reason, resetAt: 300 } }).restriction).toEqual({
      reached,
      resetAt: 300,
    });
  expect(read({}).restriction).toBeNull();
  // Only an exhausted account reads them, so a ready one sends constants.
  expect(
    read({
      status: "ready",
      usageRestriction: { reason: "spend_control_reached", resetAt: 300 },
      limitWindows: [{ slot: "primary", windowMinutes: 300, utilization: 0.4, resetAt: 400 }],
    }),
  ).toMatchObject({ statusUntil: null, restriction: null });
  // A restriction whose reset passed before the read names nothing.
  expect(
    read({ usageRestriction: { reason: "spend_control_reached", resetAt: 100 } }).restriction,
  ).toBeNull();
});

test("Claude's hidden session reset still bounds the pool's status", () => {
  const [claude] = poolProviders(
    [
      account({
        provider: "claude",
        status: "exhausted",
        limitWindows: [
          { slot: "primary", windowMinutes: 300, utilization: 1, resetAt: 150, status: "rejected" },
          { slot: "secondary", windowMinutes: 10080, utilization: 0.5, resetAt: 900 },
        ],
      }),
    ],
    100,
  );
  expect(claude?.accounts[0]?.windows.map((window) => window.label)).toEqual(["Weekly"]);
  expect(claude?.accounts[0]?.statusUntil).toBe(150);
});
