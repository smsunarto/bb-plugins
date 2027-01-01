import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EVERYTHING,
  applyPluginAction,
  composerInUse,
  drawsUi,
  LAYOUT,
  SHARED,
  assertReservation,
  serverEnv,
  withTransferLock,
  assertInstallSource,
  assertOwnedLayout,
  assertWorkspaceInside,
  assertSeparate,
  changedPaths,
  childEnv,
  copyRuntimePackage,
  dirs,
  legacyNotice,
  needsInstall,
  readPending,
  refuseReuse,
  startUnit,
  stopUnit,
  syncSource,
  systemdUserAvailable,
  unitActive,
  unitName,
  writePending,
  defaultsToRealPath,
  formatShortcut,
  isLiveRead,
  isPortable,
  parseArgs,
  planPluginConfig,
  planPlugins,
  planSettings,
  planUi,
  portCandidates,
  touchedPluginDirs,
  type Plugin,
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
const plugin = (id: string, over: Partial<Plugin> = {}): Plugin => ({
  id,
  enabled: true,
  version: "1.0.0",
  source: `builtin:${id}`,
  rootDir: `/app/${id}`,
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

describe("source copy", () => {
  test("reports added, changed and deleted files, not directories or untouched files", () => {
    const itemized = [
      ">f+++++++++ plugins/monokai/app/new.ts",
      ">f.st...... plugins/gtd-sidebar/app.tsx",
      "*deleting   plugins/usage-bar/old.ts",
      "cd+++++++++ plugins/monokai/app/",
      ".d..t...... plugins/monokai/",
      ".f...p..... packages/ui/src/button.tsx",
    ].join("\n");
    expect(changedPaths(itemized)).toEqual([
      "plugins/monokai/app/new.ts",
      "plugins/gtd-sidebar/app.tsx",
      "*",
      "plugins/usage-bar/old.ts",
    ]);
  });

  test("a change outside known workspaces touches every plugin", () => {
    expect([...touchedPluginDirs(["README.md"], [])]).toEqual(["*"]);
  });
});

describe("plugins", () => {
  const live = [
    plugin("navigation"),
    plugin("github"),
    plugin("monokai", { source: "path:/repo/plugins/monokai", rootDir: "/repo/plugins/monokai" }),
    plugin("dotfiles", {
      source: "path:/repo/plugins/dotfiles",
      rootDir: "/repo/plugins/dotfiles",
    }),
    plugin("elsewhere", { source: "path:/other/x", rootDir: "/other/x" }),
    plugin("drafts", { enabled: false }),
  ];
  const isolated = new Map([["dotfiles", "its repoPath setting defaults to a real path"]]);

  test("a fresh server gets live's plugins from the copy, and nothing live has off", () => {
    const test = [plugin("navigation"), plugin("drafts"), plugin("thread-list")];
    const plan = planPlugins({ live, test, checkout: "/repo", src: "/t/src", isolated });
    expect(plan.actions).toEqual([
      { kind: "install", id: "github", path: "builtin:github" },
      { kind: "install", id: "monokai", path: "/t/src/plugins/monokai" },
      { kind: "disable", id: "drafts", mayStay: true },
      { kind: "disable", id: "thread-list", mayStay: true },
    ]);
    expect(plan.exceptions).toEqual([
      "plugin dotfiles: not installed, its repoPath setting defaults to a real path",
      "plugin elsewhere: live loads it from /other/x, outside this checkout; not installed",
    ]);
  });

  test("a mirrored server needs no action", () => {
    const test = [
      plugin("navigation"),
      plugin("github"),
      plugin("monokai", {
        source: "path:/t/src/plugins/monokai",
        rootDir: "/t/src/plugins/monokai",
      }),
      plugin("dotfiles", {
        enabled: false,
        source: "path:/t/src/plugins/dotfiles",
        rootDir: "/t/src/plugins/dotfiles",
      }),
      plugin("drafts", { enabled: false }),
    ];
    expect(planPlugins({ live, test, checkout: "/repo", src: "/t/src", isolated }).actions).toEqual(
      [],
    );
  });

  test("from a linked worktree, live's plugins in another checkout come from this copy", () => {
    const fromMain = [
      plugin("monokai", {
        source: "path:/main/plugins/monokai",
        rootDir: "/main/plugins/monokai",
      }),
      plugin("only-on-main", {
        source: "path:/main/plugins/only-on-main",
        rootDir: "/main/plugins/only-on-main",
      }),
      plugin("elsewhere", { source: "path:/other/x", rootDir: "/other/x" }),
    ];
    const plan = planPlugins({
      live: fromMain,
      test: [],
      checkout: "/wt",
      src: "/t/src",
      isolated: new Map(),
      siblings: ["/main"],
      has: (rel) => rel !== "plugins/only-on-main",
    });
    expect(plan.actions).toEqual([
      { kind: "install", id: "monokai", path: "/t/src/plugins/monokai" },
    ]);
    expect(plan.exceptions).toEqual([
      "plugin only-on-main: live loads it from /main/plugins/only-on-main, which this checkout lacks; not installed",
      "plugin elsewhere: live loads it from /other/x, outside this checkout; not installed",
    ]);
  });

  test("a sibling whose name only shares a prefix is not this repository", () => {
    const plan = planPlugins({
      live: [plugin("x", { source: "path:/main-2/plugins/x", rootDir: "/main-2/plugins/x" })],
      test: [],
      checkout: "/wt",
      src: "/t/src",
      isolated: new Map(),
      siblings: ["/main"],
    });
    expect(plan.actions).toEqual([]);
  });

  test("an isolated plugin someone installed by hand is kept disabled, never installed by sync", () => {
    const handInstalled = plugin("dotfiles", {
      source: "path:/t/src/plugins/dotfiles",
      rootDir: "/t/src/plugins/dotfiles",
    });
    const input = { live, checkout: "/repo", src: "/t/src", isolated };
    const enabled = planPlugins({ ...input, test: [handInstalled] }).actions;
    expect(enabled.filter((action) => action.id === "dotfiles")).toEqual([
      { kind: "disable", id: "dotfiles" },
    ]);
    const disabled = planPlugins({
      ...input,
      test: [{ ...handInstalled, enabled: false }],
    }).actions;
    expect(disabled.filter((action) => action.id === "dotfiles")).toEqual([]);
  });

  test("an isolated plugin is disabled by its id, whatever source it was installed from", () => {
    const outsideLive = [
      plugin("dotfiles", { source: "path:/other/dotfiles", rootDir: "/other/dotfiles" }),
    ];
    for (const source of [
      "npm:@x/dotfiles@1.0.0",
      "git:https://example.com/d.git",
      "path:/elsewhere/d",
    ]) {
      const installed = plugin("dotfiles", { source, rootDir: "/x" });
      for (const liveList of [live, outsideLive]) {
        const plan = planPlugins({
          live: liveList,
          test: [installed],
          checkout: "/repo",
          src: "/t/src",
          isolated,
        });
        expect(plan.actions).toContainEqual({ kind: "disable", id: "dotfiles" });
        expect(
          plan.actions.some((action) => action.kind === "install" && action.id === "dotfiles"),
        ).toBe(false);
      }
    }
  });

  const reason = "bb needs its composer, so this plugin can't be turned off.";
  const refusal = {
    ok: false,
    error: reason,
    plugin: { id: "bb--composer", provenance: "builtin" },
  };
  const mayStay = { kind: "disable", id: "bb--composer", mayStay: true } as const;
  /** Apply one action against a bb that gives `body` with exit 1, and `schema` as the plugin's settings. */
  const failing = (
    action: Parameters<typeof applyPluginAction>[0],
    body: unknown,
    schema: object = {},
  ) => {
    const report = { applied: [], failed: [], exceptions: [] };
    const bb = (args: string[]) =>
      args[1] === "config"
        ? { ok: true, stdout: JSON.stringify({ schema }) }
        : { ok: false, stdout: typeof body === "string" ? body : JSON.stringify(body) };
    expect(applyPluginAction(action, bb, report)).toBe(false);
    return report;
  };

  test("a built-in bb refuses to turn off is an exception with bb's reason, not a failure", () => {
    const off = plugin("bb--composer", { enabled: false });
    const plan = planPlugins({
      live: [off],
      test: [{ ...off, enabled: true }],
      checkout: "/repo",
      src: "/t/src",
      isolated: new Map(),
    });
    expect(plan.actions).toEqual([mayStay]);
    expect(failing(plan.actions[0]!, refusal)).toEqual({
      applied: [],
      failed: [],
      exceptions: [`plugin bb--composer: on in test, off on live; ${reason}`],
    });
  });

  test("a built-in that turns off is an applied change", () => {
    const report = { applied: [], failed: [], exceptions: [] };
    expect(applyPluginAction(mayStay, () => ({ ok: true, stdout: "{}" }), report)).toBe(true);
    expect(report).toEqual({ applied: ["disable bb--composer"], failed: [], exceptions: [] });
  });

  test("every other plugin failure still blocks the reservation", () => {
    const { mayStay: _, ...mustGoOff } = mayStay;
    const from = (provenance: string) => ({
      ...refusal,
      plugin: { ...refusal.plugin, provenance },
    });
    const install = { kind: "install", id: "bb--composer", path: "builtin:composer" } as const;
    const path = { repoPath: { type: "string", default: "~/git/x" } };
    const cases: [string, ReturnType<typeof failing>][] = [
      ["install", failing(install, refusal)],
      ["enable", failing({ kind: "enable", id: "bb--composer" }, refusal)],
      ["disable", failing(mayStay, from("direct"))],
      ["disable", failing(mayStay, from("catalog"))],
      ["disable", failing(mayStay, { ...refusal, error: "database is locked" })],
      ["disable", failing(mayStay, { ...refusal, error: "It can't be turned off mid-write." })],
      ["disable", failing(mayStay, "fetch failed")],
      // The planner's isolated plugins, and a built-in that defaults to a real path.
      ["disable", failing(mustGoOff, refusal)],
      ["disable", failing(mayStay, refusal, path)],
    ];
    for (const [kind, report] of cases)
      expect(report).toEqual({ applied: [], failed: [`${kind} bb--composer`], exceptions: [] });
  });

  test("the composer in use is the exact pick, else the installed one, else bb's own", () => {
    const own = plugin("bb--composer");
    const t3 = plugin("t3-composer");
    const all = [own, t3, plugin("monokai")];
    expect(composerInUse(all, "bb--composer/composer")).toBe("bb--composer/composer");
    // Automatic, a stale key, a bare plugin id, another plugin's key, and no value.
    for (const pick of [
      "__automatic__",
      "bb--composer/retired",
      "bb--composer",
      "monokai/theme",
      undefined,
    ])
      expect(composerInUse(all, pick)).toBe("t3-composer/composer");
    expect(composerInUse([t3], "bb--composer/composer")).toBe("t3-composer/composer");
    expect(composerInUse([own], "__automatic__")).toBe("bb--composer/composer");
    expect(composerInUse([], "__automatic__")).toBeNull();
  });

  test("a running plugin whose frontend bb skips does not count as the composer", () => {
    const own = plugin("bb--composer", {
      status: "running",
      app: { bundle: { compatible: true } },
    });
    const t3 = (over: Partial<Plugin>) =>
      plugin("t3-composer", { ...own, id: "t3-composer", ...over });
    const drawn = (over: Partial<Plugin>) =>
      composerInUse([own, t3(over)].filter(drawsUi), "__automatic__");
    expect(drawn({})).toBe("t3-composer/composer");
    for (const over of [
      { app: { bundle: null } },
      { app: { bundle: { compatible: false } } },
      { status: "error" },
      { enabled: false },
    ])
      expect(drawn(over)).toBe("bb--composer/composer");
  });

  test("a setting that defaults to a path marks its plugin for isolation", () => {
    expect(defaultsToRealPath({ repoPath: { type: "string", default: "~/git/dotfiles" } })).toBe(
      "repoPath",
    );
    expect(
      defaultsToRealPath({ ghPath: { type: "string", default: "gh" }, on: { default: true } }),
    ).toBeNull();
  });
});

describe("settings", () => {
  test("paths, URLs and live ids are not portable", () => {
    for (const value of [
      "~/git/dotfiles",
      "/srv/x",
      "https://scott.getbb.app",
      "host_9ducen3qcx",
      ["project:proj_dhxdkz286e"],
    ]) {
      expect(isPortable(value)).toBe(false);
    }
    for (const value of [
      true,
      7,
      "SF Pro",
      "navigation/rail",
      ["builtin:mobile", "plugin:connect/remote-access"],
      null,
    ]) {
      expect(isPortable(value)).toBe(true);
    }
  });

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

  test("copies portable differences and never the instance's own identity", () => {
    const live = settings(
      {
        providerOrder: ["claude-code", "codex"],
        machineServerUrl: "https://x",
        telemetryEnabled: true,
        confirmThreadArchive: false,
      },
      {
        experiments: { timelinePush: true },
        keybindingOverrides: [
          { command: "panel.toggle", shortcut: { key: "b", mod: true, shift: true } },
        ],
        appearance: { themeId: "plugin:monokai:bb-monokai" },
      },
    );
    const test = settings(
      {
        providerOrder: ["codex"],
        machineServerUrl: null,
        telemetryEnabled: true,
        confirmThreadArchive: true,
        onboardingCompletedAt: "x",
      },
      { keybindingOverrides: [{ command: "old.command", shortcut: null }] },
    );
    const plan = planSettings(live, test);
    expect(plan.writes.map((write) => write.args)).toEqual([
      ["settings", "general", "providerOrder", '["claude-code","codex"]'],
      ["settings", "general", "confirmThreadArchive", "false"],
      ["settings", "general", "telemetryEnabled", "false"],
      ["settings", "experiment", "timelinePush", "true"],
      ["settings", "keyboard", "reset", "old.command"],
      ["settings", "keyboard", "set", "panel.toggle", "Mod+Shift+b"],
      ["theme", "set", "plugin:monokai:bb-monokai"],
    ]);
    expect(plan.exceptions).toEqual(["setting general.telemetryEnabled: off in test"]);
    expect(formatShortcut(null)).toBe("disabled");
  });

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

  test("ui preferences that name live projects stay behind", () => {
    const plan = planUi(
      {
        "sidebar.navigationProvider": { value: "navigation/rail" },
        "sidebar.sectionOrder": { value: ["pinned", "project:proj_dhxdkz286e"] },
      },
      { "sidebar.navigationProvider": { value: "nav-rail/rail" } },
    );
    expect(plan.writes.map((write) => write.args)).toEqual([
      ["settings", "ui", "set", "sidebar.navigationProvider", "navigation/rail"],
    ]);
    expect(plan.exceptions).toEqual([
      "ui sidebar.sectionOrder: names live projects or hosts; not copied",
    ]);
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

describe("arguments and ports", () => {
  test("the same name gets the same first ports; a retry moves on", () => {
    expect(portCandidates("thr_a", 0)).toEqual(portCandidates("thr_a", 0));
    expect(portCandidates("thr_a", 1)).not.toEqual(portCandidates("thr_a", 0));
    const { serverPort, daemonPort } = portCandidates("thr_a", 0);
    expect(serverPort).toBeGreaterThanOrEqual(40000);
    expect(daemonPort).toBe(serverPort + 1);
  });

  test("every launch targets one shared instance, which a stale down command cannot delete", () => {
    expect(parseArgs(["up"])).toEqual({ command: "up", name: "shared", hours: 1 });
    expect(parseArgs(["sync", "--hours", "2"])).toMatchObject({ name: "shared", hours: 2 });
    expect(parseArgs(["release"]).name).toBe("shared");
    expect(() => parseArgs(["up", "--name", "probe"])).toThrow("shared");
    expect(() => parseArgs(["down"])).toThrow("release");
    expect(() => parseArgs(["sync", "--hours", "0"])).toThrow("--hours");
    expect(() => parseArgs(["nuke"])).toThrow("usage");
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

  test("the caller's proxies never cross; BB_TEST_PROXY without user info becomes the proxy", () => {
    const proxied = {
      PATH: "/usr/bin",
      HTTPS_PROXY: "http://user:secret@proxy:3128",
      http_proxy: "proxy:3128",
      ALL_PROXY: "user:secret@proxy:1080",
      NO_PROXY: "localhost",
    };
    expect(Object.keys(childEnv("/i/home", proxied)).filter((key) => /proxy/i.test(key))).toEqual(
      [],
    );
    const env = childEnv("/i/home", { ...proxied, BB_TEST_PROXY: "http://127.0.0.1:3128" });
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:3128");
    expect(env.http_proxy).toBe("http://127.0.0.1:3128");
    expect(env.ALL_PROXY).toBeUndefined();
    for (const value of ["http://u:p@127.0.0.1:3128", "u:p@127.0.0.1:3128"]) {
      expect(() => childEnv("/i/home", { BB_TEST_PROXY: value })).toThrow("user info");
    }
  });

  test("a child resolves its home, and so a provider's ~/.pi or ~/.omp, inside the instance", () => {
    const home = scratch("home");
    const child = spawnSync(process.execPath, ["-e", "console.log(require('node:os').homedir())"], {
      env: childEnv(home, { ...base, PATH: process.env.PATH }),
      encoding: "utf8",
    });
    expect(child.stdout.trim()).toBe(home);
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

  test("an instance directory that is itself a link is refused; a plain one passes", () => {
    const root = scratch("root");
    symlinkSync(scratch("outside"), join(root, "thr_a"));
    expect(() => assertOwnedLayout("thr_a", root)).toThrow("refusing");
    mkdirSync(join(root, "thr_b", "src"), { recursive: true });
    expect(() => assertOwnedLayout("thr_b", root)).not.toThrow();
    expect(() => assertOwnedLayout("thr_missing", root)).not.toThrow();
  });

  test("a local plugin source must resolve inside the copy; managed sources have no path", () => {
    const src = scratch("src");
    mkdirSync(join(src, "plugins"), { recursive: true });
    symlinkSync(scratch("outside"), join(src, "plugins", "x"));
    expect(() => assertInstallSource(src, join(src, "plugins", "x"))).toThrow("outside");
    expect(() => assertInstallSource(src, join(src, "plugins", "y"))).not.toThrow();
    for (const managed of [
      "npm:@scope/plugin@1.2.3",
      "git:https://example.com/p.git@v1",
      "builtin:github",
    ]) {
      expect(() => assertInstallSource(src, managed)).not.toThrow();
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

  const bus = systemdUserAvailable();
  // A user bus nobody answers on: systemctl --user fails as on a host without one.
  const noBus = {
    XDG_RUNTIME_DIR: "/nonexistent",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/nonexistent",
  };
  const instance = (layout: number | undefined) => {
    const root = scratch("root");
    const owned = dirs("thr_old", root);
    mkdirSync(owned.data, { recursive: true });
    writeFileSync(join(owned.data, "keep"), "data");
    const recorded = state({
      name: "thr_old",
      version: "0.0.1",
      live: { serverUrl: "http://127.0.0.1:1", dataDir: scratch("live") },
    });
    writeFileSync(owned.state, JSON.stringify({ ...recorded, layout }));
    return { root, owned };
  };
  const down = (root: string, extra: Record<string, string> = {}) =>
    spawnSync("bun", [join(import.meta.dirname, "test-instance.ts"), "down", "--name", "thr_old"], {
      env: { ...process.env, BB_TEST_INSTANCE_ROOT: root, ...extra },
      encoding: "utf8",
    });

  test.skipIf(!bus)("down removes a stopped instance whose bb package was pruned", () => {
    const { root, owned } = instance(LAYOUT);
    const result = down(root);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(existsSync(owned.dir)).toBe(false);
  });

  test("down keeps the data when systemd cannot be reached", () => {
    const { root, owned } = instance(LAYOUT);
    const result = down(root, noBus);
    expect(result.status).toBe(1);
    // Off Linux the platform guard answers first; both keep the data.
    expect(result.stderr).toContain(
      process.platform === "linux" ? "systemd user manager" : "Linux only",
    );
    expect(readFileSync(join(owned.data, "keep"), "utf8")).toBe("data");
  });

  test("stopping a unit refuses when systemd does not answer", () => {
    const saved = {
      XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
      DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS,
    };
    Object.assign(process.env, noBus);
    try {
      expect(() => stopUnit("bb-test-anything-00000000.service")).toThrow("refusing to delete");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("down keeps every older layout, the unhashed layout 4 included, and only says where it is", () => {
    for (const layout of [undefined, 3, 4]) {
      const { root, owned } = instance(layout);
      const result = down(root);
      expect(result.status).toBe(1);
      if (bus) expect(result.stderr).toContain(legacyNotice("thr_old", root));
      expect(result.stderr).not.toMatch(/kill|environ|pgrep/);
      expect(readFileSync(join(owned.data, "keep"), "utf8")).toBe("data");
    }
  });

  test("gc keeps every older layout even when its owner is archived", () => {
    // A stand-in for live bb: every thread reads as archived.
    const bin = scratch("bin");
    const fake = join(bin, "bb");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        'case "$*" in',
        `  "settings show --json") echo '{"dataDir":"${scratch("live")}","hostDaemonPort":1}' ;;`,
        '  "--version") echo 0.0.1 ;;',
        `  "thread show"*) echo '{"thread":{"archivedAt":1}}' ;;`,
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
      { mode: 0o755 },
    );
    for (const layout of [undefined, 3, 4]) {
      const { root, owned } = instance(layout);
      const result = spawnSync("bun", [join(import.meta.dirname, "test-instance.ts"), "gc"], {
        env: { ...process.env, BB_TEST_INSTANCE_ROOT: root, PATH: `${bin}:${process.env.PATH}` },
        encoding: "utf8",
      });
      // gc skips it outright; it never reaches stop(), which would also refuse.
      if (bus) expect([result.status, result.stdout]).toEqual([0, ""]);
      expect(readFileSync(join(owned.data, "keep"), "utf8")).toBe("data");
    }
  });

  test("two roots with the same instance name get different units", () => {
    const [a, b] = [scratch("root"), scratch("root")];
    expect(unitName("thr_a", a)).toMatch(/^bb-test-thr_a-[0-9a-f]{8}\.service$/);
    expect(unitName("thr_a", a)).toBe(unitName("thr_a", a));
    expect(unitName("thr_a", a)).not.toBe(unitName("thr_a", b));
  });
});

describe("source copy content", () => {
  test("current and legacy task caches never trigger a reload in the test mirror", () => {
    const checkout = scratch("checkout");
    const src = scratch("mirror");
    write(join(checkout, "vite.config.ts"), "export default {}");
    syncSource(src, checkout);
    write(join(checkout, ".vite-plus/cache/runReport.json"), "{}");
    write(join(checkout, "plugins/a/.vite-plus/cache/log"), "unused");
    write(join(checkout, ".moon/cache/states/workspaceGraph.json"), "{}");
    expect(syncSource(src, checkout)).toEqual([]);
    expect(existsSync(join(src, ".vite-plus"))).toBe(false);
    expect(existsSync(join(src, ".moon"))).toBe(false);
  });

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

  test("only runtime files of external plugins are mirrored, with a local API and no install scripts", () => {
    const source = scratch("external");
    const dest = scratch("mirror");
    write(
      join(source, "package.json"),
      JSON.stringify({
        name: "game",
        scripts: { postinstall: "never" },
        dependencies: { "@argus-labs/game-studio-api": "workspace:*" },
        devDependencies: { "@get-bb/plugin-sdk": "1.0.0", other: "workspace:*" },
      }),
    );
    for (const path of [
      "src/app.ts",
      "src/.env.local",
      ".npmrc",
      "assets/logo.svg",
      "node_modules/private",
      "dist/app.js",
    ])
      write(join(source, path), "content");
    symlinkSync(join(source, ".npmrc"), join(source, "src/linked"));
    expect(copyRuntimePackage(source, dest, true)).toBe(true);
    expect(JSON.parse(readFileSync(join(dest, "package.json"), "utf8"))).toEqual({
      name: "game",
      dependencies: { "@argus-labs/game-studio-api": "file:./api", "@get-bb/plugin-sdk": "1.0.0" },
    });
    expect(readdirSync(dest).sort()).toEqual(["assets", "package.json", "src"]);
    expect(readdirSync(join(dest, "src"))).toEqual(["app.ts"]);
    expect(copyRuntimePackage(source, dest, true)).toBe(false);
    write(join(source, "src/app.ts"), "changed");
    expect(copyRuntimePackage(source, dest, true)).toBe(true);
    expect(readFileSync(join(dest, "src/app.ts"), "utf8")).toBe("changed");
  });

  test("switching checkouts reverts the previous crew's edits and removes their extra files", () => {
    const first = scratch("one");
    const second = scratch("two");
    const src = scratch("shared");
    write(join(first, "plugins/a/server.ts"), "first");
    write(join(first, "plugins/a/fixture.ts"), "test");
    write(join(second, "plugins/a/server.ts"), "other");
    syncSource(src, first);
    const changed = syncSource(src, second);
    expect(changed).toContain("plugins/a/server.ts");
    expect(changed).toContain("plugins/a/fixture.ts");
    expect(readdirSync(join(src, "plugins/a"))).toEqual(["server.ts"]);
    expect(readFileSync(join(src, "plugins/a/server.ts"), "utf8")).toBe("other");
    expect(syncSource(src, second)).toEqual([]);
  });

  test("an edit of the same length and mtime is still copied and reported", () => {
    const checkout = scratch("checkout");
    const src = join(scratch("inst"), "src");
    const file = join(checkout, "plugins", "a", "app.ts");
    write(file, "export const a = 1;");
    const time = new Date("2026-01-01T00:00:00Z");
    utimesSync(file, time, time);
    syncSource(src, checkout);
    writeFileSync(file, "export const a = 2;");
    utimesSync(file, time, time);
    expect(syncSource(src, checkout)).toEqual(["plugins/a/app.ts"]);
    expect(readFileSync(join(src, "plugins", "a", "app.ts"), "utf8")).toBe("export const a = 2;");
  });
});

describe("pending work", () => {
  test("pending paths survive until written empty, deduplicated", () => {
    const { pending } = dirs("thr_a", scratch("root"));
    mkdirSync(join(pending, ".."), { recursive: true });
    expect(readPending(pending)).toEqual([]);
    writePending(pending, ["plugins/b/x.ts", "plugins/a/y.ts", "plugins/b/x.ts"]);
    expect(readPending(pending)).toEqual(["plugins/a/y.ts", "plugins/b/x.ts"]);
    writePending(pending, []);
    expect(readPending(pending)).toEqual([]);
  });

  test("an unreadable journal means a full transfer; a write replaces it whole", () => {
    const { pending } = dirs("thr_a", scratch("root"));
    mkdirSync(join(pending, ".."), { recursive: true });
    writeFileSync(pending, '{"paths": ["plugins/a/x.ts", "plu');
    expect(readPending(pending)).toEqual([EVERYTHING]);
    writePending(pending, ["plugins/a/x.ts"]);
    expect(readPending(pending)).toEqual(["plugins/a/x.ts"]);
    expect(readdirSync(join(pending, ".."))).toEqual(["pending.json"]);
  });

  test("a transfer journaled but never finished rebuilds and reinstalls everything", () => {
    const { pending } = dirs("thr_a", scratch("root"));
    mkdirSync(join(pending, ".."), { recursive: true });
    // What `up` writes before the copy starts; a crash leaves it in place.
    writePending(pending, ["plugins/a/x.ts", EVERYTHING]);
    const carried = readPending(pending);
    expect(touchedPluginDirs(carried, []).has("*")).toBe(true);
    expect(needsInstall(true, carried)).toBe(true);
  });

  test("dependencies install until one run completes, and again when a manifest is pending", () => {
    expect(needsInstall(false, [])).toBe(true);
    expect(needsInstall(true, [])).toBe(false);
    expect(needsInstall(true, ["plugins/a/app.ts"])).toBe(false);
    expect(needsInstall(true, ["plugins/a/package.json"])).toBe(true);
    expect(needsInstall(true, ["bun.lock"])).toBe(true);
  });
});

describe("reusing an instance", () => {
  const current = { name: "thr_a", version: "0.51.0", layout: LAYOUT };
  const live = (over: Partial<{ version: string; running: boolean; canLaunch: boolean }>) => ({
    version: "0.51.0",
    running: true,
    canLaunch: false,
    ...over,
  });

  test("an instance of an older layout is refused by up and sync, running or not", () => {
    for (const canLaunch of [true, false]) {
      for (const running of [true, false]) {
        expect(
          refuseReuse({ ...current, layout: undefined }, live({ canLaunch, running })),
        ).toContain("keeps its data and stops nothing");
      }
    }
  });

  test("sync refuses a stopped instance or one at another bb version; up relaunches", () => {
    expect(refuseReuse(current, live({}))).toBeNull();
    expect(refuseReuse(current, live({ running: false }))).toContain("not running");
    expect(refuseReuse(current, live({ version: "0.52.0" }))).toBe(
      "test runs bb 0.51.0, live 0.52.0; run `up` to relaunch it",
    );
    expect(refuseReuse(current, live({ version: "0.52.0", canLaunch: true }))).toBeNull();
    expect(refuseReuse(current, live({ running: false, canLaunch: true }))).toBeNull();
  });
});

describe.skipIf(!systemdUserAvailable())("teardown", () => {
  const pidsIn = (unit: string) => {
    const cgroup = spawnSync(
      "systemctl",
      ["--user", "show", "-p", "ControlGroup", "--value", unit],
      {
        encoding: "utf8",
      },
    ).stdout.trim();
    const procs = `/sys/fs/cgroup${cgroup}/cgroup.procs`;
    return cgroup && existsSync(procs)
      ? readFileSync(procs, "utf8").split("\n").filter(Boolean)
      : [];
  };

  test("systemd passes ${HOME} in arguments and the environment through literally", () => {
    const home = scratch("home");
    const out = join(home, "out");
    const unit = `bb-test-expand-${process.pid}-${Date.now()}.service`;
    startUnit(
      unit,
      ["/bin/sh", "-c", 'printf "%s|%s" "$1" "$BB_TEST_X" > "$2"', "sh", "${HOME}/arg", out],
      {
        env: { PATH: process.env.PATH, HOME: home, BB_TEST_X: "${HOME}/env" },
        cwd: home,
        log: join(home, "log"),
        maxSeconds: 60,
      },
    );
    for (let i = 0; i < 100 && !existsSync(out); i++)
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    expect(readFileSync(out, "utf8")).toBe("${HOME}/arg|${HOME}/env");
  });

  // The unit's main process starts a provider-like child in its own session and
  // process group, ignoring TERM, then waits: the round-3 leak, made deterministic.
  test("stopping the unit stops a detached child that ignores TERM", () => {
    const home = scratch("home");
    const unit = `bb-test-teardown-${process.pid}-${Date.now()}.service`;
    const marker = join(home, "child.pid");
    const child = `process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`;
    startUnit(unit, ["/bin/sh", "-c", `setsid "$0" -e '${child}' & wait`, process.execPath], {
      env: { PATH: process.env.PATH, HOME: home },
      cwd: home,
      log: join(home, "log"),
      maxSeconds: 120,
      stopSeconds: 2,
    });
    try {
      for (let i = 0; i < 200 && !existsSync(marker); i++)
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      const pid = Number(readFileSync(marker, "utf8"));
      expect(pidsIn(unit)).toContain(String(pid));
      // stat after "comm) ": state ppid pgrp session. Its own group and session.
      const [, , pgrp, session] = readFileSync(`/proc/${pid}/stat`, "utf8")
        .split(") ")[1]!
        .split(" ");
      expect([pgrp, session]).toEqual([String(pid), String(pid)]);
      stopUnit(unit);
      expect(unitActive(unit)).toBe(false);
      expect(pidsIn(unit)).toEqual([]);
      expect(existsSync(`/proc/${pid}`)).toBe(false);
    } finally {
      spawnSync("systemctl", ["--user", "kill", "-s", "KILL", unit]);
      spawnSync("systemctl", ["--user", "stop", unit]);
    }
  }, 60_000);
});
