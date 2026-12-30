import { expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import { builtinAccount, measurementSchema } from "../src/server/lib/builtin.ts";
import { type ExtrasUpdate, NO_EXTRAS } from "../src/server/lib/extras.ts";
import { buildHelper } from "../src/host/helper.ts";
import { createMenuState } from "../src/server/lib/menu-state.ts";
import { accountListSchema, type MenuSnapshot, poolProviders } from "../src/server/lib/pool.ts";
import type { Source } from "../src/server/lib/sources.ts";
import { createAntigravityReader } from "../src/server/lib/antigravity.ts";
import antigravityUsage from "./fixtures/antigravity-usage.json";
import liveAntigravity from "./fixtures/antigravity-usage-live.json";
import exhaustedAntigravity from "./fixtures/antigravity-usage-weekly-exhausted.json";
import livePool from "./fixtures/pool-accounts.json";
import { codexPool, RESET_T } from "./fixtures/codex-pool.ts";

const NOW = Date.parse("2026-10-01T05:00:00Z");
const NO_FAMILIES = { fable: null, sonnet: null, opus: null, haiku: null, other: null };

function summary(overrides: Record<string, unknown>) {
  return {
    id: "id",
    provider: "codex",
    label: "label",
    email: null,
    subscriptionType: null,
    rateLimitTier: null,
    enabled: true,
    priority: 0,
    lastUsedAt: null,
    familyWeekly: NO_FAMILIES,
    limitWindows: [],
    observedAt: NOW,
    heldUntil: null,
    error: null,
    inFlight: 0,
    status: "ready",
    ...overrides,
  };
}

/** Send one snapshot exactly as the host entry does and let the helper decode it. */
async function decode(snapshot: MenuSnapshot) {
  const { binary } = await buildHelper(AbortSignal.timeout(110_000));
  const { status, stderr } = spawnSync(binary, ["--check-snapshot"], {
    input: `${JSON.stringify({ type: "snapshot", ...snapshot })}\n`,
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status, stderr };
}

/** Each provider's menu bar title and tooltip as the helper draws them at `at`. */
async function menuBar(snapshot: MenuSnapshot, at: number) {
  const { binary } = await buildHelper(AbortSignal.timeout(110_000));
  const { status, stdout, stderr } = spawnSync(binary, ["--menu-bar", String(at)], {
    input: `${JSON.stringify({ type: "snapshot", ...snapshot })}\n`,
    encoding: "utf8",
    timeout: 10_000,
  });
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  return JSON.parse(stdout) as { id: string; title: string; tooltip: string; exhausted: boolean }[];
}

/** The live pool and agy readings recorded 2026-11-29, identities redacted. */
async function liveSnapshot(
  agy: unknown = liveAntigravity,
  pool: unknown = livePool,
  readAt = Date.parse("2026-11-29T23:33:00Z"),
) {
  const state = createMenuState(new AbortController().signal, () => {});
  state.setSource({
    kind: "pool",
    providers: poolProviders(accountListSchema.parse(pool), readAt),
    extras: () => async () => NO_EXTRAS,
  });
  state.setAntigravity(
    await createAntigravityReader(
      async () => ({ status: "ok", body: agy }),
      undefined,
      undefined,
      async () => null,
    )(new AbortController().signal, true),
  );
  return state.snapshot();
}
const LIVE_AT = Date.parse("2026-11-29T23:33:00Z");

test.skipIf(process.platform !== "darwin")(
  "each menu bar item shows its provider's smallest-scope limit and names it",
  async () => {
    expect(await menuBar(await liveSnapshot(), LIVE_AT)).toEqual([
      {
        id: "codex",
        title: "43%",
        tooltip:
          "Codex · codex1@example.com\nWeekly 43% left\nNo session reading, so this shows the next-shortest limit",
        exhausted: false,
      },
      {
        id: "claude",
        title: "91%",
        tooltip: "Claude · claude3@example.com\nWeekly 91% left",
        exhausted: false,
      },
      // Gemini weekly has 9% left, but the session is the smallest scope.
      {
        id: "antigravity",
        title: "61%",
        tooltip: "Antigravity · Antigravity CLI\nGemini session 61% left",
        exhausted: false,
      },
    ]);
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "a passed session reset reads full, so the lower of the two sessions changes",
  async () => {
    const texts = await menuBar(await liveSnapshot(), Date.parse("2026-11-30T04:00:00Z"));
    expect(texts.find((text) => text.id === "antigravity")).toEqual({
      id: "antigravity",
      title: "100%",
      tooltip: expect.stringMatching(/session 100% left$/),
      exhausted: false,
    });
  },
  120_000,
);

/** agy recorded 2026-11-30 01:16Z: Gemini weekly used up and its session disabled at 24%. */
const EXHAUSTED_AT = Date.parse("2026-11-30T01:17:00Z");

test.skipIf(process.platform !== "darwin")(
  "a used-up Antigravity weekly shows 0% over the 24% session and says why",
  async () => {
    const texts = await menuBar(await liveSnapshot(exhaustedAntigravity), EXHAUSTED_AT);
    expect(texts.find((text) => text.id === "antigravity")).toEqual({
      id: "antigravity",
      title: "0%",
      tooltip:
        "Antigravity · Antigravity CLI\nAntigravity Gemini weekly limit reached, resets in 3d 5h",
      exhausted: true,
    });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "once the used-up weekly resets, the item shows the smallest scope again",
  async () => {
    // Gemini weekly resets 2026-12-03T07:01:47Z; the Claude/GPT session reset has passed too.
    // Gemini's session is disabled, so it is no candidate until agy reports it again.
    const texts = await menuBar(
      await liveSnapshot(exhaustedAntigravity),
      Date.parse("2026-12-03T08:00:00Z"),
    );
    expect(texts.find((text) => text.id === "antigravity")).toEqual({
      id: "antigravity",
      title: "100%",
      tooltip: "Antigravity · Antigravity CLI\nClaude/GPT session 100% left",
      exhausted: false,
    });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "with both weeklies used up, the one that resets last shows",
  async () => {
    const agy = structuredClone(exhaustedAntigravity);
    for (const group of agy.command.data.groups)
      for (const bucket of group.buckets)
        if (bucket.id === "3p-weekly") bucket.remaining_fraction = 0;
    const texts = await menuBar(await liveSnapshot(agy), EXHAUSTED_AT);
    expect(texts.find((text) => text.id === "antigravity")).toMatchObject({
      title: "0%",
      tooltip: expect.stringMatching(
        /\nAntigravity Claude\/GPT weekly limit reached, resets in 3d 9h$/,
      ),
      exhausted: true,
    });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "a used-up Codex weekly shows 0% over the session and says why",
  async () => {
    // Make the recorded Codex account with both windows the one in use, its weekly used up.
    const pool = structuredClone(livePool);
    const account = pool.find((account) => account.id === "codex-2")!;
    account.inFlight = 1;
    account.limitWindows[0]!.utilization = 0.2;
    account.limitWindows[1]!.utilization = 1;
    const texts = await menuBar(await liveSnapshot(liveAntigravity, pool), LIVE_AT);
    expect(texts.find((text) => text.id === "codex")).toEqual({
      id: "codex",
      title: "0%",
      tooltip: "Codex · codex2@example.com\nCodex weekly limit reached, resets in 7d",
      exhausted: true,
    });
  },
  120_000,
);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The Codex item as the helper draws it at `at`, for codex-2 read at `readAt`. */
async function codexItem(options: Parameters<typeof codexPool>[0], at: number, readAt: number) {
  const texts = await menuBar(await liveSnapshot(liveAntigravity, codexPool(options), readAt), at);
  return texts.find((text) => text.id === "codex");
}
const codexText = (title: string, line: string, exhausted: boolean) => ({
  id: "codex",
  title,
  tooltip: `Codex · codex2@example.com\n${line}`,
  exhausted,
});

test.skipIf(process.platform !== "darwin")(
  "the pool's exhausted status names its one refused window, or none, and lapses at the next reset",
  async () => {
    // Review repro: session 40% used (resets T+3h), weekly 99.5% used (resets T), read at T-1m.
    const repro = (sessionStatus: "allowed" | "rejected", weeklyStatus: "rejected" | null) => ({
      session: { used: 0.4, resetAt: RESET_T + 3 * HOUR, status: sessionStatus },
      weekly: { used: 0.995, resetAt: RESET_T, status: weeklyStatus },
    });
    const read = RESET_T - 60_000;
    expect(await codexItem(repro("allowed", "rejected"), RESET_T - 1_000, read)).toEqual(
      codexText("0%", "Codex weekly limit reached, resets in 1m", true),
    );
    // bb main refuses both windows at once, and a status with no refused window names none.
    for (const [session, weekly] of [
      ["rejected", "rejected"],
      ["allowed", null],
    ] as const) {
      expect(await codexItem(repro(session, weekly), RESET_T - 1_000, read)).toEqual(
        codexText("0%", "Codex account used up", true),
      );
      // After the weekly resets, the status from before it no longer marks the session.
      expect(await codexItem(repro(session, weekly), RESET_T + 1_000, read)).toEqual(
        codexText("60%", "Session 60% left", false),
      );
    }
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "the pool's restriction names the account-wide limit before refused windows, until its reset",
  async () => {
    // bb 0.50.1 sends spend control with allowed windows; bb main refuses both windows too.
    for (const status of ["allowed", "rejected"] as const) {
      const options = {
        session: { used: 0.3, resetAt: RESET_T + HOUR, status },
        weekly: { used: 0.5, resetAt: RESET_T + 6 * DAY, status },
        restriction: { reason: "spend_control_reached", resetAt: RESET_T + DAY },
      };
      expect(await codexItem(options, RESET_T + 2 * HOUR, RESET_T)).toEqual(
        codexText("0%", "Codex spend limit reached, resets in 22h", true),
      );
    }
    // A workspace hard stop has no reset, so it holds through window resets until the next read.
    const hardStop = {
      session: { used: 0.1, resetAt: RESET_T + HOUR, status: "allowed" as const },
      weekly: { used: 0.2, resetAt: RESET_T + 6 * DAY, status: "allowed" as const },
      restriction: { reason: "workspace_member_credits_depleted", resetAt: null },
    };
    expect(await codexItem(hardStop, RESET_T + HOUR + 1_000, RESET_T)).toEqual(
      codexText("0%", "Codex workspace credits used up", true),
    );
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "a disabled agy session at 0% doesn't stay used up after its weekly resets",
  async () => {
    const agy = structuredClone(exhaustedAntigravity);
    agy.command.data.groups[0]!.buckets[1]!.remaining_fraction = 0;
    const antigravity = async (at: number) =>
      (await menuBar(await liveSnapshot(agy), at)).find((text) => text.id === "antigravity");
    expect(await antigravity(EXHAUSTED_AT)).toMatchObject({
      title: "0%",
      tooltip: expect.stringMatching(/\nAntigravity Gemini weekly limit reached, resets in /),
      exhausted: true,
    });
    expect(await antigravity(Date.parse("2026-12-03T08:00:00Z"))).toEqual({
      id: "antigravity",
      title: "100%",
      tooltip: "Antigravity · Antigravity CLI\nClaude/GPT session 100% left",
      exhausted: false,
    });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "agy's disabled session blocks its weekly above 0%, and a used-up smallest scope is used up",
  async () => {
    const agy = structuredClone(exhaustedAntigravity);
    agy.command.data.groups[0]!.buckets[0]!.remaining_fraction = 0.3;
    const pool = structuredClone(livePool);
    // codex-1, in use, reports only its weekly: the smallest scope, here used up.
    pool.find((account) => account.id === "codex-1")!.limitWindows[0]!.utilization = 1;
    const texts = await menuBar(await liveSnapshot(agy, pool), EXHAUSTED_AT);
    expect(texts.find((text) => text.id === "antigravity")).toEqual({
      id: "antigravity",
      title: "0%",
      tooltip:
        "Antigravity · Antigravity CLI\nAntigravity Gemini weekly limit reached, resets in 3d 5h",
      exhausted: true,
    });
    expect(texts.find((text) => text.id === "codex")).toMatchObject({
      title: "0%",
      tooltip: expect.stringMatching(
        /^Codex · codex1@example.com\nCodex weekly limit reached, resets in /,
      ),
      exhausted: true,
    });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "the helper decodes a pool snapshot with every extra",
  async () => {
    const accounts = accountListSchema.parse([
      summary({
        id: "codex-held",
        email: "held@example.com",
        subscriptionType: "plus",
        priority: -5,
        lastUsedAt: NOW - 60_000,
        status: "held",
        heldUntil: NOW + 3_600_000,
        limitWindows: [
          { slot: "primary", windowMinutes: 300, utilization: 0.25, resetAt: NOW + 1_000 },
          { slot: "secondary", windowMinutes: 10080, utilization: 0.5, resetAt: NOW + 2_000 },
        ],
      }),
      summary({
        id: "codex-unknown",
        label: "Workspace",
        codexAccountId: "workspace",
        priority: 1,
        limitWindows: [{ slot: "secondary", windowMinutes: null, utilization: 0.4, resetAt: null }],
      }),
      summary({
        id: "claude-max",
        provider: "claude",
        email: "max@example.com",
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
        inFlight: 1,
        limitWindows: [
          { slot: "secondary", windowMinutes: 10080, utilization: 0.52, resetAt: NOW + 4_000 },
        ],
        familyWeekly: { ...NO_FAMILIES, fable: { utilization: 0.58, resetAt: NOW + 5_000 } },
      }),
      summary({
        id: "claude-off",
        provider: "claude",
        label: "Off",
        enabled: false,
        status: "disabled",
        priority: 2,
      }),
    ]);
    const extras: Record<string, ExtrasUpdate> = {
      "codex-held": {
        resetCredits: { expiries: [NOW + 86_400_000, null] },
        extraUsage: { kind: "balance", balance: 62.5 },
      },
      "claude-max": {
        resetCredits: null,
        extraUsage: { kind: "spend", used: 12.34, limit: 50, currency: "USD" },
        resetNotice: "Check Claude for full resets",
        webResetCredits: {
          count: 2,
          expiry: "Expires Oct 22 at 9:00 AM",
          freshUntil: NOW + 600_000,
        },
      },
    };
    const source: Source = {
      kind: "pool",
      providers: poolProviders(accounts),
      extras: () => async (_provider, accountId) => extras[accountId] ?? NO_EXTRAS,
    };
    const state = createMenuState(new AbortController().signal, () => {});
    state.setSource(source);
    state.setAntigravity(
      await createAntigravityReader(
        async () => ({ status: "ok", body: antigravityUsage }),
        undefined,
        undefined,
        async () => "scott@example.com",
      )(new AbortController().signal, true),
    );
    await state.refresh(true);
    const antigravity = state.snapshot().providers.at(-1);
    expect(antigravity?.id).toBe("antigravity");
    expect(antigravity?.accounts[0]?.identity).toBe("scott@example.com");
    expect(antigravity?.accounts[0]?.windows.map((w) => [w.group, w.label])).toEqual([
      ["Gemini", "Session"],
      ["Gemini", "Weekly"],
      ["Claude/GPT", "Session"],
      ["Claude/GPT", "Weekly"],
    ]);
    expect(await decode(state.snapshot())).toEqual({ status: 0, stderr: "" });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "the helper decodes a built-in snapshot with an error account after a failed read",
  async () => {
    const resource = (providerId: string) => ({
      id: "local",
      providerId,
      label: providerId === "codex" ? "Codex" : "Claude Code",
      scope: { kind: "host" as const, hostId: "mac" },
    });
    const codex = builtinAccount(
      "provider-codex:local",
      resource("codex"),
      measurementSchema.parse({
        accountKey: "openai:chatgpt:workspace",
        observedAt: NOW,
        usage: {
          status: "ok",
          accountEmail: "me@example.com",
          planLabel: "Pro",
          windows: [
            {
              kind: "five-hour",
              label: "5h",
              usedPercent: 40,
              resetsAt: "2026-10-01T08:00:00Z",
              model: null,
            },
            { kind: "weekly", label: "7d", usedPercent: 52.5, resetsAt: null, model: null },
            { kind: "weekly", label: "Fable", usedPercent: 58, resetsAt: null, model: "fable" },
            { kind: "custom", label: "Monthly", usedPercent: 10, resetsAt: null, model: null },
          ],
        },
      }),
      1,
    );
    const claude = builtinAccount(
      "provider-claude:local",
      resource("claude-code"),
      measurementSchema.parse({
        observedAt: null,
        usage: { status: "error", message: "private parser output" },
      }),
      1,
    );
    const source: Source = {
      kind: "builtin",
      providers: [
        { id: "codex", name: "Codex", accounts: [codex!] },
        { id: "claude", name: "Claude", accounts: [claude!] },
      ],
      extras: () => async () => NO_EXTRAS,
    };
    const state = createMenuState(new AbortController().signal, () => {});
    state.setSource(source);
    state.failed();
    expect(await decode(state.snapshot())).toEqual({ status: 0, stderr: "" });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "the helper decodes an account whose only exhausted window is a model carve-out",
  async () => {
    const accounts = accountListSchema.parse([
      summary({
        id: "claude-carve-out",
        provider: "claude",
        email: "carve@example.com",
        subscriptionType: "max",
        limitWindows: [
          { slot: "secondary", windowMinutes: 10080, utilization: 0.3, resetAt: NOW + 2_000 },
        ],
        familyWeekly: { ...NO_FAMILIES, opus: { utilization: 1, resetAt: NOW + 3_000 } },
      }),
    ]);
    const state = createMenuState(new AbortController().signal, () => {});
    state.setSource({
      kind: "pool",
      providers: poolProviders(accounts),
      extras: () => async () => NO_EXTRAS,
    });
    await state.refresh(true);
    const snapshot = state.snapshot();
    expect(snapshot.providers[0]?.accounts[0]?.windows).toEqual([
      { label: "Weekly", usedPercent: 30, resetAt: NOW + 2_000, windowMinutes: 10080, model: null },
      {
        label: "Opus weekly",
        usedPercent: 100,
        resetAt: NOW + 3_000,
        windowMinutes: 10080,
        model: "opus",
      },
    ]);
    expect(await decode(snapshot)).toEqual({ status: 0, stderr: "" });
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "an unread provider's item shows a dash, says it is being read, then that it could not be",
  async () => {
    const state = createMenuState(new AbortController().signal, () => {});
    const items = async () =>
      (await menuBar(state.snapshot(), NOW)).map(({ title, tooltip }) => [title, tooltip]);
    expect(await items()).toEqual([
      ["–", "Codex\nReading usage…"],
      ["–", "Claude\nReading usage…"],
      ["–", "Antigravity\nReading usage…"],
    ]);
    state.failed();
    expect(await items()).toEqual([
      ["–", "Codex\nNo usage reading\nThe last read failed."],
      ["–", "Claude\nNo usage reading\nThe last read failed."],
      ["–", "Antigravity\nReading usage…"],
    ]);
  },
  120_000,
);

test.skipIf(process.platform !== "darwin")(
  "the helper reads each optional loading field, and works without them",
  async () => {
    const state = createMenuState(new AbortController().signal, () => {});
    const codex = { id: "codex" as const, name: "Codex" };
    const providers = poolProviders(accountListSchema.parse(livePool), LIVE_AT).map((provider) =>
      Object.assign({}, codex, { accounts: provider.accounts.slice(0, 2) }),
    );
    providers.splice(1);
    const [failed] = providers[0]!.accounts;
    state.setSource({
      kind: "pool",
      providers,
      extras: () => async (_provider, id) =>
        id === failed!.id ? {} : new Promise<ExtrasUpdate>(() => {}),
    });
    void state.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    const snapshot = state.snapshot();
    // One of each: failed extras, unread extras, and the unread Antigravity.
    expect(snapshot).toMatchObject({
      providers: [
        {
          accounts: [
            { extrasError: "Couldn't read limit resets or extra usage" },
            { extrasReading: true },
          ],
        },
        { reading: true },
      ],
    });
    expect(await decode(snapshot)).toEqual({ status: 0, stderr: "" });

    // The helper ignores keys it does not know, so a wrong type must fail to prove it reads these.
    const wire = JSON.stringify(snapshot);
    for (const [field, wrong] of [
      [/"extrasError":"[^"]*"/, '"extrasError":1'],
      [/"extrasReading":true/, '"extrasReading":"yes"'],
      [/"reading":true/, '"reading":"yes"'],
    ] as const) {
      expect(wire).toMatch(field);
      const { status } = await decode(JSON.parse(wire.replace(field, wrong)) as MenuSnapshot);
      expect(status).toBe(1);
    }

    // An older server sends none of them.
    const older = structuredClone(snapshot);
    for (const provider of older.providers) {
      delete provider.reading;
      for (const account of provider.accounts) {
        delete account.extrasReading;
        delete account.extrasError;
      }
    }
    expect((await menuBar(older, LIVE_AT))[0]).toEqual((await menuBar(snapshot, LIVE_AT))[0]!);
  },
  120_000,
);
