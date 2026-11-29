import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

/** The recorded payload with one group's limits partly used and exhausted. */
function used(): unknown {
  const body = structuredClone(recorded) as typeof recorded;
  const [gemini, thirdParty] = body.command.data.groups;
  gemini!.buckets[0]!.remaining_fraction = 0.375;
  // agy omits a zero remaining_fraction (`omitempty`): this bucket is exhausted.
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

test("parseAntigravityIdentity extracts email from keyring, hex, accounts file, or synthetic JWT", () => {
  const keyringFixture = JSON.stringify({
    token: { access_token: "not-a-real-token", token_type: "Bearer" },
    auth_method: "consumer",
    id_token_email: "  scott@example.com  ",
  });
  expect(parseAntigravityIdentity(keyringFixture)).toStrictEqual({
    email: "scott@example.com",
    plan: null,
  });

  // macOS `security find-generic-password -w` hex-encoded UTF-8 payload.
  const hexFixture = Buffer.from(keyringFixture, "utf8").toString("hex");
  expect(parseAntigravityIdentity(hexFixture)).toStrictEqual({
    email: "scott@example.com",
    plan: null,
  });

  expect(parseAntigravityIdentity(JSON.stringify({ active: "active@example.com" }))).toStrictEqual({
    email: "active@example.com",
    plan: null,
  });

  // Synthetic unsigned JWT fixture holding no real credentials.
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ email: "jwt@example.com" })).toString("base64url");
  expect(
    parseAntigravityIdentity(JSON.stringify({ token: { id_token: `${header}.${payload}.sig` } })),
  ).toStrictEqual({ email: "jwt@example.com", plan: null });

  for (const invalid of [
    "",
    "not json",
    JSON.stringify({ id_token_email: "not-an-email" }),
    JSON.stringify({ id_token_email: "has spaces@example.com" }),
    JSON.stringify({ token: { access_token: "placeholder" } }),
  ]) {
    expect(parseAntigravityIdentity(invalid)).toStrictEqual({ email: null, plan: null });
  }
});

test("readAntigravityIdentity checks keyring first, then falls back to local files", async () => {
  const home = await mkdtemp(join(tmpdir(), "usage-bar-agy-id-"));
  try {
    expect(
      await readAntigravityIdentity(signal, {
        homeDir: home,
        readKeyring: async () => JSON.stringify({ id_token_email: "keyring@example.com" }),
      }),
    ).toStrictEqual({ email: "keyring@example.com", plan: null });

    await mkdir(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await writeFile(
      join(home, ".gemini", "google_accounts.json"),
      JSON.stringify({ active: "google@example.com" }),
    );
    expect(
      await readAntigravityIdentity(signal, {
        homeDir: home,
        readKeyring: async () => null,
      }),
    ).toStrictEqual({ email: "google@example.com", plan: null });

    await writeFile(
      join(home, ".gemini", "antigravity-cli", "oauth_tokens.json"),
      JSON.stringify({ id_token_email: "file@example.com" }),
    );
    expect(
      await readAntigravityIdentity(signal, {
        homeDir: home,
        readKeyring: async () => null,
      }),
    ).toStrictEqual({ email: "file@example.com", plan: null });

    expect(
      await readAntigravityIdentity(AbortSignal.abort(), {
        homeDir: home,
        readKeyring: async () => JSON.stringify({ id_token_email: "unused@example.com" }),
      }),
    ).toStrictEqual({ email: null, plan: null });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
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
    const read = createAntigravityReader(fake.probe, fake.now);
    expect(await read(signal, true)).toBeNull();
    expect(await read(signal, false)).toBeNull();
    expect(fake.calls).toBe(1);
  }
});

test("a reading lasts 5 minutes; a failure keeps identity and windows; signing out removes it", async () => {
  const debugLogs: string[] = [];
  const fake = scripted([
    { status: "ok", body: recorded, identity: { email: "scott@example.com", plan: null } },
    { status: "failed" },
    { status: "signed-out" },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now, {
    warn: () => {},
    debug: (message) => debugLogs.push(message),
  });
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
  expect(debugLogs[0]).toContain("email=scott@example.com, plan=none");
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

test("repeated failures keep one stale reading, and the next good read clears it", async () => {
  const fake = scripted([
    { status: "ok", body: recorded },
    { status: "failed" },
    { status: "ok", body: { status: "SUCCESS", command: { name: "usage", data: 1 } } },
    { status: "ok", body: recorded },
  ]);
  const read = createAntigravityReader(fake.probe, fake.now);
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
  const read = createAntigravityReader(() => {
    calls += 1;
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  expect(await read(signal, false)).toBeNull();
  expect(await read(signal, false)).toBeNull();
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
  );
  expect(await read(signal, false, (provider) => updates.push(provider?.id ?? null))).toBeNull();
  expect(updates).toStrictEqual([]);
  finish({ status: "ok", body: recorded });
  await tick();
  expect(updates).toStrictEqual(["antigravity"]);
});

test("absent or signed-out answers back off background checks; Refresh still checks", async () => {
  const fake = scripted(Array.from({ length: 12 }, () => ({ status: "absent" as const })));
  const read = createAntigravityReader(fake.probe, fake.now);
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
  const read = createAntigravityReader(fake.probe, fake.now);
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
  const read = createAntigravityReader(fake.probe, fake.now, {
    warn: (message) => warnings.push(message),
    debug: () => {},
  });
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
  for (const status of ["absent", "signed-out"] as const) {
    const read = createAntigravityReader(async () => ({ status }));
    state.setAntigravity(await read(signal, true));
    expect(state.snapshot()).toStrictEqual(before);
  }
  const broken = createAntigravityReader(async () => {
    throw new Error("agy crashed");
  });
  state.setAntigravity(await broken(signal, true));
  expect(state.snapshot()).toStrictEqual(before);
});

test("Antigravity follows Codex and Claude, survives their failure, and never resets extras", async () => {
  const asked: string[] = [];
  let changes = 0;
  const state = createMenuState(signal, () => {
    changes += 1;
  });
  const read = createAntigravityReader(async () => ({ status: "ok", body: recorded }));
  const antigravity = await read(signal, true);
  // Before Codex or Claude has ever been read, Antigravity still shows.
  state.setAntigravity(antigravity);
  expect(state.snapshot().providers.map((provider) => provider.id)).toStrictEqual(["antigravity"]);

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
  const read = createAntigravityReader(async () => ({ status: "ok", body: recorded }));
  state.setAntigravity(await read(signal, true));
  const [codex, antigravity] = state.snapshot().providers;
  expect(codex?.accounts[0]?.extraUsage).toStrictEqual({ kind: "balance", balance: 5 });
  expect(antigravity?.accounts[0]).toMatchObject(NO_EXTRAS);
});

agyProbeTests();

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
  const stubIdentity = async () => ({ email: "scott@example.com", plan: null });
  const probe = (on = signal, timeoutMs?: number) =>
    probeAntigravity(on, () => agy, timeoutMs, stubIdentity);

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
    });
    await writeFile(join(dir, "usage.json"), JSON.stringify(recorded));
    await fakeAgy(`
if [ "$1" = "--version" ]; then echo 1.5.17; exit 0; fi
[ "$AGY_CLI_DISABLE_AUTO_UPDATE" = true ] || exit 9
open "https://accounts.google.com/o/oauth2/auth" || exit 6
xdg-open "https://accounts.google.com/o/oauth2/auth" || exit 6
[ -z "$SSH_CONNECTION$BROWSER$BB_TEST_SECRET" ] || exit 5
[ -n "$HOME" ] || exit 4
[ "$(pwd -P)" != "$(cd "${process.cwd()}" && pwd -P)" ] || exit 3
[ "$*" = "-p /usage --output-format json --log-file /dev/null" ] || exit 8
cat "${dir}/usage.json"`);
    try {
      expect(await probe()).toStrictEqual({
        status: "ok",
        body: recorded,
        identity: { email: "scott@example.com", plan: null },
      });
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
