import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LAYOUT,
  SHARED,
  assertReservation,
  serverEnv,
  withTransferLock,
  assertOwnedLayout,
  assertWorkspaceInside,
  assertSeparate,
  childEnv,
  dirs,
  syncSource,
  systemdUserAvailable,
  isLiveRead,
  planPluginConfig,
  planSettings,
  type State,
  workaroundsDue,
} from "./test-instance";
import { readRegistry } from "./workarounds";

const ROOT = "/home/u/.bb-test/instances";
const state = (over: Partial<State> = {}): State => ({
  name: "thr_a",
  owner: "thr_a",
  serverPort: 41000,
  daemonPort: 41001,
  startedAt: null,
  expiresAt: null,
  version: "0.49.0",
  checkout: "/repo",
  live: { serverUrl: "http://127.0.0.1:38886", dataDir: "/home/u/.bb" },
  ...over,
});

describe("live is read-only", () => {
  test("only the listed read commands may target live", () => {
    expect(isLiveRead(["plugin", "list", "--json"])).toBe(true);
    expect(isLiveRead(["plugin", "config", "gtd-sidebar", "--json"])).toBe(true);
    expect(isLiveRead(["plugin", "config", "gtd-sidebar", "set", "a", "b"])).toBe(false);
    expect(isLiveRead(["plugin", "reload", "monokai"])).toBe(false);
    expect(isLiveRead(["settings", "general", "telemetryEnabled", "false"])).toBe(false);
  });

  test("a test instance that shares live's port or data directory is refused", () => {
    const paths = { data: `${ROOT}/thr_a/data`, root: ROOT };
    expect(() => assertSeparate(state(), 38888, paths)).not.toThrow();
    expect(() => assertSeparate(state(), 38888, { data: "/home/u/.bb", root: ROOT })).toThrow(
      "live's",
    );
    expect(() => assertSeparate(state(), 38888, { data: "/tmp/elsewhere", root: ROOT })).toThrow(
      "outside",
    );
    expect(() => assertSeparate(state({ serverPort: 38886 }), 38888, paths)).toThrow(
      "ports are live's",
    );
    expect(() => assertSeparate(state({ daemonPort: 38888 }), 38888, paths)).toThrow(
      "ports are live's",
    );
  });
});

describe("settings", () => {
  const settings = (general: Record<string, unknown>, over: object = {}) =>
    ({
      generalSettings: general,
      experiments: {},
      keybindingOverrides: [],
      appearance: { themeId: "default" },
      dataDir: "/d",
      serverUrl: "http://127.0.0.1:1",
      hostDaemonPort: 2,
      ...over,
    }) as Parameters<typeof planSettings>[0];

  test("the shared server keeps GitHub access on loopback when live allows LAN access", () => {
    const settingsWithLan = settings({
      localNetworkEnabled: true,
      telemetryEnabled: false,
      onboardingCompletedAt: "now",
    });
    const plan = planSettings(settingsWithLan, settingsWithLan);
    expect(plan.writes.map((w) => w.args)).toEqual([
      ["settings", "general", "localNetworkEnabled", "false"],
    ]);
    expect(plan.exceptions).toEqual(["setting general.localNetworkEnabled: off in test"]);
  });

  test("plugin settings copy values, not host bindings or secrets", () => {
    const schema = {
      mobileHaptics: { type: "boolean" },
      localMachineId: { type: "string" },
      token: { type: "secret" },
    };
    const plan = planPluginConfig(
      "gtd-sidebar",
      { schema, values: { mobileHaptics: true, localMachineId: "host_9ducen3qcx", token: "s" } },
      { schema, values: { mobileHaptics: false, localMachineId: "", token: null } },
    );
    expect(plan.writes.map((write) => write.args)).toEqual([
      ["plugin", "config", "gtd-sidebar", "set", "mobileHaptics", "true"],
    ]);
    expect(plan.exceptions).toEqual([
      "plugin gtd-sidebar setting localMachineId: not copied",
      "plugin gtd-sidebar setting token: not copied",
    ]);
  });

  test("both secret formats are excluded even across schema upgrades", () => {
    const plain = { type: "string" };
    const secret = { ...plain, secret: true };
    const plan = planPluginConfig(
      "example",
      {
        schema: {
          legacy: { type: "secret" },
          flagged: secret,
          upgraded: plain,
          masked: secret,
          safe: { ...plain, secret: false },
        },
        values: { legacy: "a", flagged: "b", upgraded: "c", masked: { set: true }, safe: "ok" },
      },
      {
        schema: { legacy: plain, flagged: plain, upgraded: secret, masked: secret, safe: plain },
        values: { masked: { set: true } },
      },
    );
    expect(plan.writes.map((write) => write.args)).toEqual([
      ["plugin", "config", "example", "set", "safe", "ok"],
    ]);
    expect(plan.exceptions).toEqual(
      ["legacy", "flagged", "upgraded", "masked"].map(
        (key) => `plugin example setting ${key}: not copied`,
      ),
    );
  });

  test("external service bindings are excluded even for portable values", () => {
    for (const [id, keys] of Object.entries({
      "linear-agent": [
        "clientId",
        "hookdeckSource",
        "hookdeckOAuthSource",
        "hookdeckConnection",
        "webhookPort",
        "oauthRedirectBaseUrl",
        "linearApiUrl",
        "hookdeckApiUrl",
        "publicBaseUrl",
      ],
      "game-studio": ["studioUrl", "accessClientId"],
      "push-notifications": ["expoPushUrl"],
      "environment-modal-sandbox": ["appName"],
      "usage-bar": ["cloudBillingExportTable"],
      antigravity: ["googleCloudBilling", "googleCloudProject"],
      slopcop: ["botGhPath"],
    })) {
      const schema = Object.fromEntries(
        [...keys, "pollSeconds"].map((key) => [key, { type: "string" }]),
      );
      const values = {
        ...Object.fromEntries(keys.map((key) => [key, "production"])),
        pollSeconds: "25",
      };
      const plan = planPluginConfig(id, { schema, values }, { schema, values: {} });
      expect(plan.writes.map((write) => write.args)).toEqual([
        ["plugin", "config", id, "set", "pollSeconds", "25"],
      ]);
      expect(plan.exceptions).toEqual(
        keys.map((key) => expect.stringContaining(`plugin ${id} setting ${key}: never copied, `)),
      );
    }
  });

  test("provider-acp custom agents are never copied, even when they look portable", () => {
    const schema = { customAgents: { type: "string" } };
    const agents = JSON.stringify([{ name: "fake", command: "/home/u/bin/agent", env: {} }]);
    const plan = planPluginConfig(
      "provider-acp",
      { schema, values: { customAgents: agents } },
      { schema, values: { customAgents: "[]" } },
    );
    expect(plan.writes).toEqual([]);
    expect(plan.exceptions).toEqual([
      "plugin provider-acp setting customAgents: never copied, agent definitions can hold commands, paths and credentials",
    ]);
  });
});

const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), `test-instance-${prefix}-`));
const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

test("a bb upgrade brings up the workarounds last verified on another version", () => {
  const workarounds = [{ verifiedOn: "0.52.0" }, { verifiedOn: "0.52.1" }];
  expect(workaroundsDue("0.52.1", () => ({ workarounds }))).toContain("1 of 2");
  expect(workaroundsDue("0.52.1", () => ({ workarounds: workarounds.slice(1) }))).toBeNull();
  // A missing, malformed or misshapen registry must not fail a successful `up`.
  const dir = scratch("registry");
  const path = join(dir, "workarounds.json");
  expect(workaroundsDue("0.52.1", () => readRegistry(path))).toContain("not checked");
  for (const text of ["{ <<<<<<<", "{}", "null"]) {
    write(path, text);
    expect(workaroundsDue("0.52.1", () => readRegistry(path))).toContain("not checked");
  }
});

describe("one verification at a time", () => {
  const held = state({ name: SHARED, expiresAt: new Date(5000).toISOString() });

  test("locks a thread and checkout through cleanup, and only up can recover expiry", () => {
    for (const command of ["up", "sync", "release"] as const) {
      expect(() => assertReservation(held, "thr_a", "/repo", command, 1000)).not.toThrow();
      expect(() => assertReservation(held, "thr_b", "/repo", command, 1000)).toThrow("thr_a");
      expect(() => assertReservation(held, "thr_a", "/other", command, 1000)).toThrow("/repo");
    }
    expect(() => assertReservation(held, "thr_a", "/repo", "sync", 5000)).toThrow("up");
    expect(() => assertReservation(held, "thr_b", "/other", "up", 5000)).not.toThrow();
    expect(() => assertReservation(held, "", "/other", "up", 5000)).toThrow("BB_THREAD_ID");
    expect(() => assertReservation({ ...held, owner: null }, "thr_b", "/other", "sync")).toThrow(
      "up",
    );
  });

  test.skipIf(process.platform !== "linux")(
    "two simultaneous transfers cannot both start, even before an owner is recorded",
    async () => {
      const dir = scratch("handoff");
      const attempt = () => withTransferLock(dir, async () => "entered");
      await withTransferLock(dir, async () => {
        await expect(attempt()).rejects.toThrow("busy");
      });
      await expect(attempt()).resolves.toBe("entered");
      await expect(
        withTransferLock(dir, async () => {
          throw new Error("failed sync");
        }),
      ).rejects.toThrow("failed sync");
      await expect(attempt()).resolves.toBe("entered");
    },
  );

  test.skipIf(!systemdUserAvailable())(
    "another thread cannot sync or release, and release retains server data",
    () => {
      const root = scratch("shared");
      const owned = dirs(SHARED, root);
      const busy = {
        ...held,
        layout: LAYOUT,
        checkout: process.cwd(),
        expiresAt: new Date(Date.now() + 60000).toISOString(),
      };
      write(owned.state, JSON.stringify(busy));
      write(join(owned.data, "keep"), "data");
      const call = (command: string, thread: string) =>
        spawnSync("bun", [join(import.meta.dirname, "test-instance.ts"), command], {
          env: { ...process.env, BB_TEST_INSTANCE_ROOT: root, BB_THREAD_ID: thread },
          encoding: "utf8",
        });
      for (const command of ["up", "sync", "release"]) {
        const result = call(command, "thr_b");
        expect(result.status).toBe(1);
        expect(result.stderr).toContain("reserved by thr_a");
        expect(JSON.parse(readFileSync(owned.state, "utf8"))).toEqual(busy);
      }
      expect(call("release", "thr_a").status).toBe(0);
      expect(call("release", "thr_a").status).toBe(0);
      expect(JSON.parse(readFileSync(owned.state, "utf8"))).toEqual({
        ...busy,
        owner: null,
        expiresAt: null,
      });
      expect(readFileSync(join(owned.data, "keep"), "utf8")).toBe("data");
    },
  );
});

describe("isolation from the user's environment", () => {
  const base = {
    PATH: "/usr/bin",
    LANG: "en_US.UTF-8",
    HOME: "/home/u",
    XDG_CONFIG_HOME: "/home/u/.config",
    TMPDIR: "/home/u/.tmp",
    npm_config_cache: "/home/u/.npm",
    CODEX_HOME: "/home/u/.codex",
    CLAUDE_CONFIG_DIR: "/home/u/.claude",
    ANTHROPIC_API_KEY: "sk-test",
    GH_TOKEN: "gh-test",
    BB_THREAD_ID: "thr_live",
    BB_SERVER_URL: "http://127.0.0.1:38886",
    BB_ACCOUNT_POOL_PARENT_TOKEN: "t",
    BB_TEST_TMP_ROOT: "/tmp/bbt",
    BB_SKIP_ONBOARDING: "1",
  };

  test("a child keeps only allowlisted caller variables: no provider dirs, credentials or live routing", () => {
    const home = "/i/home";
    expect(childEnv(home, base)).toEqual({
      PATH: "/usr/bin",
      LANG: "en_US.UTF-8",
      BB_TEST_TMP_ROOT: "/tmp/bbt",
      BB_SKIP_ONBOARDING: "1",
      HOME: home,
      XDG_CONFIG_HOME: `${home}/.config`,
      XDG_DATA_HOME: `${home}/.local/share`,
      XDG_CACHE_HOME: `${home}/.cache`,
      XDG_STATE_HOME: `${home}/.local/state`,
      TMPDIR: `${home}/tmp`,
      npm_config_cache: `${home}/.npm`,
      BUN_INSTALL_CACHE_DIR: `${home}/.bun/install/cache`,
    });
  });

  test("only server gh can use the active GitHub login, fetched afresh without consuming stdin", () => {
    const root = scratch("github");
    const home = join(root, "test home");
    const gh = join(root, "bin", "gh");
    const config = join(root, "host's config");
    write(
      gh,
      [
        "#!/bin/sh",
        'if [ "$*" = "auth token --hostname github.com" ]; then',
        '  [ "$DBUS_SESSION_BUS_ADDRESS" = fake-bus ] || exit 1',
        '  cat "$GH_CONFIG_DIR/login"; exit $?',
        "fi",
        '[ -z "$DBUS_SESSION_BUS_ADDRESS$GH_CONFIG_DIR" ] || exit 2',
        '[ "$GH_TOKEN" = "$2" ] || exit 3',
        "cat",
      ].join("\n"),
    );
    chmodSync(gh, 0o755);
    const host = {
      ...base,
      GH_CONFIG_DIR: config,
      DBUS_SESSION_BUS_ADDRESS: "fake-bus",
      PATH: `${root}/bin:/usr/bin`,
    };
    const env = serverEnv(home, host);
    expect(childEnv(home, host).PATH).toBe(host.PATH);
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.GH_CONFIG_DIR).toBeUndefined();
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
    for (const login of ["first", "second"]) {
      write(join(config, "login"), login);
      const result = spawnSync("gh", ["api", login], { env, input: "query", encoding: "utf8" });
      expect([result.status, result.stdout, result.stderr]).toEqual([0, "query", ""]);
    }
    write(join(config, "login"), "");
    expect(spawnSync("gh", ["api", ""], { env }).status).not.toBe(0);
  });
});

describe("writes stay inside the instance", () => {
  test("a layout whose src, data or home is a link elsewhere is refused", () => {
    for (const sub of ["src", "data", "home"]) {
      const root = scratch("root");
      const outside = scratch("outside");
      mkdirSync(join(root, "thr_a"));
      symlinkSync(outside, join(root, "thr_a", sub));
      expect(() => assertOwnedLayout("thr_a", root)).toThrow("refusing");
    }
  });

  test("a workspace dir or @bb-plugins link from the checkout that leads outside the copy is refused", () => {
    const src = scratch("src");
    mkdirSync(join(src, "packages", "ui"), { recursive: true });
    mkdirSync(join(src, "plugins", "a", "node_modules", "@bb-plugins"), { recursive: true });
    symlinkSync(
      join(src, "packages", "ui"),
      join(src, "plugins", "a", "node_modules", "@bb-plugins", "ui"),
    );
    expect(() => assertWorkspaceInside(src)).not.toThrow();

    const linkedPlugin = scratch("src");
    mkdirSync(join(linkedPlugin, "plugins"), { recursive: true });
    symlinkSync(scratch("other-worktree"), join(linkedPlugin, "plugins", "b"));
    expect(() => assertWorkspaceInside(linkedPlugin)).toThrow("plugins/b resolves to");

    const linkedUi = scratch("src");
    mkdirSync(join(linkedUi, "plugins", "c", "node_modules", "@bb-plugins"), { recursive: true });
    symlinkSync(
      scratch("other-ui"),
      join(linkedUi, "plugins", "c", "node_modules", "@bb-plugins", "ui"),
    );
    expect(() => assertWorkspaceInside(linkedUi)).toThrow("@bb-plugins/ui resolves to");
  });

  // A user bus nobody answers on: systemctl --user fails as on a host without one.
});

describe("source copy content", () => {
  test(".env files stay out at every depth, and ones copied earlier are removed", () => {
    const checkout = scratch("checkout");
    const src = join(scratch("inst"), "src");
    write(join(checkout, "keep.ts"), "keep");
    write(join(checkout, ".env"), "SECRET=1");
    write(join(checkout, "plugins", "a", ".env.local"), "SECRET=2");
    write(join(src, ".env"), "OLD=1");
    write(join(src, "plugins", "b", ".env.production"), "OLD=2");
    syncSource(src, checkout);
    expect(existsSync(join(src, "keep.ts"))).toBe(true);
    expect(existsSync(join(src, ".env"))).toBe(false);
    expect(existsSync(join(src, "plugins", "a", ".env.local"))).toBe(false);
    expect(existsSync(join(src, "plugins", "b", ".env.production"))).toBe(false);
  });
});
