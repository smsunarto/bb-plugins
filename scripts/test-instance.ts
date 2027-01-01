#!/usr/bin/env bun
/**
 * One dedicated Linux bb for plugin verification, kept in step with live.
 *
 *   bun scripts/test-instance.ts status   # owner, checkout, reservation expiry, server
 *   bun scripts/test-instance.ts up       # reserve for this BB thread and checkout, start if needed, sync
 *   bun scripts/test-instance.ts sync     # owner only, mirror changes and renew the reservation
 *   bun scripts/test-instance.ts release  # after cleanup, leave the shared server warm
 *
 * Everything lives in ~/.bb-test/instances/shared/ including data, src (a copy
 * of the owner's checkout), the bb CLI wrapper, state.json and parity.json.
 * A kernel lock serializes transfers. Ownership lasts across commands until
 * release or expiry (--hours, default one), including browser checks.
 *
 * Run it from the checkout under test. When that is a linked worktree and live
 * loads plugins from another checkout of this repository, the test server
 * loads the same plugin directories from this checkout's copy instead.
 *
 * `up` and `sync` are safe to repeat and to rerun after a crash: each step
 * reads what exists and applies only the difference. A stopped server resumes
 * on the next `up` with its existing settings and ports when available.
 *
 * Live is only ever read. Every write goes through `testBb`, which pins the
 * test server, drops the calling thread's BB_* variables, and refuses a target
 * that is live's.
 *
 * Threat model: the instance must not *accidentally* read or write the user's
 * real files and credentials. The server, its plugins, and the dependency
 * install get an environment built from an allowlist, with HOME, XDG, TMPDIR,
 * and package caches under `home`. Only the server's gh helper can request
 * the host's active github.com login. GitHub actions are real. No secret
 * goes in systemd arguments, the source copy, or the install environment.
 * Other credentials and provider directories stay separate;
 * the instance, `src`, and `data` roots and every local `path:` plugin source
 * must resolve inside the instance, and so must every copied workspace
 * directory and its @bb-plugins links before dependencies install; `.env` files
 * and the caller's proxy settings never cross (a test that needs a proxy names
 * one, without credentials, in BB_TEST_PROXY). The server runs as the transient
 * systemd user service `bb-test-<name>-<hash>` (the hash of the canonical
 * instance directory), so every process it starts, detached
 * ones included, lives in that unit's cgroup. Linux with a systemd user
 * manager only: on macOS the processes would share the login Keychain.
 * Links or files planted inside an instance directory on purpose are out of
 * scope: only this script writes there.
 *
 * Keep older layouts untouched. The shared server survives release and is
 * excluded from both `down` and `gc`. Copied changes are
 * journaled in `pending.json` before the copy and kept until dependencies
 * install and every changed plugin reloads, so a failed or interrupted run
 * leaves its work to the next one.
 *
 * What `sync` leaves different from live, and prints as exceptions:
 * - settings that hold a path, URL, or a live project/host/thread id, and
 *   provider-acp's custom agents;
 * - plugins whose settings default to a real path (such as a repository):
 *   bb cannot install a plugin disabled, so they are not installed; one
 *   installed by hand is kept disabled. Dotfiles uses a test-only path;
 * - built-in plugins bb refuses to turn off, such as its own composer; the
 *   composer in use must still be live's;
 * - a server at another bb version than live's: `up` relaunches it, `sync`
 *   stops and says so;
 * - secrets, schedules, projects, threads and plugin databases are never copied.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  closeSync,
  openSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  realpathSync,
  statSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { readRegistry, type Workaround } from "./workarounds";
import { affected, readWorkspaces, type Workspace } from "./workspace-dependencies";

// A crew on a pre-migration branch may run the shared launcher from its own repo root.
const launcherRepo = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");
const CHECKOUT = process.cwd();
const ROOT = process.env.BB_TEST_INSTANCE_ROOT ?? join(homedir(), ".bb-test", "instances");

export type State = {
  name: string;
  owner: string | null;
  serverPort: number;
  daemonPort: number;
  startedAt: string | null;
  expiresAt: string | null;
  version: string;
  checkout: string;
  live: { serverUrl: string; dataDir: string };
  /** LAYOUT of the script that made the instance. */
  layout?: number;
};

/**
 * Bump when the instance's layout or launch environment changes. An instance of
 * another layout is never reused, migrated, stopped, or deleted (see legacyNotice).
 */
export const LAYOUT = 6;
export const SHARED = "shared";

export type Plugin = {
  id: string;
  enabled: boolean;
  version: string;
  status?: string;
  /** `bundle` is null when the frontend did not build. */
  app?: { bundle: { compatible: boolean } | null };
  source: string;
  rootDir: string;
};
export type PluginAction =
  /** `path` is a directory in the source copy, or a `builtin:` source live uses. */
  | { kind: "install"; id: string; path: string }
  | { kind: "enable"; id: string }
  /** `mayStay`: live merely has it off, so bb may refuse. An isolated plugin must go off. */
  | { kind: "disable"; id: string; mayStay?: true };
export type SettingWrite = { args: string[]; label: string };
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export const dirs = (name: string, root = ROOT) => {
  const dir = join(root, name);
  return {
    dir,
    data: join(dir, "data"),
    src: join(dir, "src"),
    external: join(dir, "external"),
    /** HOME and XDG directories of the server, its providers, and its plugins. */
    home: join(dir, "home"),
    state: join(dir, "state.json"),
    /** Source paths copied but not yet installed and reloaded. */
    pending: join(dir, "pending.json"),
    /** Written once dependencies installed and postinstall succeeded. */
    depsOk: join(dir, "deps-ok"),
  };
};
const serverUrl = (state: State) => `http://127.0.0.1:${state.serverPort}`;

// ---------------------------------------------------------------- pure logic

/** Live calls this script may make. Anything else is a bug, not a request. */
const LIVE_READS = [
  /^--version$/,
  /^plugin list --json$/,
  /^settings show --json$/,
  /^settings ui list --json$/,
  /^plugin config [\w-]+ --json$/,
  /^thread show thr_\w+ --json$/,
];
export function isLiveRead(args: string[]): boolean {
  const command = args.join(" ");
  return LIVE_READS.some((allowed) => allowed.test(command));
}

/** Throws unless the instance is separate from live in every way a write could cross. */
export function assertSeparate(
  state: State,
  liveHostDaemonPort: number,
  { data, root } = { data: dirs(state.name).data, root: ROOT },
): void {
  const livePort = Number(new URL(state.live.serverUrl).port || 80);
  if (resolve(data) === resolve(state.live.dataDir))
    throw new Error("refusing: test data dir is live's");
  if (!resolve(data).startsWith(resolve(root) + sep))
    throw new Error(`refusing: ${data} is outside ${root}`);
  if (state.serverPort === livePort || state.daemonPort === liveHostDaemonPort) {
    throw new Error("refusing: test ports are live's");
  }
  if (state.serverPort === state.daemonPort)
    throw new Error("refusing: server and daemon share a port");
}

/**
 * Throws unless the instance directory and the roots it owns resolve to their
 * canonical place under `root`, so no write, sync, or teardown lands elsewhere.
 */
export function assertOwnedLayout(name: string, root = ROOT): void {
  const owned = dirs(name, root);
  if (!existsSync(owned.dir)) return;
  const canonical = join(realpathSync(root), name);
  for (const path of [owned.dir, owned.data, owned.src, owned.home, owned.external]) {
    if (!existsSync(path)) continue;
    const real = realpathSync(path);
    if (real !== (path === owned.dir ? canonical : join(canonical, basename(path)))) {
      throw new Error(`refusing: ${path} resolves to ${real}, outside the instance`);
    }
  }
}

/**
 * Throws if a copied workspace directory (plugins/*, packages/*) or one of its
 * node_modules/@bb-plugins links resolves outside the copy. A developer's link
 * to another worktree would otherwise let postinstall or a rebuild write there.
 */
export function assertWorkspaceInside(src: string): void {
  const root = realpathSync(src);
  const check = (path: string) => {
    if (!existsSync(path)) return;
    const real = realpathSync(path);
    if (inside(root, real) === null) {
      throw new Error(
        `refusing: ${path} resolves to ${real}, outside the copy; remove the link from the checkout`,
      );
    }
  };
  const scope = (dir: string) => {
    const deps = join(dir, "node_modules", "@bb-plugins");
    check(deps);
    if (existsSync(deps)) for (const dep of readdirSync(deps)) check(join(deps, dep));
  };
  scope(src);
  for (const group of ["plugins", "packages"]) {
    const dir = join(src, group);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      check(join(dir, name));
      scope(join(dir, name));
    }
  }
}

/**
 * Throws unless a local plugin source resolves inside `src`. Managed npm:, git:,
 * and builtin: sources have no path to check.
 */
export function assertInstallSource(src: string, source: string): void {
  if (!isAbsolute(source)) return;
  const real = existsSync(source) ? realpathSync(source) : resolve(source);
  if (inside(realpathSync(src), real) === null) {
    throw new Error(`refusing: plugin source ${source} resolves to ${real}, outside ${src}`);
  }
}

/** A stable first guess per name, so reruns reuse it and two names rarely meet. */
export function portCandidates(
  name: string,
  attempt: number,
): { serverPort: number; daemonPort: number } {
  let hash = 2166136261;
  for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619) >>> 0;
  const serverPort = 40000 + (((hash % 4000) + attempt * 7) % 4000) * 2;
  return { serverPort, daemonPort: serverPort + 1 };
}

/** rsync `--itemize-changes` lines for files that were added, changed, or deleted. */
export function changedPaths(itemized: string): string[] {
  const paths: string[] = [];
  for (const line of itemized.split("\n")) {
    const match = /^(\S+)\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const [, flags, path] = match;
    if (flags === "*deleting") paths.push(EVERYTHING, path!);
    else if (flags![0] !== "." && flags![1] !== "d") paths.push(path!);
  }
  return paths;
}

/** A pending entry for a transfer that did not finish: treat every path as changed. */
export const EVERYTHING = "*";

/** Runtime consumers only. Unknown changes invalidate every installed local plugin. */
export function touchedPluginDirs(paths: string[], workspaces: readonly Workspace[]): Set<string> {
  const scope = affected(paths, workspaces, "runtime");
  return scope === "all"
    ? new Set([EVERYTHING])
    : new Set(
        workspaces
          .filter((workspace) => workspace.dir.startsWith("plugins/") && scope.has(workspace.name))
          .map((workspace) => workspace.dir),
      );
}

/**
 * A setting value that means the same thing on another instance. Paths, URLs,
 * and ids of live resources do not: copied, they would bind test to live.
 */
export function isPortable(value: Json): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") {
    return !/^(~|\/|\.\.?\/)|^[a-z][a-z0-9+.-]*:\/\/|\b(proj|host|thr|env)_[a-z0-9]{6,}\b/.test(
      value,
    );
  }
  if (Array.isArray(value)) return value.every(isPortable);
  return Object.values(value).every(isPortable);
}

type ConfigField = { type?: string; secret?: boolean; default?: Json };
type ConfigSchema = Record<string, ConfigField>;

function isSecretField(field: ConfigField | undefined): boolean {
  return field?.type === "secret" || field?.secret === true;
}

/** A plugin whose settings default to a real path would act on that path the moment it is enabled. */
export function defaultsToRealPath(schema: ConfigSchema): string | null {
  for (const [key, field] of Object.entries(schema)) {
    if (typeof field.default === "string" && /^(~|\/)/.test(field.default)) return key;
  }
  return null;
}

type PluginPlanInput = {
  live: Plugin[];
  test: Plugin[];
  checkout: string;
  src: string;
  isolated: Map<string, string>;
  external?: Map<string, string>;
  /**
   * Other checkouts of this repository that live loads plugins from, such as
   * the main checkout when this one is a linked worktree. A plugin there is
   * installed from this checkout's copy of the same directory.
   */
  siblings?: string[];
  /** Whether this checkout has a directory, relative to its root. */
  has?: (rel: string) => boolean;
};

const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep)) ? rel : null;
};

/** Where the test server should load a live plugin from, or why it cannot. */
function testSource(plugin: Plugin, input: PluginPlanInput): { source: string } | { skip: string } {
  if (!plugin.source.startsWith("path:")) return { source: plugin.source };
  const external = input.external?.get(plugin.id);
  if (external) return { source: `path:${external}` };
  let rel = inside(input.checkout, plugin.rootDir);
  if (rel === null) {
    for (const sibling of input.siblings ?? []) {
      rel = inside(sibling, plugin.rootDir);
      if (rel !== null) break;
    }
    if (rel === null) {
      return { skip: `live loads it from ${plugin.rootDir}, outside this checkout; not installed` };
    }
    if (input.has && !input.has(rel)) {
      return {
        skip: `live loads it from ${plugin.rootDir}, which this checkout lacks; not installed`,
      };
    }
  }
  return { source: `path:${join(input.src, rel)}` };
}

/**
 * A plugin whose settings default to a real path. bb has no disabled install:
 * installing would run it against that path before it could be turned off. Leave
 * it out; one installed by hand, from any source, is kept disabled by its id.
 */
function planIsolated(
  id: string,
  reason: string,
  installed: Plugin | undefined,
  actions: PluginAction[],
  exceptions: string[],
): void {
  if (!installed) {
    exceptions.push(`plugin ${id}: not installed, ${reason}`);
    return;
  }
  exceptions.push(`plugin ${id}: left disabled, ${reason}`);
  if (installed.enabled) actions.push({ kind: "disable", id });
}

export function planPlugins(input: PluginPlanInput): {
  actions: PluginAction[];
  exceptions: string[];
} {
  const actions: PluginAction[] = [];
  const exceptions: string[] = [];
  const test = new Map(input.test.map((plugin) => [plugin.id, plugin]));
  const wanted = new Set<string>();
  for (const plugin of input.live.filter((entry) => entry.enabled)) {
    const current = test.get(plugin.id);
    const reason = input.isolated.get(plugin.id);
    if (reason) {
      planIsolated(plugin.id, reason, current, actions, exceptions);
      continue;
    }
    const target = testSource(plugin, input);
    if ("skip" in target) {
      exceptions.push(`plugin ${plugin.id}: ${target.skip}`);
      continue;
    }
    const installed = current?.source === target.source;
    if (!installed) {
      actions.push({ kind: "install", id: plugin.id, path: target.source.replace(/^path:/, "") });
    } else if (current.version !== plugin.version) {
      exceptions.push(`plugin ${plugin.id}: test ${current.version}, live ${plugin.version}`);
    }
    wanted.add(plugin.id);
    if (installed && !current.enabled) actions.push({ kind: "enable", id: plugin.id });
  }
  const extra = input.test.filter(
    (plugin) => plugin.enabled && !wanted.has(plugin.id) && !input.isolated.has(plugin.id),
  );
  actions.push(
    ...extra.map((plugin) => ({ kind: "disable" as const, id: plugin.id, mayStay: true as const })),
  );
  return { actions, exceptions };
}

const REFUSED_DISABLE = z.object({
  ok: z.literal(false),
  // bb 0.52's required-plugins.ts. If bb rewords it, the disable fails as before.
  error: z.string().regex(/^bb needs its .+, so this plugin can't be turned off\./),
  plugin: z.object({ id: z.string(), provenance: z.literal("builtin") }),
});

/** Run one planned action on the test server and record how it went. Returns whether it applied. */
export function applyPluginAction(
  action: PluginAction,
  bb: (args: string[]) => { ok: boolean; stdout: string },
  report: Pick<Report, "applied" | "failed" | "exceptions">,
): boolean {
  const { id } = action;
  const json = (stdout: string): unknown => {
    try {
      return JSON.parse(stdout);
    } catch {
      return null;
    }
  };
  const result = bb(
    action.kind === "install"
      ? ["plugin", "install", "--yes", action.path]
      : ["plugin", action.kind, id, "--json"],
  );
  if (!result.ok && action.kind === "disable" && action.mayStay) {
    const refused = REFUSED_DISABLE.safeParse(json(result.stdout));
    if (refused.success && refused.data.plugin.id === id) {
      const config = bb(["plugin", "config", id, "--json"]);
      const read = json(config.stdout) as Partial<PluginConfig> | null;
      if (config.ok && read && !defaultsToRealPath(read.schema ?? {})) {
        report.exceptions.push(`plugin ${id}: on in test, off on live; ${refused.data.error}`);
        return false;
      }
    }
  }
  (result.ok ? report.applied : report.failed).push(`${action.kind} ${id}`);
  return result.ok;
}

/**
 * Every composer, in the order bb picks one by itself: installed, then its own.
 * Listed here because bb registers composers only in the browser.
 */
const COMPOSERS = ["t3-composer/composer", "bb--composer/composer"];

/** Whether bb's browser loads the plugin's frontend; one that failed to build can still be running. */
export const drawsUi = (plugin: Plugin): boolean =>
  plugin.enabled && plugin.status === "running" && plugin.app?.bundle?.compatible === true;

/**
 * The composer bb should draw: the pick when it is exactly the key of one that
 * is on, else the first that is on. Null when none is.
 */
export function composerInUse(on: Plugin[], pick: Json | undefined): string | null {
  const keys = COMPOSERS.filter((key) => on.some((plugin) => key.startsWith(`${plugin.id}/`)));
  return keys.find((key) => key === pick) ?? keys[0] ?? null;
}

type Shortcut = {
  key: string;
  mod?: boolean;
  meta?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
};
export function formatShortcut(shortcut: Shortcut | null): string {
  if (!shortcut) return "disabled";
  const parts = [
    shortcut.mod && "Mod",
    shortcut.meta && "Meta",
    shortcut.control && "Ctrl",
    shortcut.alt && "Alt",
    shortcut.shift && "Shift",
    shortcut.key,
  ];
  return parts.filter(Boolean).join("+");
}

const cliValue = (value: Json) => (typeof value === "string" ? value : JSON.stringify(value));
const same = (a: Json | undefined, b: Json | undefined) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** General settings that describe the instance itself, or reach an outside service. */
const GENERAL_SKIP = new Set([
  "machineServerUrl",
  "onboardingCompletedAt",
  "telemetryEnabled",
  "localNetworkEnabled",
]);

type Settings = {
  generalSettings: Record<string, Json>;
  experiments: Record<string, Json>;
  keybindingOverrides: { command: string; shortcut: Shortcut | null }[];
  appearance: { themeId: string };
  dataDir: string;
  serverUrl: string;
  hostDaemonPort: number;
};

type Plan = { writes: SettingWrite[]; exceptions: string[] };

function planGeneral(live: Settings, test: Settings): Plan {
  const plan: Plan = { writes: [], exceptions: [] };
  for (const [key, value] of Object.entries(live.generalSettings)) {
    if (GENERAL_SKIP.has(key) || same(value, test.generalSettings[key])) continue;
    if (value === null || !isPortable(value))
      plan.exceptions.push(`setting general.${key}: not copied`);
    else
      plan.writes.push({
        args: ["settings", "general", key, cliValue(value)],
        label: `general.${key}`,
      });
  }
  if (test.generalSettings.telemetryEnabled !== false) {
    plan.writes.push({
      args: ["settings", "general", "telemetryEnabled", "false"],
      label: "general.telemetryEnabled=false",
    });
  }
  if (live.generalSettings.telemetryEnabled !== false) {
    plan.exceptions.push("setting general.telemetryEnabled: off in test");
  }
  if (test.generalSettings.localNetworkEnabled) {
    plan.writes.push({
      args: ["settings", "general", "localNetworkEnabled", "false"],
      label: "general.localNetworkEnabled=false",
    });
  }
  if (live.generalSettings.localNetworkEnabled)
    plan.exceptions.push("setting general.localNetworkEnabled: off in test");
  if (!test.generalSettings.onboardingCompletedAt) {
    plan.writes.push({
      args: ["settings", "general", "onboardingCompletedAt", new Date().toISOString()],
      label: "general.onboardingCompletedAt",
    });
  }
  return plan;
}

function planKeys(live: Settings, test: Settings): SettingWrite[] {
  const writes: SettingWrite[] = [];
  const liveKeys = new Map(
    live.keybindingOverrides.map((entry) => [entry.command, entry.shortcut]),
  );
  const testKeys = new Map(
    test.keybindingOverrides.map((entry) => [entry.command, entry.shortcut]),
  );
  for (const command of testKeys.keys()) {
    if (liveKeys.has(command)) continue;
    writes.push({ args: ["settings", "keyboard", "reset", command], label: `key ${command}` });
  }
  for (const [command, shortcut] of liveKeys) {
    if (testKeys.has(command) && same(testKeys.get(command) as Json, shortcut as Json)) continue;
    writes.push({
      args: ["settings", "keyboard", "set", command, formatShortcut(shortcut)],
      label: `key ${command}`,
    });
  }
  return writes;
}

export function planSettings(live: Settings, test: Settings): Plan {
  const plan = planGeneral(live, test);
  for (const [key, value] of Object.entries(live.experiments)) {
    if (same(value, test.experiments[key])) continue;
    plan.writes.push({
      args: ["settings", "experiment", key, cliValue(value)],
      label: `experiment.${key}`,
    });
  }
  plan.writes.push(...planKeys(live, test));
  if (live.appearance.themeId !== test.appearance.themeId) {
    const id = live.appearance.themeId;
    plan.writes.push({ args: ["theme", "set", id], label: `theme ${id}` });
  }
  return plan;
}

type UiPreferences = Record<string, { value: Json }>;
export function planUi(
  live: UiPreferences,
  test: UiPreferences,
): { writes: SettingWrite[]; exceptions: string[] } {
  const writes: SettingWrite[] = [];
  const exceptions: string[] = [];
  for (const [key, { value }] of Object.entries(live)) {
    if (same(value, test[key]?.value)) continue;
    if (!isPortable(value)) exceptions.push(`ui ${key}: names live projects or hosts; not copied`);
    else writes.push({ args: ["settings", "ui", "set", key, cliValue(value)], label: `ui ${key}` });
  }
  return { writes, exceptions };
}

type PluginConfig = { schema: ConfigSchema; values: Record<string, Json> };

/** Plugin settings never mirrored, whatever their values look like. */
const PLUGIN_CONFIG_SKIP: Record<string, Record<string, string>> = {
  "linear-agent": {
    clientId: "identifies the live Linear OAuth app",
    hookdeckSource: "selects the live webhook source",
    hookdeckOAuthSource: "selects the live OAuth callback source",
    hookdeckConnection: "selects the live Hookdeck tunnel",
    webhookPort: "receives deliveries from the live webhook tunnel",
    oauthRedirectBaseUrl: "points Linear links at live bb",
    linearApiUrl: "selects the Linear API endpoint",
    // Older plugin versions can still be installed on live.
    hookdeckApiUrl: "selects the Hookdeck API endpoint",
    publicBaseUrl: "points callbacks at live bb",
  },
  "game-studio": {
    pageAnnotationThread: "targets a live thread",
    hookdeckCommand: "runs the live Hookdeck client",
    midjourneyCommand: "runs the live Midjourney client",
    studioUrl: "selects the live Game Studio service",
    accessClientId: "identifies the live Cloudflare Access client",
  },
  "push-notifications": { expoPushUrl: "routes notifications to the live push relay" },
  "environment-modal-sandbox": { appName: "selects the live Modal app" },
  "usage-bar": { cloudBillingExportTable: "selects the live Cloud Billing export table" },
  antigravity: {
    googleCloudBilling: "configures live Google Cloud billing",
    googleCloudProject: "selects the live Google Cloud project",
  },
  dotfiles: {
    repoPath: "uses a disposable repo in test",
    hostId: "belongs to the live checkout host",
  },
  slopcop: { botGhPath: "runs GitHub commands as the live review bot" },
  // Agent definitions hold commands, paths, and environment variables, which
  // can carry credentials, inside one opaque JSON string.
  "provider-acp": { customAgents: "agent definitions can hold commands, paths and credentials" },
};

export function planPluginConfig(
  id: string,
  live: PluginConfig,
  test: PluginConfig,
): { writes: SettingWrite[]; exceptions: string[] } {
  const writes: SettingWrite[] = [];
  const exceptions: string[] = [];
  for (const [key, field] of Object.entries(live.schema)) {
    // Either side may have upgraded its schema first. Never serialize even
    // the CLI's redacted presence flag as a credential on the test server.
    if (isSecretField(field) || isSecretField(test.schema[key])) {
      exceptions.push(`plugin ${id} setting ${key}: not copied`);
      continue;
    }
    const skip = PLUGIN_CONFIG_SKIP[id]?.[key];
    if (skip) {
      exceptions.push(`plugin ${id} setting ${key}: never copied, ${skip}`);
      continue;
    }
    const value = live.values[key] ?? null;
    if (!(key in test.schema) || same(value, test.values[key])) continue;
    if (value === null || !isPortable(value) || field.type === "project") {
      exceptions.push(`plugin ${id} setting ${key}: not copied`);
    } else {
      writes.push({
        args: ["plugin", "config", id, "set", key, cliValue(value)],
        label: `${id}.${key}`,
      });
    }
  }
  return { writes, exceptions };
}

// ------------------------------------------------------------------ effects

function run(
  command: string,
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    ...options,
  });
  return { ok: result.status === 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** Read live through the bb this thread already targets. Never writes. */
function liveRead<T>(args: string[]): T {
  if (!isLiveRead(args)) throw new Error(`refusing live call: bb ${args.join(" ")}`);
  const result = run("bb", args);
  if (!result.ok)
    throw new Error(`live bb ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return (args.at(-1) === "--json" ? JSON.parse(result.stdout) : result.stdout.trim()) as T;
}

/** The thread's own BB_* variables point at live; the CLI gets none of them. */
function cliEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("BB_")) env[key] = value;
  }
  return { ...env, ...extra };
}

/** Caller variables a child keeps: how to find programs, and locale and terminal. */
const CHILD_KEEP =
  /^(PATH|LANG|LANGUAGE|LC_\w+|TERM|COLORTERM|TZ|USER|LOGNAME|SHELL|BB_(TEST|SKIP)_\w+)$/;

/**
 * The environment of the test server, its plugins and providers, and the
 * dependency install, built from an allowlist rather than the caller's. HOME,
 * XDG, temp, and package caches live in the instance; provider directories
 * (CODEX_HOME, CLAUDE_CONFIG_DIR, …), tokens, and the pooled login never cross.
 */
export function childEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) if (CHILD_KEEP.test(key)) env[key] = value;
  // The caller's proxy settings never cross. A test that needs a proxy names one
  // in BB_TEST_PROXY, which must carry no credentials.
  const proxy = base.BB_TEST_PROXY;
  if (proxy?.includes("@")) throw new Error("BB_TEST_PROXY must not carry user info (user:pass@)");
  const proxies = proxy
    ? Object.fromEntries(
        ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"].map((key) => [key, proxy]),
      )
    : {};
  return {
    ...env,
    ...proxies,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    TMPDIR: join(home, "tmp"),
    npm_config_cache: join(home, ".npm"),
    BUN_INSTALL_CACHE_DIR: join(home, ".bun", "install", "cache"),
  };
}

/** Create the instance home, with a git identity so test threads can commit. */
function prepareHome(name: string): string {
  const { home } = dirs(name);
  mkdirSync(join(home, "tmp"), { recursive: true });
  const gitconfig = join(home, ".gitconfig");
  if (!existsSync(gitconfig)) {
    writeFileSync(gitconfig, "[user]\n\tname = bb test instance\n\temail = bb-test@localhost\n");
  }
  return home;
}

function appPaths(state: State) {
  const app = join(state.live.dataDir, "app-versions", state.version, "node_modules", "bb-app");
  const paths = {
    launcher: join(app, "dist", "bb-app.js"),
    cli: join(app, "host-daemon", "dist", "bb"),
  };
  for (const path of Object.values(paths)) {
    if (!existsSync(path))
      throw new Error(
        `bb ${state.version} is not at ${path}; this script needs the packaged app live runs`,
      );
  }
  return paths;
}

let liveDaemonPort: number | null = null;
function testBb(state: State, args: string[]) {
  if (liveDaemonPort === null) throw new Error("testBb called before live was read");
  assertSeparate(state, liveDaemonPort);
  return run(appPaths(state).cli, args, {
    env: cliEnv({
      BB_SERVER_URL: serverUrl(state),
      BB_HOST_DAEMON_PORT: String(state.daemonPort),
    }),
    cwd: dirs(state.name).dir,
  });
}
function testJson<T>(state: State, args: string[]): T {
  const result = testBb(state, args);
  if (!result.ok)
    throw new Error(`test bb ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  return JSON.parse(result.stdout) as T;
}

function readState(name: string): State | null {
  const { state } = dirs(name);
  return existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as State) : null;
}
function writeState(state: State): void {
  const { dir, state: path } = dirs(state.name);
  mkdirSync(dir, { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(temp, path);
}

function instanceNames(): string[] {
  if (!existsSync(ROOT)) return [];
  return readdirSync(ROOT).filter((name) => existsSync(dirs(name).state));
}

/**
 * The systemd user unit that owns every process of an instance. The hash of the
 * canonical instance directory keeps two roots with the same instance name
 * apart, so a launcher never stops a unit another root owns.
 */
export function unitName(name: string, root = ROOT): string {
  const base = existsSync(root) ? realpathSync(root) : resolve(root);
  const hash = createHash("sha256").update(join(base, name)).digest("hex").slice(0, 8);
  return `bb-test-${name}-${hash}.service`;
}

function systemctl(args: string[]) {
  return run("systemctl", ["--user", ...args]);
}

/** Whether a systemd user manager can own the instance's processes. */
export function systemdUserAvailable(): boolean {
  return process.platform === "linux" && systemctl(["show", "-p", "Version", "--value"]).ok;
}

type UnitStatus = { load: string; active: string; cgroup: string };

/** The unit's state, or null when systemd did not answer. */
function unitStatus(unit: string): UnitStatus | null {
  const result = systemctl([
    "show",
    "-p",
    "LoadState",
    "-p",
    "ActiveState",
    "-p",
    "ControlGroup",
    unit,
  ]);
  if (!result.ok) return null;
  const fields = new Map(
    result.stdout
      .split("\n")
      .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
  );
  const load = fields.get("LoadState");
  const active = fields.get("ActiveState");
  return load && active ? { load, active, cgroup: fields.get("ControlGroup") ?? "" } : null;
}

const stopped = (status: UnitStatus) =>
  status.load === "not-found" || status.active === "inactive" || status.active === "failed";

export function unitActive(unit: string): boolean {
  const status = unitStatus(unit);
  return status !== null && !stopped(status);
}

let expandSupported: boolean | null = null;
/** Whether systemd-run takes --expand-environment (systemd 254 and later). */
const expandFlag = () =>
  (expandSupported ??= run("systemd-run", ["--help"]).stdout.includes("--expand-environment"));

/**
 * Start `argv` as a transient user service. Its environment is exactly `env`:
 * `env -i` drops the user manager's own. Every descendant, detached ones
 * included, stays in the unit's cgroup, so stopping the unit stops them all.
 */
export function startUnit(
  unit: string,
  argv: string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd: string;
    log: string;
    maxSeconds?: number;
    /** How long systemd waits after TERM before it KILLs what is left. */
    stopSeconds?: number;
  },
): void {
  // systemd expands $VAR and ${VAR} in a service's arguments with its own
  // environment. Turn that off, or escape `$` where systemd-run predates the flag.
  const literal = (arg: string) => (expandFlag() ? arg : arg.replaceAll("$", "$$$$"));
  const env = Object.entries(options.env).map(([key, value]) => literal(`${key}=${value ?? ""}`));
  const result = run("systemd-run", [
    "--user",
    ...(expandFlag() ? ["--expand-environment=no"] : []),
    `--unit=${unit}`,
    "--collect",
    "--quiet",
    `--working-directory=${options.cwd}`,
    ...(options.maxSeconds ? [`--property=RuntimeMaxSec=${options.maxSeconds}`] : []),
    `--property=TimeoutStopSec=${options.stopSeconds ?? 15}`,
    `--property=StandardOutput=append:${options.log}`,
    `--property=StandardError=append:${options.log}`,
    "--",
    "/usr/bin/env",
    "-i",
    ...env,
    ...argv.map(literal),
  ]);
  if (!result.ok) throw new Error(`systemd-run ${unit} failed: ${result.stderr.trim()}`);
}

/**
 * Stop the unit and wait until systemd confirms it is gone or stopped and its
 * cgroup is empty: systemd sends TERM, then KILL after TimeoutStopSec. Anything
 * it does not positively confirm, an unanswered query included, throws, so the
 * caller keeps the instance's data.
 */
export function stopUnit(unit: string): void {
  const refuse = (why: string) =>
    new Error(`refusing to delete: ${why}; inspect it with \`systemctl --user status ${unit}\``);
  const before = unitStatus(unit);
  if (!before) throw refuse(`systemd did not report on ${unit}`);
  if (before.load === "not-found") return;
  if (!stopped(before) && !before.cgroup) throw refuse(`systemd reported no cgroup for ${unit}`);
  const procs = before.cgroup ? `/sys/fs/cgroup${before.cgroup}/cgroup.procs` : null;
  const empty = () => !procs || !existsSync(procs) || !readFileSync(procs, "utf8").trim();
  if (!stopped(before) && !systemctl(["stop", unit]).ok)
    throw refuse(`systemctl stop ${unit} failed`);
  for (let i = 0; i < 150; i++) {
    const now = unitStatus(unit);
    if (now && stopped(now) && empty()) return;
    Bun.sleepSync(200);
  }
  throw refuse(`systemd did not confirm ${unit} stopped with an empty cgroup`);
}

/** What `up`, `sync`, and `down` say about an instance of an older layout, which they never touch. */
export function legacyNotice(name: string, root = ROOT): string {
  return [
    `instance ${name} is from an older test-instance launcher; this script keeps its data and stops nothing.`,
    `  directory: ${join(root, name)}`,
    `  units it may have used: systemctl --user status 'bb-test-${name}*'`,
    "Stop it yourself, and once it has stopped, delete the directory. Then run `up` for a new instance.",
  ].join("\n");
}

async function portFree(port: number): Promise<boolean> {
  return new Promise((done) => {
    const server = createServer();
    server.once("error", () => done(false));
    server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
  });
}

async function pickPorts(name: string): Promise<{ serverPort: number; daemonPort: number }> {
  const reserved = new Set<number>();
  for (const other of instanceNames()) {
    const state = readState(other);
    if (state && other !== name) reserved.add(state.serverPort).add(state.daemonPort);
  }
  for (let attempt = 0; attempt < 200; attempt++) {
    const ports = portCandidates(name, attempt);
    if (reserved.has(ports.serverPort) || reserved.has(ports.daemonPort)) continue;
    if ((await portFree(ports.serverPort)) && (await portFree(ports.daemonPort))) return ports;
  }
  throw new Error("no free port pair between 40000 and 48000");
}

async function healthy(state: State): Promise<boolean> {
  try {
    return (await fetch(serverUrl(state), { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

function executable(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const directory of env.PATH?.split(":") ?? []) {
    if (!isAbsolute(directory)) continue;
    const file = join(directory, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {
      // Continue searching the test instance's PATH.
    }
  }
}

async function launch(state: State): Promise<State> {
  const { dir, data } = dirs(state.name);
  mkdirSync(data, { recursive: true });
  const env = serverEnv(prepareHome(state.name));
  const node = executable("node", env);
  if (!node) throw new Error("node is not on PATH");
  startUnit(
    unitName(state.name),
    [
      node,
      appPaths(state).launcher,
      "start",
      "--data-dir",
      data,
      "--server-port",
      String(state.serverPort),
      "--host-daemon-port",
      String(state.daemonPort),
      "--no-in-app-updates",
    ],
    { env, cwd: dir, log: join(dir, "launcher.log") },
  );
  const next: State = {
    ...state,
    startedAt: new Date().toISOString(),
    expiresAt: null,
  };
  writeState(next);
  for (let i = 0; i < 90; i++) {
    if (await healthy(next)) return next;
    if (!unitActive(unitName(next.name))) break;
    await Bun.sleep(1000);
  }
  throw new Error(`bb did not come up; read ${join(dir, "launcher.log")}`);
}

/** Stop the instance's unit, and with it every process the instance started. */
function stop(state: State): void {
  if (state.layout !== LAYOUT) throw new Error(legacyNotice(state.name));
  stopUnit(unitName(state.name));
}

export function syncSource(src: string, checkout = CHECKOUT): string[] {
  mkdirSync(src, { recursive: true });
  const result = run("rsync", [
    "-a",
    "--delete",
    // Compare content, not size and mtime: an edit of the same length within
    // one second would otherwise not be copied.
    "--checksum",
    // Switching worktrees changes mtimes even on identical source files.
    "--no-times",
    "--itemize-changes",
    // Local credentials stay out of the copy at every depth. Sender-side only,
    // so `--delete` also removes any a previous version copied.
    "--filter=-s .env",
    "--filter=-s .env.*",
    // A plugin's own build output is rebuilt by the test server. Vendored and
    // dependency `dist` directories are source and must be copied.
    // Omit trailing slashes on `dist` and `node_modules` so symlinks are
    // excluded alongside directories.
    "--exclude=/plugins/*/dist",
    "--exclude=/packages/*/dist",
    "--exclude=node_modules",
    "--exclude=/.git",
    "--exclude=/.moon",
    "--exclude=.vite-plus",
    "--exclude=/.vite-hooks/_",
    "--exclude=/.claude/",
    "--exclude=/.scratch/",
    "--include=/.bb/plugins.json",
    "--exclude=/.bb/*",
    "--exclude=*.tsbuildinfo",
    "--exclude=/*.png",
    "--exclude=/*.pid",
    `${checkout}/`,
    `${src}/`,
  ]);
  if (!result.ok) throw new Error(`rsync failed: ${result.stderr}`);
  return changedPaths(result.stdout);
}

/** Whether dependencies must be (re)installed: never completed, or a manifest is pending. */
export function needsInstall(depsOk: boolean, pending: string[]): boolean {
  return (
    !depsOk ||
    pending.some((path) => path === EVERYTHING || /(^|\/)(package\.json|bun\.lock)$/.test(path))
  );
}

function installDependencies(name: string, pending: string[]): void {
  const { src, depsOk } = dirs(name);
  if (!needsInstall(existsSync(depsOk), pending)) return;
  rmSync(depsOk, { force: true });
  const env = childEnv(prepareHome(name));
  // Run only the workspace postinstall. The mirror does not own Git hooks.
  const install = run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], {
    cwd: src,
    env,
  });
  if (!install.ok) throw new Error(`bun install failed in ${src}: ${install.stderr}`);
  const manifest = JSON.parse(readFileSync(join(src, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
  };
  if (manifest.scripts?.postinstall) {
    // The ignored lifecycle scripts leave node_modules/.bin/bun as a stub.
    // Run the workspace hook with the same Bun that installed the mirror.
    const post = run("bun", ["run", "--bun", "postinstall"], { cwd: src, env });
    if (!post.ok) throw new Error(`postinstall failed in ${src}: ${post.stderr}`);
  }
  writeFileSync(depsOk, `${new Date().toISOString()}\n`);
}

/** Changed paths not yet installed and reloaded; kept until a run completes both. */
export function readPending(path: string): string[] {
  if (!existsSync(path)) return [];
  try {
    const { paths } = JSON.parse(readFileSync(path, "utf8")) as { paths?: unknown };
    if (Array.isArray(paths)) return paths.filter((p) => typeof p === "string");
  } catch {
    // An unreadable journal falls through to a full transfer.
  }
  return [EVERYTHING];
}
/** Replace the journal atomically, so an interrupted write leaves the old one. */
export function writePending(path: string, paths: string[]): void {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ paths: [...new Set(paths)].sort() }, null, 2)}\n`);
  renameSync(temp, path);
}

/** Quote a literal for a generated shell script. */
const shellLiteral = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/**
 * Only gh looks up the active github.com credential. Its config, host keyring
 * connection and token are never part of the service or install environment.
 * Run the requested command against the test HOME, so gh config changes stay local.
 */
export function serverEnv(home: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = childEnv(home, base);
  const gh = executable("gh", env);
  if (!gh) throw new Error("gh is required for the shared GitHub login");
  const config =
    base.GH_CONFIG_DIR ?? join(base.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "gh");
  const bus = base.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=/run/user/${process.getuid?.()}/bus`;
  const bin = join(home, "bb-tools");
  mkdirSync(bin, { recursive: true });
  const script = [
    "#!/bin/sh",
    "set -eu",
    "unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy ALL_PROXY all_proxy",
    `gh=${shellLiteral(realpathSync(gh))}`,
    `GH_TOKEN=$(GH_CONFIG_DIR=${shellLiteral(config)} DBUS_SESSION_BUS_ADDRESS=${shellLiteral(bus)} "$gh" auth token --hostname github.com </dev/null)`,
    'test -n "$GH_TOKEN"',
    "export GH_TOKEN GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1",
    'exec "$gh" "$@"',
    "",
  ].join("\n");
  const helper = join(bin, "gh");
  const temp = `${helper}.${process.pid}.tmp`;
  writeFileSync(temp, script, { mode: 0o700 });
  renameSync(temp, helper);
  env.PATH = `${bin}:${env.PATH}`;
  return env;
}

function writeWrapper(state: State): string {
  const path = join(dirs(state.name).dir, "bb");
  const lines = [
    "#!/usr/bin/env bash",
    `# The bb CLI routed to the ${state.name} test server. Written by scripts/test-instance.ts.`,
    "set -eu",
    `dir=${shellLiteral(dirs(state.name).dir)}`,
    'exec 9>>"$dir/transfer.lock"',
    'flock -sn 9 || { echo "shared BB transfer in progress" >&2; exit 1; }',
    `remaining=$(jq -e --arg id "\${BB_THREAD_ID:-}" 'select(.owner == $id and $id != "" and .serverPort == ${state.serverPort} and .daemonPort == ${state.daemonPort}) | ((.expiresAt | split(".")[0] + "Z" | fromdateiso8601) - now | ceil) | select(. > 0)' "$dir/state.json") || { echo "reserve the shared BB with up first" >&2; exit 1; }`,
    'for name in "${!BB_@}"; do case "$name" in BB_TEST_*|BB_SKIP_*) ;; *) unset "$name" ;; esac; done',
    'if [[ -n "${BB_TEST_AS_THREAD:-}" ]]; then export BB_THREAD_ID="$BB_TEST_AS_THREAD"; fi',
    'if [[ -n "${BB_TEST_AS_PROJECT:-}" ]]; then export BB_PROJECT_ID="$BB_TEST_AS_PROJECT"; fi',
    `export BB_SERVER_URL=${serverUrl(state)} BB_HOST_DAEMON_PORT=${state.daemonPort}`,
    // A forgotten watcher must not keep the lock past the reservation.
    `exec timeout --kill-after=5s "$remaining" ${shellLiteral(appPaths(state).cli)} "$@"`,
    "",
  ];
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, lines.join("\n"), { mode: 0o700 });
  renameSync(temp, path);
  return path;
}

type Report = {
  reloaded: string[];
  applied: string[];
  failed: string[];
  exceptions: string[];
  /** A changed plugin did not rebuild; its paths stay pending. */
  reloadFailed?: boolean;
};

type Mirror = {
  state: State;
  report: Report;
  live: Plugin[];
  liveConfigs: Map<string, PluginConfig>;
};

function applyWrites({ state, report }: Mirror, writes: SettingWrite[]): void {
  for (const write of writes) {
    const result = testBb(state, write.args);
    (result.ok ? report.applied : report.failed).push(write.label);
  }
}

const testPlugins = (state: State) =>
  testJson<{ plugins: Plugin[] }>(state, ["plugin", "list", "--json"]).plugins;

/** A directory's checkout root and git common dir, or null outside a repository. Read-only. */
function gitCheckout(dir: string): { root: string; common: string } | null {
  if (!existsSync(dir)) return null;
  const result = run("git", ["-C", dir, "rev-parse", "--show-toplevel", "--git-common-dir"]);
  if (!result.ok) return null;
  const [root, common] = result.stdout.trim().split("\n");
  return root && common ? { root, common: realpathSync(resolve(dir, common)) } : null;
}

/** The other checkouts of this repository that live loads path plugins from. */
function siblingCheckouts(live: Plugin[]): string[] {
  const own = gitCheckout(CHECKOUT);
  if (!own) return [];
  const roots = new Set<string>();
  for (const plugin of live) {
    if (!plugin.source.startsWith("path:") || inside(CHECKOUT, plugin.rootDir) !== null) continue;
    const other = gitCheckout(plugin.rootDir);
    if (other && other.common === own.common && other.root !== own.root) roots.add(other.root);
  }
  return [...roots];
}

/**
 * The two live path plugins outside bb-plugins need their own source and
 * dependencies. Copy only their runtime inputs, never live links, dist, caches,
 * .env, package manager configuration or install scripts.
 */
export function copyRuntimePackage(source: string, dest: string, api = false): boolean {
  mkdirSync(dest, { recursive: true });
  const copy = run("rsync", [
    "-rci",
    "--delete",
    "--exclude=.env*",
    "--exclude=node_modules",
    "--include=/src/***",
    "--include=/assets/***",
    "--include=/skills/***",
    "--include=/instructions/***",
    "--include=/*.ts",
    "--exclude=*",
    `${source}/`,
    `${dest}/`,
  ]);
  if (!copy.ok) throw new Error("could not copy runtime source");
  const pkg = z
    .object({
      dependencies: z.record(z.string(), z.string()).default({}),
      devDependencies: z.record(z.string(), z.string()).default({}),
    })
    .passthrough()
    .parse(JSON.parse(readFileSync(join(source, "package.json"), "utf8")));
  const { devDependencies, scripts: _scripts, ...manifest } = pkg;
  const sdk = devDependencies["@get-bb/plugin-sdk"];
  if (sdk) manifest.dependencies["@get-bb/plugin-sdk"] = sdk;
  // Game Studio builds against a sibling workspace. Install a local copy.
  if (api) manifest.dependencies["@argus-labs/game-studio-api"] = "file:./api";
  const file = join(dest, "package.json");
  const json = JSON.stringify(manifest, null, 2) + "\n";
  if (existsSync(file) && readFileSync(file, "utf8") === json)
    // rsync also announces skipped symlinks on stdout. Only file transfers
    // and deletions make the installed package stale.
    return /^(?:>f|\*deleting )/m.test(copy.stdout);
  writeFileSync(file, json);
  return true;
}

function externalCopy(plugin: Plugin, state: State) {
  const { external, home } = dirs(state.name);
  const dest = join(external, plugin.id);
  const game = plugin.id === "game-studio";
  const pending = join(external, plugin.id + ".pending");
  const retry = existsSync(pending);
  writeFileSync(pending, "");
  const changed = copyRuntimePackage(plugin.rootDir, dest, game);
  const apiChanged =
    game &&
    copyRuntimePackage(
      realpathSync(join(plugin.rootDir, "node_modules/@argus-labs/game-studio-api")),
      join(dest, "api"),
    );
  if (changed || apiChanged || retry || !existsSync(join(dest, "node_modules"))) {
    const install = run("bun", ["install", "--ignore-scripts", "--production", "--force"], {
      cwd: dest,
      env: childEnv(home),
    });
    if (!install.ok) throw new Error("runtime dependencies unavailable");
  } else {
    rmSync(pending);
  }
  return { dest, pending };
}

function prepareSources(mirror: Mirror, live: Plugin[]) {
  const { state } = mirror;
  const isolated = new Map<string, string>();
  const external = new Map<string, string>();
  const rebuild = new Map<string, string>();
  for (const plugin of live.filter((entry) => entry.enabled)) {
    const config = liveRead<Partial<PluginConfig>>(["plugin", "config", plugin.id, "--json"]);
    if (!config.schema) continue;
    mirror.liveConfigs.set(plugin.id, { schema: config.schema, values: config.values ?? {} });
    // Dotfiles expands ~ in the isolated host HOME and only on request.
    const schema = { ...config.schema };
    if (plugin.id === "dotfiles" && schema.repoPath?.default === "~/git/dotfiles")
      delete schema.repoPath;
    const key = defaultsToRealPath(schema);
    if (key) {
      isolated.set(plugin.id, `its ${key} setting defaults to a real path`);
      continue;
    }
    if (plugin.source.startsWith("path:") && ["game-studio", "afterbell"].includes(plugin.id)) {
      try {
        const { dest, pending } = externalCopy(plugin, state);
        external.set(plugin.id, dest);
        if (existsSync(pending)) rebuild.set(plugin.id, pending);
      } catch {
        isolated.set(plugin.id, "could not prepare an independent copy of its external package");
      }
    }
  }
  return { external, rebuild, isolated };
}

/** Same plugins enabled as live, loaded from the test-owned copy. Returns the ids just installed. */
function mirrorPlugins(mirror: Mirror): Set<string> {
  const { state, report, live } = mirror;
  const { external, rebuild, isolated } = prepareSources(mirror, live);
  const plan = planPlugins({
    live,
    test: testPlugins(state).filter((plugin) => !rebuild.has(plugin.id)),
    external,
    checkout: CHECKOUT,
    src: dirs(state.name).src,
    isolated,
    siblings: siblingCheckouts(live),
    has: (rel) => existsSync(join(CHECKOUT, rel)),
  });
  report.exceptions.push(...plan.exceptions);
  const installed = new Set<string>();
  const owned = dirs(state.name);
  for (const action of plan.actions) {
    const install = action.kind === "install";
    if (install)
      assertInstallSource(external.has(action.id) ? owned.external : owned.src, action.path);
    const applied = applyPluginAction(action, (args) => testBb(state, args), report);
    if (install && applied) {
      installed.add(action.id);
      const pending = rebuild.get(action.id);
      if (pending) rmSync(pending, { force: true });
    }
  }
  return installed;
}

/** Reload the enabled plugins whose copied source changed, unless they were just installed. */
function reloadChanged(
  mirror: Mirror,
  plugins: Plugin[],
  changed: string[],
  installed: Set<string>,
): void {
  if (changed.length === 0) return;
  const { state, report } = mirror;
  const { src } = dirs(state.name);
  let touched: Set<string>;
  try {
    touched = touchedPluginDirs(changed, readWorkspaces(src));
  } catch {
    touched = new Set([EVERYTHING]);
  }
  const stale = (plugin: Plugin) =>
    plugin.enabled &&
    plugin.source.startsWith("path:") &&
    plugin.rootDir.startsWith(src + sep) &&
    !installed.has(plugin.id) &&
    (touched.has("*") || touched.has(relative(src, plugin.rootDir)));
  for (const plugin of plugins.filter(stale)) {
    // bb rebuilds only when a source file is newer than the bundle. A restored
    // or deleted file is not, so drop the copy's bundle to force the build.
    rmSync(join(plugin.rootDir, "dist"), { recursive: true, force: true });
    // A reload whose rebuild failed still exits 0 and keeps serving the old bundle.
    const result = testBb(state, ["plugin", "reload", plugin.id]);
    const error = /rebuild failed[^\n]*(\n[^\n]*ERROR[^\n]*)?/.exec(
      result.stdout + result.stderr,
    )?.[0];
    if (result.ok && !error) report.reloaded.push(plugin.id);
    else {
      report.failed.push(`reload ${plugin.id}${error ? `: ${error.replace(/\s+/g, " ")}` : ""}`);
      report.reloadFailed = true;
    }
  }
}

/** Copy the settings that mean the same thing here; list the rest. */
function mirrorSettings(mirror: Mirror, plugins: Plugin[], testSettings: Settings): void {
  const { state, report } = mirror;
  const general = planSettings(liveRead<Settings>(["settings", "show", "--json"]), testSettings);
  const ui = planUi(
    liveRead<{ preferences: UiPreferences }>(["settings", "ui", "list", "--json"]).preferences,
    testJson<{ preferences: UiPreferences }>(state, ["settings", "ui", "list", "--json"])
      .preferences,
  );
  applyWrites(mirror, [...general.writes, ...ui.writes]);
  report.exceptions.push(...general.exceptions, ...ui.exceptions);
  for (const plugin of plugins.filter((entry) => entry.enabled)) {
    const liveConfig = mirror.liveConfigs.get(plugin.id);
    if (!liveConfig) continue;
    if (plugin.status === "needs-configuration")
      report.exceptions.push(`plugin ${plugin.id}: needs configuration on the test server`);
    const config = testJson<Partial<PluginConfig>>(state, [
      "plugin",
      "config",
      plugin.id,
      "--json",
    ]);
    const test = { schema: config.schema ?? {}, values: config.values ?? {} };
    if (plugin.id === "dotfiles") {
      if (test.values.hostId)
        applyWrites(mirror, [
          { args: ["plugin", "config", "dotfiles", "unset", "hostId"], label: "dotfiles.hostId" },
        ]);
      const path = join(dirs(state.name).home, "git", "dotfiles");
      if (test.values.repoPath !== path)
        applyWrites(mirror, [
          {
            args: ["plugin", "config", "dotfiles", "set", "repoPath", path],
            label: "dotfiles.repoPath",
          },
        ]);
    }
    const planned = planPluginConfig(plugin.id, liveConfig, test);
    applyWrites(mirror, planned.writes);
    report.exceptions.push(...planned.exceptions);
  }
}

/** A composer other than live's is a failure: checks would drive the wrong prompt box. */
function checkComposer({ state, report, live }: Mirror): void {
  const read = ["settings", "ui", "list", "--json"];
  type Ui = { preferences: UiPreferences };
  const pick = (ui: Ui) => ui.preferences["composer.provider"]?.value;
  // Live's choice, even while its plugin is reloading or broken there.
  const wanted = composerInUse(
    live.filter((plugin) => plugin.enabled),
    pick(liveRead<Ui>(read)),
  );
  const actual = composerInUse(testPlugins(state).filter(drawsUi), pick(testJson<Ui>(state, read)));
  if (actual !== wanted)
    report.failed.push(`composer: test uses ${actual ?? "none"}, live ${wanted ?? "none"}`);
}

function mirror(state: State, changed: string[]): Report {
  const report: Report = { reloaded: [], applied: [], failed: [], exceptions: [] };
  const testSettings = testJson<Settings>(state, ["settings", "show", "--json"]);
  if (resolve(testSettings.dataDir) !== resolve(dirs(state.name).data)) {
    throw new Error(
      `refusing: ${serverUrl(state)} serves ${testSettings.dataDir}, not this instance`,
    );
  }
  const { plugins: live } = liveRead<{ plugins: Plugin[] }>(["plugin", "list", "--json"]);
  const context: Mirror = { state, report, live, liveConfigs: new Map() };
  const installed = mirrorPlugins(context);
  const plugins = testPlugins(state);
  reloadChanged(context, plugins, changed, installed);
  mirrorSettings(context, plugins, testSettings);
  checkComposer(context);
  writeFileSync(join(dirs(state.name).dir, "parity.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

function readLive(): { version: string; settings: Settings } {
  const settings = liveRead<Settings>(["settings", "show", "--json"]);
  if (resolve(settings.dataDir).startsWith(resolve(ROOT) + sep)) {
    throw new Error("bare `bb` targets a test instance here; run this where it targets live");
  }
  liveDaemonPort = settings.hostDaemonPort;
  return { version: liveRead<string>(["--version"]), settings };
}

/**
 * A reminder to recheck bb workarounds last verified on another bb version, or null.
 * It never throws: `up` and `sync` have already reserved the instance when they print it.
 */
export function workaroundsDue(
  version: string,
  read: () => { workarounds: readonly Pick<Workaround, "verifiedOn">[] } = readRegistry,
): string | null {
  let workarounds: readonly Pick<Workaround, "verifiedOn">[];
  let due: number;
  try {
    ({ workarounds } = read());
    due = workarounds.filter((entry) => entry.verifiedOn !== version).length;
  } catch (error) {
    return `not checked, workarounds.json is unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (due === 0) return null;
  return `${due} of ${workarounds.length} last verified on another bb version; run \`vp run workarounds check\` and follow docs/workarounds.md`;
}

function print(state: State, report: Report, wrapper: string): void {
  const lines = [
    `test instance ${state.name}`,
    `  server   ${serverUrl(state)}  (bb ${state.version}, reserved by ${state.owner} until ${state.expiresAt})`,
    `  cli      ${wrapper}`,
    `  source   ${dirs(state.name).src}`,
    `  reloaded ${report.reloaded.join(" ") || "nothing"}`,
    `  applied  ${report.applied.length} change(s)${report.applied.length ? `: ${report.applied.join(", ")}` : ""}`,
  ];
  if (report.failed.length) lines.push(`  FAILED   ${report.failed.join(", ")}`);
  lines.push(
    `  exceptions (differences from live; list them in the handoff): ${report.exceptions.length || "none"}`,
  );
  for (const exception of report.exceptions) lines.push(`    - ${exception}`);
  const due = workaroundsDue(state.version);
  if (due) lines.push(`  workarounds ${due}`);
  console.log(lines.join("\n"));
}

/**
 * Why `up` or `sync` must not use an existing instance, or null. Checked before
 * any change: an instance of another layout is never reused or migrated, and
 * `sync` never relaunches. `up` relaunches a running server at another version.
 */
export function refuseReuse(
  state: Pick<State, "name" | "version" | "layout">,
  live: { version: string; running: boolean; canLaunch: boolean },
): string | null {
  if (state.layout !== LAYOUT) return legacyNotice(state.name);
  if (live.canLaunch) return null;
  if (!live.running) return `instance ${state.name} is not running; run \`up\``;
  if (state.version !== live.version) {
    return `test runs bb ${state.version}, live ${live.version}; run \`up\` to relaunch it`;
  }
  return null;
}

/** Refuse a conflicting checkout even if both commands came from the same thread. */
export function assertReservation(
  state: Pick<State, "owner" | "checkout" | "expiresAt">,
  thread: string,
  checkout: string,
  command: "up" | "sync" | "release",
  now = Date.now(),
): void {
  if (!/^thr_\w+$/.test(thread)) throw new Error("run from a BB thread with BB_THREAD_ID set");
  const mine = state.owner === thread && state.checkout === checkout;
  const expired = state.expiresAt !== null && Date.parse(state.expiresAt) <= now;
  if (state.owner && !mine && !(command === "up" && expired)) {
    throw new Error(
      `shared BB reserved by ${state.owner} in ${state.checkout} until ${state.expiresAt}; coordinate with the bb Captain`,
    );
  }
  if (command === "sync" && (!mine || expired)) {
    throw new Error("reserve the shared BB with up first");
  }
}

/** The lock file stays in place. Closing the last fd (including on a crash) releases it. */
export async function withTransferLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
  mkdirSync(dir, { recursive: true });
  const fd = openSync(join(dir, "transfer.lock"), "a");
  try {
    const lock = spawnSync("flock", ["-xn", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
    if (lock.status !== 0)
      throw new Error(
        "shared BB busy with a transfer or CLI call; check status and close your watcher",
      );
    return await work();
  } finally {
    closeSync(fd);
  }
}

async function transfer(command: "up" | "sync" | "release", hours: number): Promise<number> {
  const name = SHARED;
  const thread = process.env.BB_THREAD_ID ?? "";
  const state = readState(name);
  if (state && (state.name !== name || state.layout !== LAYOUT))
    throw new Error(legacyNotice(name));
  assertReservation(
    state ?? { owner: null, checkout: "", expiresAt: null },
    thread,
    CHECKOUT,
    command,
  );
  if (command === "release") {
    if (state?.owner) writeState({ ...state, owner: null, expiresAt: null });
    console.log("shared BB available");
    return 0;
  }
  return up(state, thread, hours, command === "up");
}

function assertCheckout() {
  if (CHECKOUT === launcherRepo) return;
  const repo = gitCheckout(CHECKOUT);
  if (!repo || repo.root !== CHECKOUT || repo.common !== gitCheckout(launcherRepo)?.common)
    throw new Error("run from the bb-plugins checkout root under test");
}

async function up(state: State | null, thread: string, hours: number, launchIfStopped: boolean) {
  const name = SHARED;
  assertCheckout();
  const live = readLive();
  if (!state) {
    if (!launchIfStopped) throw new Error(`no instance ${name}; run \`up\` first`);
    state = {
      name,
      owner: null,
      ...(await pickPorts(name)),
      startedAt: null,
      expiresAt: null,
      version: live.version,
      checkout: CHECKOUT,
      live: { serverUrl: live.settings.serverUrl, dataDir: live.settings.dataDir },
      layout: LAYOUT,
    };
    writeState(state);
  }
  if (state.live.dataDir !== live.settings.dataDir)
    throw new Error("shared BB belongs to a different live instance");
  state = {
    ...state,
    checkout: CHECKOUT,
    live: { serverUrl: live.settings.serverUrl, dataDir: live.settings.dataDir },
  };
  assertSeparate(state, live.settings.hostDaemonPort);
  const owned = dirs(name);
  let running = unitActive(unitName(name)) && (await healthy(state));
  const refusal = refuseReuse(state, {
    version: live.version,
    running,
    canLaunch: launchIfStopped,
  });
  if (refusal) throw new Error(refusal);
  if (running && state.version !== live.version) {
    stop(state);
    running = false;
  }
  // Journal the transfer before it starts: until it finishes, everything counts
  // as changed. Paths stay pending until they install and every changed plugin
  // reloads, so an interrupted or failed run hands its work to the next one.
  const carried = readPending(owned.pending);
  writePending(owned.pending, [...carried, EVERYTHING]);
  const pending = [...carried, ...syncSource(owned.src)];
  writePending(owned.pending, pending);
  assertWorkspaceInside(owned.src);
  installDependencies(name, pending);
  if (running) {
    // Refresh the gh helper after an upgrade without restarting the daemon.
    serverEnv(prepareHome(name));
  } else {
    stop(state);
    if (state.version !== live.version) state = { ...state, version: live.version };
    if (!(await portFree(state.serverPort)) || !(await portFree(state.daemonPort))) {
      state = { ...state, ...(await pickPorts(name)) };
    }
    state = await launch(state);
  }
  const report = mirror(state, pending);
  if (!report.reloadFailed) writePending(owned.pending, []);
  const wrapper = writeWrapper(state);
  if (!report.failed.length) {
    state = {
      ...state,
      owner: thread,
      expiresAt: new Date(Date.now() + hours * 3600000).toISOString(),
    };
    writeState(state);
  }
  print(state, report, wrapper);
  return report.failed.length ? 1 : 0;
}

function remove(state: State): void {
  const { dir } = dirs(state.name);
  assertOwnedLayout(state.name);
  stop(state);
  // bb copies read-only skill files into its data directory.
  run("chmod", ["-R", "u+w", dir]);
  rmSync(dir, { recursive: true, force: true });
}

function status(): number {
  const name = SHARED;
  const state = readState(name);
  if (!state) {
    console.log("no shared BB yet");
    return 0;
  }
  const unit = unitName(name);
  const unitState = unitStatus(unit);
  const memory = Number(systemctl(["show", "-p", "MemoryCurrent", "--value", unit]).stdout);
  const running =
    state.layout !== LAYOUT
      ? "older launcher: data kept; stop it yourself (`down` explains)"
      : !unitState
        ? "unknown: systemd did not answer"
        : stopped(unitState)
          ? "stopped"
          : `running ${unit}, ${Math.round((memory || 0) / 2 ** 20)} MB`;
  const holder = state.owner
    ? `${state.owner} in ${state.checkout} until ${state.expiresAt}`
    : "none";
  const expired = state.expiresAt && Date.parse(state.expiresAt) <= Date.now();
  const busy = !run("flock", ["-xn", join(dirs(name).dir, "transfer.lock"), "true"]).ok;
  console.log(
    `${name}  ${serverUrl(state)}  owner ${holder}${expired ? " (expired)" : ""}  ${running}${busy ? "  transfer or CLI busy" : ""}`,
  );
  return 0;
}

function gc(): number {
  readLive();
  for (const name of instanceNames()) {
    const state = readState(name)!;
    // An older layout is never collected: it may still run outside any unit.
    if (name === SHARED || state.layout !== LAYOUT) continue;
    const status = unitStatus(unitName(name));
    if (!status || !stopped(status) || !state.owner) continue;
    let archived = false;
    try {
      const shown = liveRead<{ thread: { archivedAt?: number | null } }>([
        "thread",
        "show",
        state.owner,
        "--json",
      ]);
      archived = Boolean(shown.thread.archivedAt);
    } catch (error) {
      // Only a thread bb says is gone counts; any other failure keeps the instance.
      archived = /thread_not_found|Thread not found/.test((error as Error).message);
    }
    if (!archived) continue;
    try {
      remove(state);
      console.log(`removed ${name} (owner ${state.owner} is archived or gone)`);
    } catch (error) {
      console.log(`kept ${name}: ${(error as Error).message}`);
    }
  }
  return 0;
}

export function parseArgs(argv: string[]): { command: string; name: string; hours: number } {
  const [command = "", ...rest] = argv;
  let name = SHARED;
  let hours = 1;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === "--name") name = rest[++i] ?? "";
    else if (rest[i] === "--hours") hours = Number(rest[++i]);
    else throw new Error(`unknown argument ${rest[i]}`);
  }
  if (!["up", "sync", "release", "status", "down", "gc"].includes(command)) {
    throw new Error("usage: bun scripts/test-instance.ts up|sync|release|status [--hours <n>]");
  }
  if (!/^[\w-]+$/.test(name)) throw new Error("invalid instance name");
  if (command === "down" && name === SHARED)
    throw new Error("use release to leave the shared BB running");
  if (command !== "down" && name !== SHARED) throw new Error("only the shared BB can be reserved");
  if (!(hours >= 1 / 60 && hours <= 24)) throw new Error("--hours takes 1 minute to 24 hours");
  return { command, name, hours };
}

export async function main(argv: string[]): Promise<number> {
  const { command, name, hours } = parseArgs(argv);
  if (command !== "status" && process.platform !== "linux") {
    throw new Error(
      "test-instance runs on Linux only: on macOS its processes would share the login Keychain, and nothing could confirm they exited before data is deleted. Run, and clean up, instances on a Linux host; connect the Mac (or its iOS simulator) to that server.",
    );
  }
  if (command !== "status" && !systemdUserAvailable()) {
    throw new Error(
      "test-instance needs a systemd user manager (systemctl --user), whose unit owns every instance process",
    );
  }
  if (command === "status") return status();
  if (command === "gc") return gc();
  if (command === "down") {
    const state = readState(name);
    if (!state) {
      console.log(`no instance ${name}`);
      return 0;
    }
    remove(state);
    console.log(`removed ${name}`);
    return 0;
  }
  if (command !== "up" && command !== "sync" && command !== "release")
    throw new Error("unknown command");
  assertOwnedLayout(name);
  return withTransferLock(dirs(name).dir, () => transfer(command, hours));
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: Error) => {
      console.error(error.message);
      process.exit(1);
    },
  );
}
