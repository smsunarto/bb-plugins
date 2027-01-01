import { afterEach, beforeEach, expect, test } from "vite-plus/test";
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

  test("probe: an agy that cannot be started is a failure, not absent", async () => {
    await writeFile(agy, "not a program\n", { mode: 0o644 });
    expect(await probe()).toStrictEqual({ status: "failed" });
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
}
