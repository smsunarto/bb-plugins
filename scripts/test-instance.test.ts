import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertNoEscapingLinks,
  assertOwnedLayout,
  assertResolvesInside,
  assertSeparate,
  changedPaths,
  cleanEnv,
  dirs,
  instanceEnv,
  needsInstall,
  readPending,
  reuseAction,
  syncSource,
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
} from "./test-instance";

const ROOT = "/home/u/.bb-test/instances";
const state = (over: Partial<State> = {}): State => ({
  name: "thr_a",
  owner: "thr_a",
  serverPort: 41000,
  daemonPort: 41001,
  pid: null,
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
      "plugins/usage-bar/old.ts",
    ]);
  });

  test("a change under packages touches every plugin", () => {
    expect([...touchedPluginDirs(["plugins/monokai/a.ts", "README.md"])]).toEqual([
      "plugins/monokai",
    ]);
    expect(touchedPluginDirs(["packages/ui/src/button.tsx"]).has("*")).toBe(true);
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
      { kind: "disable", id: "drafts" },
      { kind: "disable", id: "thread-list" },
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

  test("a name is required outside a thread", () => {
    const thread = process.env.BB_THREAD_ID;
    delete process.env.BB_THREAD_ID;
    try {
      expect(() => parseArgs(["up"])).toThrow("--name");
      expect(parseArgs(["up", "--name", "probe", "--hours", "2"])).toEqual({
        command: "up",
        name: "probe",
        hours: 2,
      });
      expect(parseArgs(["status"]).command).toBe("status");
      expect(() => parseArgs(["nuke"])).toThrow("usage");
    } finally {
      if (thread) process.env.BB_THREAD_ID = thread;
    }
  });
});

const scratch = (prefix: string) => mkdtempSync(join(tmpdir(), `test-instance-${prefix}-`));
const write = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
};

describe("isolation from the user's environment", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/home/u",
    XDG_CONFIG_HOME: "/home/u/.config",
    BB_THREAD_ID: "thr_live",
    BB_SERVER_URL: "http://127.0.0.1:38886",
    BB_ACCOUNT_POOL_PARENT_URL: "http://pool",
    BB_ACCOUNT_POOL_PARENT_TOKEN: "t",
    BB_TEST_TMP_ROOT: "/tmp/bbt",
    BB_SKIP_ONBOARDING: "1",
  };

  test("the thread's live variables drop; the pooled login and test opt-outs stay", () => {
    const env = cleanEnv({}, base);
    expect(env.BB_THREAD_ID).toBeUndefined();
    expect(env.BB_SERVER_URL).toBeUndefined();
    expect(env.BB_ACCOUNT_POOL_PARENT_URL).toBe("http://pool");
    expect(env.BB_TEST_TMP_ROOT).toBe("/tmp/bbt");
    expect(env.BB_SKIP_ONBOARDING).toBe("1");
  });

  test("the server and its children get HOME and XDG directories inside the instance", () => {
    const home = scratch("home");
    const env = instanceEnv(home, base);
    expect(env.HOME).toBe(home);
    for (const key of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"]) {
      expect(env[key]!.startsWith(`${home}/`)).toBe(true);
    }
    expect(env.BB_TEST_TMP_ROOT).toBe("/tmp/bbt");
    // A child resolves its home, and so a provider's ~/.pi or ~/.omp, from it.
    const child = spawnSync(process.execPath, ["-e", "console.log(require('node:os').homedir())"], {
      env: { ...env, PATH: process.env.PATH },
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
    const outside = scratch("outside");
    symlinkSync(outside, join(root, "thr_a"));
    expect(() => assertOwnedLayout("thr_a", root)).toThrow("refusing");
    mkdirSync(join(root, "thr_b", "src"), { recursive: true });
    expect(() => assertOwnedLayout("thr_b", root)).not.toThrow();
    expect(() => assertOwnedLayout("thr_missing", root)).not.toThrow();
  });

  test("a symlinked plugin directory into a sibling checkout is refused", () => {
    const src = scratch("src");
    const sibling = scratch("sibling");
    mkdirSync(join(src, "plugins"), { recursive: true });
    symlinkSync(sibling, join(src, "plugins", "linked"));
    expect(() => assertNoEscapingLinks(src)).toThrow("plugins/linked is a symlink");
  });

  test("links inside the copy and dangling links pass; a linked node_modules does not", () => {
    const src = scratch("src");
    write(join(src, "packages", "ui", "index.ts"), "");
    mkdirSync(join(src, "plugins", "a", "node_modules", "@bb-plugins"), { recursive: true });
    symlinkSync(join(src, "packages", "ui"), join(src, "plugins", "a", "ui-link"));
    symlinkSync(join(src, "nowhere"), join(src, "dangling"));
    expect(() => assertNoEscapingLinks(src)).not.toThrow();
    symlinkSync(scratch("deps"), join(src, "plugins", "b-node_modules"));
    expect(() => assertNoEscapingLinks(src)).toThrow("refusing");
    const second = scratch("src");
    mkdirSync(join(second, "plugins", "c"), { recursive: true });
    symlinkSync(join(second, "plugins", "c"), join(second, "node_modules"));
    expect(() => assertNoEscapingLinks(second)).toThrow("node_modules is a symlink");
  });

  test("a build target under a linked parent resolves outside and is refused", () => {
    const src = scratch("src");
    const outside = scratch("outside");
    mkdirSync(join(src, "plugins"), { recursive: true });
    symlinkSync(outside, join(src, "plugins", "x"));
    expect(() => assertResolvesInside(src, join(src, "plugins", "x", "dist"))).toThrow("outside");
    expect(() => assertResolvesInside(src, join(src, "plugins", "y", "dist"))).not.toThrow();
  });

  test("a copy that brings in an escaping link fails before anything installs", () => {
    const checkout = scratch("checkout");
    write(join(checkout, "plugins", "a", "index.ts"), "a");
    symlinkSync(scratch("sibling"), join(checkout, "plugins", "linked"));
    expect(() => syncSource(join(scratch("inst"), "src"), checkout)).toThrow("refusing");
  });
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

  test("dependencies install until one run completes, and again when a manifest is pending", () => {
    expect(needsInstall(false, [])).toBe(true);
    expect(needsInstall(true, [])).toBe(false);
    expect(needsInstall(true, ["plugins/a/app.ts"])).toBe(false);
    expect(needsInstall(true, ["plugins/a/package.json"])).toBe(true);
    expect(needsInstall(true, ["bun.lock"])).toBe(true);
  });
});

describe("reusing a running instance", () => {
  const current = { version: "0.51.0", launchEnv: 2 };
  test("a server at live's version, launched isolated, is kept", () => {
    expect(reuseAction(current, "0.51.0", true)).toEqual({ kind: "keep" });
  });
  test("a version mismatch relaunches on up and is reported by sync", () => {
    expect(reuseAction(current, "0.52.0", true)).toEqual({
      kind: "relaunch",
      reason: "test runs bb 0.51.0, live 0.52.0",
    });
    expect(reuseAction(current, "0.52.0", false).kind).toBe("report");
  });
  test("a server launched with the user's HOME is relaunched", () => {
    expect(reuseAction({ version: "0.51.0" }, "0.51.0", true)).toEqual({
      kind: "relaunch",
      reason: "launched with the user's HOME",
    });
  });
});
