import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  type AntigravityProbe,
  createAntigravityReader,
  parseAntigravityIdentity,
  parseAntigravityUsage,
  probeAntigravity,
  readAntigravityIdentity,
  supportedVersion,
} from "../src/server/lib/antigravity.ts";
import { NO_EXTRAS } from "../src/server/lib/extras.ts";
import { createMenuState } from "../src/server/lib/menu-state.ts";
import type { Source } from "../src/server/lib/sources.ts";
import recorded from "./fixtures/antigravity-usage.json";

const signal = new AbortController().signal;
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const noIdentity = async () => null;

/** The recorded payload with one group's limits partly used and exhausted. */
function used(): unknown {
  const body = structuredClone(recorded) as typeof recorded;
  const [gemini, thirdParty] = body.command.data.groups;
  gemini!.buckets[0]!.remaining_fraction = 0.375;
  // A missing remaining_fraction reads as 0 left (agy 1.5.20 sends 0): this bucket is exhausted.
  delete (thirdParty!.buckets[0] as { remaining_fraction?: number }).remaining_fraction;
  return body;
}

test("the recorded /usage payload maps to grouped windows, session first", () => {
  const parsed = parseAntigravityUsage(recorded);
  expect(parsed).toStrictEqual({
    kind: "ok",
    windows: [
      {
        label: "Session",
        usedPercent: 0,
        resetAt: Date.parse("2026-11-26T02:46:09Z"),
        windowMinutes: 300,
        model: null,
        group: "Gemini",
      },
      {
        label: "Weekly",
        usedPercent: 0,
        resetAt: Date.parse("2026-12-02T21:46:09Z"),
        windowMinutes: 10080,
        model: null,
        group: "Gemini",
      },
      // A full limit with no scheduled reset reports the Unix epoch.
      {
        label: "Session",
        usedPercent: 0,
        resetAt: null,
        windowMinutes: 300,
        model: null,
        group: "Claude/GPT",
      },
      {
        label: "Weekly",
        usedPercent: 0,
        resetAt: null,
        windowMinutes: 10080,
        model: null,
        group: "Claude/GPT",
      },
    ],
  });
});

test("used and exhausted limits read as used; unknown windows keep their name", () => {
  const body = used() as typeof recorded;
  body.command.data.groups[0]!.buckets.push({
    id: "gemini-monthly",
    name: "Monthly Limit Remaining",
    window: "monthly",
    remaining_fraction: 0.5,
    reset_time: "2026-12-25T00:00:00Z",
  });
  const parsed = parseAntigravityUsage(body);
  if (parsed.kind !== "ok") throw new Error(parsed.kind);
  expect(
    parsed.windows.map(({ group, label, usedPercent, windowMinutes }) => ({
      group,
      label,
      usedPercent,
      windowMinutes,
    })),
  ).toStrictEqual([
    { group: "Gemini", label: "Session", usedPercent: 0, windowMinutes: 300 },
    { group: "Gemini", label: "Weekly", usedPercent: 62.5, windowMinutes: 10080 },
    { group: "Gemini", label: "Monthly Limit Remaining", usedPercent: 50, windowMinutes: null },
    { group: "Claude/GPT", label: "Session", usedPercent: 0, windowMinutes: 300 },
    { group: "Claude/GPT", label: "Weekly", usedPercent: 100, windowMinutes: 10080 },
  ]);
});

test("a run that was not the /usage command is unsafe; a malformed one only failed", () => {
  // What an older agy prints when "/usage" reaches the model as a prompt.
  const turn = {
    conversation_id: "conversation",
    status: "SUCCESS",
    response: "I can't check quota from inside a turn.",
    num_turns: 1,
  };
  expect(parseAntigravityUsage(turn).kind).toBe("unsafe");
  expect(parseAntigravityUsage({ ...turn, conversation_id: "", num_turns: 0 }).kind).toBe("unsafe");
  expect(
    parseAntigravityUsage({ ...(recorded as object), command: { name: "model", data: {} } }).kind,
  ).toBe("unsafe");
  expect(
    parseAntigravityUsage({ status: "ERROR", error: "authentication failed or timed out" }).kind,
  ).toBe("failed");
  expect(parseAntigravityUsage(null).kind).toBe("failed");
  expect(
    parseAntigravityUsage({ ...(recorded as object), command: { name: "usage", data: 1 } }).kind,
  ).toBe("failed");
});

test("a null command or odd field types still read as unsafe", () => {
  expect(
    parseAntigravityUsage({ conversation_id: "c1", status: "SUCCESS", num_turns: 1, command: null })
      .kind,
  ).toBe("unsafe");
  expect(parseAntigravityUsage({ status: "SUCCESS", command: null }).kind).toBe("unsafe");
  expect(parseAntigravityUsage({ ...(recorded as object), num_turns: "1" }).kind).toBe("unsafe");
  expect(parseAntigravityUsage({ ...(recorded as object), command: "usage" }).kind).toBe("unsafe");
});

test("window ids from the CLI never reach Object.prototype", () => {
  const body = (window: string) => ({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [{ name: "Gemini", buckets: [{ name: "Odd", window, remaining_fraction: 0.5 }] }],
      },
    },
  });
  for (const window of ["__proto__", "toString", "constructor", "hasOwnProperty"]) {
    const parsed = parseAntigravityUsage(body(window));
    if (parsed.kind !== "ok") throw new Error(parsed.kind);
    expect(parsed.windows).toStrictEqual([
      {
        label: "Odd",
        usedPercent: 50,
        resetAt: null,
        windowMinutes: null,
        model: null,
        group: "Gemini",
      },
    ]);
  }
});

test("parseAntigravityIdentity decodes plain JSON, go-keyring-base64, hex, and synthetic JWT, rejecting non-emails", () => {
  const keyringFixture = JSON.stringify({
    token: { access_token: "not-a-real-token", token_type: "Bearer" },
    auth_method: "consumer",
    id_token_email: "  Scott@Example.com  ",
  });
  expect(parseAntigravityIdentity(keyringFixture)).toBe("scott@example.com");

  // zalando/go-keyring base64-prefixed format.
  const goKeyringFixture = `go-keyring-base64:${Buffer.from(keyringFixture, "utf8").toString("base64")}\n`;
  expect(parseAntigravityIdentity(goKeyringFixture)).toBe("scott@example.com");

  // Hex-encoded UTF-8 payload (including hex-encoded go-keyring-base64).
  expect(parseAntigravityIdentity(Buffer.from(keyringFixture, "utf8").toString("hex"))).toBe(
    "scott@example.com",
  );
  expect(parseAntigravityIdentity(Buffer.from(goKeyringFixture, "utf8").toString("hex"))).toBe(
    "scott@example.com",
  );

  // Synthetic unsigned JWT fixture holding no real credentials.
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ email: "jwt@example.com" })).toString("base64url");
  expect(
    parseAntigravityIdentity(JSON.stringify({ token: { id_token: `${header}.${payload}.sig` } })),
  ).toBe("jwt@example.com");

  // Rejects malformed JSON, missing emails, and @-bearing strings that are not valid emails.
  for (const invalid of [
    "",
    "not json",
    "go-keyring-base64:!!!not-base64!!!",
    JSON.stringify({ active: "wrong-cli@example.com" }),
    JSON.stringify({ id_token_email: "not-an-email" }),
    JSON.stringify({ id_token_email: "has spaces@example.com" }),
    JSON.stringify({ id_token_email: "foo@bar" }),
    JSON.stringify({ email: "https://oauth2:secret-token@accounts.google.com" }),
    JSON.stringify({ email: '{"access_token":"placeholder","email":"u@example.com"}' }),
    JSON.stringify({ token: { access_token: "placeholder" } }),
  ]) {
    expect(parseAntigravityIdentity(invalid)).toBeNull();
  }
});

test("readAntigravityIdentity reads Linux keyring with narrow env and skips macOS or missing D-Bus/secret-tool", async () => {
  const calls: { binary: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    HOME: "/home/tester",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    BB_TEST_SECRET: "must-not-leak",
    SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22",
  };
  const email = await readAntigravityIdentity(signal, {
    platform: "linux",
    env: baseEnv,
    resolveSecretTool: () => "/usr/bin/secret-tool",
    execKeyring: async (binary, args, env) => {
      calls.push({ binary, args, env });
      return JSON.stringify({ id_token_email: "keyring@example.com" });
    },
  });
  expect(email).toBe("keyring@example.com");
  expect(calls).toHaveLength(1);
  expect(calls[0]?.binary).toBe("/usr/bin/secret-tool");
  expect(calls[0]?.args).toStrictEqual(["lookup", "service", "gemini", "username", "antigravity"]);
  expect(calls[0]?.env.DBUS_SESSION_BUS_ADDRESS).toBe(baseEnv.DBUS_SESSION_BUS_ADDRESS);
  expect(calls[0]?.env.BB_TEST_SECRET).toBeUndefined();
  expect(calls[0]?.env.SSH_CONNECTION).toBeUndefined();

  // Skips without spawning when macOS, DBUS_SESSION_BUS_ADDRESS is unset, secret-tool is absent, or aborted.
  let unexpectedSpawns = 0;
  const failExec = async () => {
    unexpectedSpawns += 1;
    return "";
  };
  expect(
    await readAntigravityIdentity(signal, {
      platform: "darwin",
      env: baseEnv,
      resolveSecretTool: () => "/usr/bin/secret-tool",
      execKeyring: failExec,
    }),
  ).toBeNull();
  expect(
    await readAntigravityIdentity(signal, {
      platform: "linux",
      env: { PATH: "/usr/bin", HOME: "/home/tester" },
      resolveSecretTool: () => "/usr/bin/secret-tool",
      execKeyring: failExec,
    }),
  ).toBeNull();
  expect(
    await readAntigravityIdentity(signal, {
      platform: "linux",
      env: baseEnv,
      resolveSecretTool: () => null,
      execKeyring: failExec,
    }),
  ).toBeNull();
  expect(
    await readAntigravityIdentity(AbortSignal.abort(), {
      platform: "linux",
      env: baseEnv,
      resolveSecretTool: () => "/usr/bin/secret-tool",
      execKeyring: failExec,
    }),
  ).toBeNull();
  expect(unexpectedSpawns).toBe(0);

  // Keyring execution errors isolate cleanly to null.
  expect(
    await readAntigravityIdentity(signal, {
      platform: "linux",
      env: baseEnv,
      resolveSecretTool: () => "/usr/bin/secret-tool",
      execKeyring: async () => {
        throw new Error("keyring locked");
      },
    }),
  ).toBeNull();
});

test("only agy 1.1.12 and later is asked for /usage", () => {
  expect(supportedVersion("1.5.17\n")).toBe(true);
  expect(supportedVersion("1.1.12")).toBe(true);
  expect(supportedVersion("2.0.0")).toBe(true);
  expect(supportedVersion("1.1.11")).toBe(false);
  expect(supportedVersion("0.9.99")).toBe(false);
  expect(supportedVersion("dev")).toBe(false);
});

function scripted(results: AntigravityProbe[]) {
  let calls = 0;
  let clock = 0;
  const probe = async () => {
    calls += 1;
    return results.shift() ?? { status: "failed" as const };
  };
  return {
    probe,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    get calls() {
      return calls;
    },
  };
}

test("absent or signed-out Antigravity shows no provider", async () => {
  for (const status of ["absent", "signed-out"] as const) {
    const fake = scripted([{ status }]);
    const read = createAntigravityReader(fake.probe, fake.now, undefined, noIdentity);
    expect(await read(signal, true)).toBeNull();
    expect(await read(signal, false)).toBeNull();
    expect(fake.calls).toBe(1);
  }
});

test("a reading lasts 5 minutes; a failure keeps identity and windows; signing out removes it", async () => {
  const fake = scripted([
    { status: "ok", body: recorded },
    { status: "failed" },
    { status: "signed-out" },
  ]);
  const read = createAntigravityReader(
    fake.probe,
    fake.now,
    undefined,
    async () => "scott@example.com",
  );
  const first = await read(signal, true);
  expect(first).toMatchObject({
    id: "antigravity",
    name: "Antigravity",
    accounts: [
      {
        id: "antigravity",
        identity: "scott@example.com",
        plan: null,
        current: true,
        status: "ready",
        observedAt: 0,
      },
    ],
  });
  fake.advance(299_999);
  expect(await read(signal, false)).toBe(first);
  expect(fake.calls).toBe(1);
  // A failed read keeps the reading, marked stale.
  const stale = await read(signal, true);
  expect(stale).toStrictEqual({
    ...first!,
    error: "Couldn't refresh Antigravity. Showing the last reading.",
  });
  fake.advance(300_000);
  expect(await read(signal, false)).toBe(stale);
  await tick();
  expect(fake.calls).toBe(3);
  expect(await read(signal, false)).toBeNull();
});

test("missing or failing identity falls back to Antigravity CLI, caches across polls, and keeps last email on transient failure", async () => {
  // 1. Missing identity falls back to "Antigravity CLI" and caches the miss across background polls.
  let missIdentityCalls = 0;
  const missProbe = scripted([
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
  ]);
  const readMiss = createAntigravityReader(missProbe.probe, missProbe.now, undefined, async () => {
    missIdentityCalls += 1;
    return missIdentityCalls === 1 ? null : "recovered@example.com";
  });
  await readMiss(signal, false);
  await tick();
  expect((await readMiss(signal, false))?.accounts[0]?.identity).toBe("Antigravity CLI");
  expect(missIdentityCalls).toBe(1);
  // Next background poll reuses the cached miss without hitting the keyring.
  missProbe.advance(5 * 60_000);
  await readMiss(signal, false);
  await tick();
  expect((await readMiss(signal, false))?.accounts[0]?.identity).toBe("Antigravity CLI");
  expect(missIdentityCalls).toBe(1);
  // Manual Refresh re-reads identity and picks up the newly available email.
  expect((await readMiss(signal, true))?.accounts[0]?.identity).toBe("recovered@example.com");
  expect(missIdentityCalls).toBe(2);

  // 2. Identity is read once across polls, isolated from throws, keeps last email on failure, and resets on sign-out.
  let idCalls = 0;
  const idResults: (() => Promise<string | null>)[] = [
    async () => {
      throw new Error("keyring unavailable");
    },
    async () => "first@example.com",
    async () => {
      throw new Error("transient keyring error");
    },
    async () => null,
    async () => "second@example.com",
  ];
  const fake = scripted([
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
    { status: "signed-out" },
    { status: "ok", body: recorded },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now, undefined, async () => {
    idCalls += 1;
    return (idResults.shift() ?? (async () => null))();
  });

  // Initial read throws on identity, but usage still shows with "Antigravity CLI" fallback.
  const initial = await read(signal, true);
  expect(initial?.accounts[0]?.identity).toBe("Antigravity CLI");
  expect(initial?.accounts[0]?.windows).toHaveLength(4);
  expect(idCalls).toBe(1);

  // Subsequent background poll caches the initial failure.
  fake.advance(5 * 60_000);
  await read(signal, false);
  await tick();
  expect(idCalls).toBe(1);

  // Manual Refresh resolves the email.
  expect((await read(signal, true))?.accounts[0]?.identity).toBe("first@example.com");
  expect(idCalls).toBe(2);

  // Another background poll does not re-read identity.
  fake.advance(5 * 60_000);
  await read(signal, false);
  await tick();
  expect((await read(signal, false))?.accounts[0]?.identity).toBe("first@example.com");
  expect(idCalls).toBe(2);

  // Manual Refresh with a thrown error or null keeps the last known email (no flicker).
  expect((await read(signal, true))?.accounts[0]?.identity).toBe("first@example.com");
  expect(idCalls).toBe(3);
  expect((await read(signal, true))?.accounts[0]?.identity).toBe("first@example.com");
  expect(idCalls).toBe(4);

  // Sign-out clears cached identity so the next sign-in reads fresh.
  expect(await read(signal, true)).toBeNull();
  fake.advance(5 * 60_000);
  await read(signal, false);
  await tick();
  expect((await read(signal, false))?.accounts[0]?.identity).toBe("second@example.com");
  expect(idCalls).toBe(5);
});

test("repeated failures keep one stale reading, and the next good read clears it", async () => {
  const fake = scripted([
    { status: "ok", body: recorded },
    { status: "failed" },
    { status: "ok", body: { status: "SUCCESS", command: { name: "usage", data: 1 } } },
    { status: "ok", body: recorded },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now, undefined, noIdentity);
  await read(signal, true);
  const stale = await read(signal, true);
  expect(stale?.error).toBe("Couldn't refresh Antigravity. Showing the last reading.");
  // A malformed answer is a failure too, and the same object means no redraw.
  expect(await read(signal, true)).toBe(stale);
  expect((await read(signal, true))?.error).toBeUndefined();
});

test("a poll answers from the last reading while the CLI is still running", async () => {
  let finish: (result: AntigravityProbe) => void = () => {};
  let calls = 0;
  const read = createAntigravityReader(
    () => {
      calls += 1;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
    undefined,
    undefined,
    noIdentity,
  );
  const reading = {
    id: "antigravity" as const,
    name: "Antigravity",
    accounts: [],
    reading: true as const,
  };
  expect(await read(signal, false)).toEqual(reading);
  expect(await read(signal, false)).toEqual(reading);
  expect(calls).toBe(1);
  finish({ status: "ok", body: recorded });
  await tick();
  expect((await read(signal, false))?.id).toBe("antigravity");
});

test("a background read publishes when it lands, not at the next poll", async () => {
  let finish: (result: AntigravityProbe) => void = () => {};
  const updates: (string | null)[] = [];
  const read = createAntigravityReader(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    undefined,
    undefined,
    noIdentity,
  );
  await read(signal, false, (provider) => updates.push(provider?.id ?? null));
  expect(updates).toStrictEqual([]);
  finish({ status: "ok", body: recorded });
  await tick();
  expect(updates).toStrictEqual(["antigravity"]);
});

test("a first read that fails says so until one answers", async () => {
  const fake = scripted([
    { status: "failed" },
    { status: "failed" },
    { status: "ok", body: recorded },
    { status: "failed" },
    { status: "absent" },
    { status: "failed" },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now, undefined, noIdentity);
  const unread = {
    id: "antigravity" as const,
    name: "Antigravity",
    accounts: [],
    error: "Couldn't read Antigravity.",
  };
  expect(await read(signal, true)).toStrictEqual(unread);
  expect(await read(signal, true)).toStrictEqual(unread);
  expect((await read(signal, true))?.error).toBeUndefined();
  expect(await read(signal, true)).toMatchObject({
    error: "Couldn't refresh Antigravity. Showing the last reading.",
    accounts: [{ id: "antigravity" }],
  });
  // A definite answer removes the item, and a later failure does not bring it back.
  expect(await read(signal, true)).toBeNull();
  expect(await read(signal, true)).toBeNull();
});

test("absent or signed-out answers back off background checks; Refresh still checks", async () => {
  const fake = scripted(Array.from({ length: 12 }, () => ({ status: "absent" as const })));
  const read = createAntigravityReader(fake.probe, fake.now, undefined, noIdentity);
  const pollAt = async (ms: number) => {
    fake.advance(ms);
    await read(signal, false);
    await tick();
  };
  await pollAt(0);
  expect(fake.calls).toBe(1);
  // 5, then 10, 20, 40 minutes, then hourly.
  for (const [wait, calls] of [
    [5, 2],
    [9, 2],
    [1, 3],
    [20, 4],
    [40, 5],
    [59, 5],
    [1, 6],
    [60, 7],
  ] as const) {
    await pollAt(wait * 60_000);
    expect(fake.calls).toBe(calls);
  }
  await read(signal, true);
  expect(fake.calls).toBe(8);
});

test("a good reading resets the back-off", async () => {
  const fake = scripted([
    { status: "signed-out" },
    { status: "signed-out" },
    { status: "ok", body: recorded },
    { status: "ok", body: recorded },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now, undefined, noIdentity);
  await read(signal, true);
  await read(signal, true);
  await read(signal, true);
  fake.advance(5 * 60_000);
  await read(signal, false);
  await tick();
  expect(fake.calls).toBe(4);
});

test("an unsafe answer turns the reader off for good", async () => {
  const warnings: string[] = [];
  const fake = scripted([
    { status: "ok", body: recorded },
    { status: "ok", body: { conversation_id: "c", status: "SUCCESS", num_turns: 1 } },
    { status: "ok", body: recorded },
  ]);
  const read = createAntigravityReader(
    fake.probe,
    fake.now,
    {
      warn: (message) => warnings.push(message),
      debug: () => {},
    },
    noIdentity,
  );
  expect(await read(signal, true)).not.toBeNull();
  expect(await read(signal, true)).toBeNull();
  fake.advance(3_600_000);
  expect(await read(signal, true)).toBeNull();
  expect(await read(signal, false)).toBeNull();
  expect(fake.calls).toBe(2);
  expect(warnings).toHaveLength(1);
});

/** A one-account Codex source whose extras reader records what it was asked. */
function codexSource(asked: string[]): Source {
  return {
    kind: "builtin",
    providers: [
      {
        id: "codex",
        name: "Codex",
        accounts: [
          {
            id: "codex-account",
            identity: "Codex",
            plan: null,
            status: "ready",
            current: true,
            lastUsedAt: null,
            observedAt: 1,
            heldUntil: null,
            error: null,
            inFlight: 0,
            windows: [],
          },
        ],
      },
    ],
    extras: () => async (provider) => {
      asked.push(provider);
      return { extraUsage: { kind: "balance", balance: 5 } };
    },
  };
}

test("without Antigravity, the Codex and Claude snapshot is unchanged", async () => {
  const state = createMenuState(signal, () => {});
  state.setSource(codexSource([]));
  await state.refresh(true);
  const before = state.snapshot();
  before.providers = before.providers.filter(({ id }) => id !== "antigravity");
  for (const status of ["absent", "signed-out"] as const) {
    const read = createAntigravityReader(
      async () => ({ status }),
      undefined,
      undefined,
      noIdentity,
    );
    state.setAntigravity(await read(signal, true));
    expect(state.snapshot()).toStrictEqual(before);
  }
});

test("Antigravity follows Codex and Claude, survives their failure, and never resets extras", async () => {
  const asked: string[] = [];
  let changes = 0;
  const state = createMenuState(signal, () => {
    changes += 1;
  });
  const read = createAntigravityReader(
    async () => ({ status: "ok", body: recorded }),
    undefined,
    undefined,
    noIdentity,
  );
  const antigravity = await read(signal, true);
  // Before Codex or Claude has ever been read, Antigravity still shows.
  state.setAntigravity(antigravity);
  expect(
    state.snapshot().providers.map(({ id, reading }) => ({ id, reading: reading === true })),
  ).toStrictEqual([
    { id: "codex", reading: true },
    { id: "claude", reading: true },
    { id: "antigravity", reading: false },
  ]);

  state.setSource(codexSource(asked));
  await state.refresh(true);
  expect(state.snapshot().providers.map((provider) => provider.id)).toStrictEqual([
    "codex",
    "antigravity",
  ]);
  expect(asked).toStrictEqual(["codex"]);
  expect(state.snapshot().providers[1]?.accounts[0]).toMatchObject(NO_EXTRAS);

  // Antigravity coming and going leaves Codex's extras alone.
  state.setAntigravity(null);
  state.setAntigravity(antigravity);
  expect(state.snapshot().providers[0]?.accounts[0]?.extraUsage).toStrictEqual({
    kind: "balance",
    balance: 5,
  });

  // A failed Codex and Claude read keeps Antigravity, and only they show as stale.
  state.failed();
  expect(
    state.snapshot().providers.map(({ id, error }) => ({ id, stale: error !== null })),
  ).toStrictEqual([
    { id: "codex", stale: true },
    { id: "antigravity", stale: false },
  ]);

  // A stale Antigravity reading is labelled on its own provider only.
  state.setAntigravity({ ...antigravity!, error: "stale" });
  expect(state.snapshot().providers.map(({ error }) => error)).toStrictEqual([
    "Couldn't refresh usage. Showing the last reading.",
    "stale",
  ]);
  state.setAntigravity(antigravity);

  // An unchanged reading does not redraw.
  const before = changes;
  state.setAntigravity(antigravity);
  expect(changes).toBe(before);
});

test("a source account named like Antigravity's never lends it extras", async () => {
  const state = createMenuState(signal, () => {});
  const source = codexSource([]);
  source.providers[0]!.accounts[0]!.id = "antigravity";
  state.setSource(source);
  await state.refresh(true);
  const read = createAntigravityReader(
    async () => ({ status: "ok", body: recorded }),
    undefined,
    undefined,
    noIdentity,
  );
  state.setAntigravity(await read(signal, true));
  const [codex, antigravity] = state.snapshot().providers;
  expect(codex?.accounts[0]?.extraUsage).toStrictEqual({ kind: "balance", balance: 5 });
  expect(antigravity?.accounts[0]).toMatchObject(NO_EXTRAS);
});

agyProbeTests();

/** How long a test waits for a fake agy's pid file before it fails. */
const PID_WAIT_MS = 3_000;

/** Read the pid a fake agy wrote atomically, failing once `ms` pass without it. */
async function waitForPid(file: string, ms = PID_WAIT_MS): Promise<number> {
  for (let waited = 0; !existsSync(file); waited += 20) {
    if (waited >= ms) throw new Error(`no pid file after ${ms} ms: ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const pid = Number(await readFile(file, "utf8"));
  expect(Number.isInteger(pid) && pid > 0).toBe(true);
  return pid;
}

/** Whether `pid` still runs after a second, the time a killed orphan takes to be reaped. */
async function alive(pid: number): Promise<boolean> {
  for (let waited = 0; waited < 1_000; waited += 50) {
    try {
      process.kill(pid, 0);
    } catch {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

/** probeAntigravity against fake `agy` scripts, never the machine's real one. */
function agyProbeTests() {
  let dir = "";
  let agy = "";

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "usage-bar-agy-"));
    agy = join(dir, "agy");
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const fakeAgy = async (body: string) => {
    await writeFile(agy, `#!/bin/sh\n${body}\n`);
    await chmod(agy, 0o755);
  };
  const probe = (on = signal, timeoutMs?: number) => probeAntigravity(on, () => agy, timeoutMs);

  test("probe: a supported agy answers /usage with JSON, no stray flags, and a narrow env", async () => {
    // Openers on the server's PATH that would log a browser launch.
    const bin = join(dir, "bin");
    await mkdir(bin);
    for (const name of ["open", "xdg-open"])
      await writeFile(join(bin, name), `#!/bin/sh\ntouch "${dir}/browser"\n`, { mode: 0o755 });
    const saved = { ...process.env };
    Object.assign(process.env, {
      PATH: `${bin}${delimiter}${process.env.PATH}`,
      SSH_CONNECTION: "1.2.3.4 1234 5.6.7.8 22",
      BROWSER: "firefox",
      BB_TEST_SECRET: "x",
      MISE_DATA_DIR: "/opt/mise-data",
      MISE_CONFIG_DIR: "/opt/mise-config",
      ASDF_DATA_DIR: "/opt/asdf",
      VOLTA_HOME: "/opt/volta",
      MISE_GITHUB_TOKEN: "secret",
    });
    await writeFile(join(dir, "usage.json"), JSON.stringify(recorded));
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 9
open "https://accounts.google.com/o/oauth2/auth" || exit 6
xdg-open "https://accounts.google.com/o/oauth2/auth" || exit 6
[ -z "$SSH_CONNECTION$BROWSER$BB_TEST_SECRET" ] || exit 5
[ "$MISE_DATA_DIR" = /opt/mise-data ] || exit 7
[ "$MISE_CONFIG_DIR" = /opt/mise-config ] || exit 7
[ "$ASDF_DATA_DIR" = /opt/asdf ] || exit 7
[ "$VOLTA_HOME" = /opt/volta ] || exit 7
[ -z "$MISE_GITHUB_TOKEN" ] || exit 5
[ -n "$HOME" ] || exit 4
[ "$(pwd -P)" != "$(cd "${process.cwd()}" && pwd -P)" ] || exit 3
[ "$*" = "-p /usage --output-format json --log-file /dev/null" ] || exit 8
cat "${dir}/usage.json"`);
    try {
      expect(await probe()).toStrictEqual({ status: "ok", body: recorded });
    } finally {
      process.env = saved;
    }
    expect(existsSync(join(dir, "browser"))).toBe(false);
  });

  test("probe: an already aborted read runs nothing", async () => {
    await fakeAgy(`touch "${dir}/ran"`);
    expect(await probe(AbortSignal.abort())).toStrictEqual({ status: "failed" });
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  test("probe: an agy that ignores SIGTERM and leaves its pipes open still settles", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
trap "" TERM
sleep 4`);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    expect(await probe(controller.signal)).toStrictEqual({ status: "failed" });
    // SIGKILL after 1 s, then at most 0.5 s for the orphaned sleep's pipes.
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  /** Probe, abort once the fake agy has written its child's pid, and return that pid. */
  const probeUntilChild = async (pidFile: string) => {
    const controller = new AbortController();
    const result = probe(controller.signal);
    let pid: number;
    try {
      pid = await waitForPid(pidFile);
    } finally {
      // Settle the probe even when the pid never came, so its agy is stopped.
      controller.abort();
      await result;
    }
    expect(await result).toStrictEqual({ status: "failed" });
    return pid;
  };

  test("probe: a stop reaches what a shell wrapper around agy started", async () => {
    const pidFile = join(dir, "child.pid");
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
trap "" TERM
sleep 30 &
echo $! > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"
wait`);
    expect(await alive(await probeUntilChild(pidFile))).toBe(false);
  });

  test("probe: a child that ignores SIGTERM dies when its wrapper dies on it", async () => {
    const pidFile = join(dir, "child.pid");
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
sh -c 'trap "" TERM; echo $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"; exec sleep 30'`);
    expect(await alive(await probeUntilChild(pidFile))).toBe(false);
  });

  test("probe: a server that exits mid-run takes agy's group with it", async () => {
    const pidFile = join(dir, "child.pid");
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
trap "" TERM
echo $$ > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"
exec sleep 30`);
    const server = join(dir, "server.ts");
    const module = new URL("../src/server/lib/antigravity.ts", import.meta.url).pathname;
    await writeFile(
      server,
      `import { existsSync } from "node:fs";
import { probeAntigravity } from ${JSON.stringify(module)};
void probeAntigravity(new AbortController().signal, () => ${JSON.stringify(agy)});
for (let waited = 0; !existsSync(${JSON.stringify(pidFile)}); waited += 20) {
  if (waited >= ${PID_WAIT_MS}) process.exit(1);
  await new Promise((r) => setTimeout(r, 20));
}
process.exit(0);`,
    );
    const child = spawn(process.execPath, [server], { stdio: "ignore" });
    // A server that never exits is stopped well before bun's test timeout.
    const guard = setTimeout(() => child.kill("SIGKILL"), 2 * PID_WAIT_MS);
    let exited: number | null;
    try {
      exited = await new Promise<number | null>((resolve) => child.on("close", resolve));
    } finally {
      clearTimeout(guard);
      child.kill("SIGKILL");
    }
    if (exited !== 0)
      throw new Error(`server.ts exited ${exited}: 1 means no pid file after ${PID_WAIT_MS} ms`);
    expect(await alive(await waitForPid(pidFile, 0))).toBe(false);
  });

  test("probe: what agy leaves running after it answers is stopped", async () => {
    const pidFile = join(dir, "child.pid");
    await writeFile(join(dir, "usage.json"), JSON.stringify(recorded));
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
sh -c 'trap "" TERM; exec sleep 30' &
echo $! > "${pidFile}.tmp" && mv "${pidFile}.tmp" "${pidFile}"
cat "${dir}/usage.json"`);
    expect(await probe()).toStrictEqual({ status: "ok", body: recorded });
    expect(await alive(await waitForPid(pidFile, 0))).toBe(false);
  });

  test("probe: an agy whose --version did not run is a failure, not absent", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then kill -KILL $$; fi
touch "${dir}/ran"`);
    expect(await probe()).toStrictEqual({ status: "failed" });
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });

  test("probe: an agy that cannot be started is a failure, not absent", async () => {
    await writeFile(agy, "not a program\n", { mode: 0o644 });
    expect(await probe()).toStrictEqual({ status: "failed" });
  });

  test("probe: a timed-out agy that exits 2 on SIGTERM is a failure, not absent", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
trap "exit 2" TERM
sleep 4 &
wait`);
    expect(await probe(signal, 300)).toStrictEqual({ status: "failed" });
  });

  test("probe: an old agy is never asked for /usage", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.1.10; exit 0; fi
touch "${dir}/prompted"`);
    expect(await probe()).toStrictEqual({ status: "absent" });
    expect(existsSync(join(dir, "prompted"))).toBe(false);
  });

  test("probe: no agy at all is absent", async () => {
    expect(await probeAntigravity(signal, () => null)).toStrictEqual({ status: "absent" });
  });

  test("probe: a signed-out agy is stopped as soon as it asks for a sign-in", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
echo "Authentication required. Please visit the URL to log in:" >&2
echo "  https://accounts.google.com/o/oauth2/auth?state=secret" >&2
exec sleep 30`);
    const started = Date.now();
    expect(await probe()).toStrictEqual({ status: "signed-out" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("probe: an API-key sign-in with no account quota is absent", async () => {
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
exit 2`);
    expect(await probe()).toStrictEqual({ status: "absent" });
  });
}
