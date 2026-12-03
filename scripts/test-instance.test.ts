import { describe, expect, test } from "bun:test";
import {
  assertSeparate,
  changedPaths,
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
      { kind: "install", id: "dotfiles", path: "/t/src/plugins/dotfiles" },
      { kind: "disable", id: "dotfiles" },
      { kind: "disable", id: "drafts" },
      { kind: "disable", id: "thread-list" },
    ]);
    expect(plan.exceptions).toEqual([
      "plugin dotfiles: left disabled, its repoPath setting defaults to a real path",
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
