/**
 * The Hookdeck tunnel: the plugin runs `hookdeck listen` so Linear's webhooks
 * reach the loopback listener without bb being public. Linear posts to a
 * Hookdeck Source; Hookdeck acknowledges it, and the CLI, connected outbound
 * over a websocket, forwards each event to 127.0.0.1:<port>/linear/webhook
 * with Linear's headers and body unchanged.
 *
 * Docs: https://hookdeck.com/docs/cli/listen and
 * https://hookdeck.com/docs/use-cases/test-debug-localhost. Output parsing
 * follows hookdeck-cli `pkg/listen/printer.go` and
 * `pkg/listen/proxy/renderer_simple.go` (commit a02b386).
 *
 * Before each run the plugin checks the CLI's version and makes sure its own
 * connection exists (hookdeck-api.ts), so the CLI never chooses or rewrites a
 * destination. Health comes first from the process: it runs or it exited.
 * Parsed output only adds detail (connected or reconnecting, the last
 * forward, the last error), and a line it does not recognise never changes
 * the state.
 *
 * The CLI runs in its own process group: npm installs start the native binary
 * from a Node launcher, and stopping only the launcher would leave the binary
 * forwarding with no one to stop it.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { experimental_hostToolchain as hostToolchain } from "@get-bb/plugin-sdk/process";
import { Effect, Stream, SubscriptionRef } from "effect";
import { ensureConnection } from "./hookdeck-api.ts";
import { DEFAULT_CONNECTION } from "./settings.ts";

/** What the tunnel needs; null while unconfigured or before the listener is up. */
export interface TunnelConfig {
  apiUrl: string;
  apiKey: string;
  source: string;
  connection: string;
  command: string;
  port: number;
}

export type TunnelState =
  | { state: "not-configured" }
  | { state: "waiting-for-listener" }
  /** Checking the CLI version and the Hookdeck connection before a start. */
  | { state: "setting-up"; since: number }
  | { state: "starting"; pid: number; since: number }
  | { state: "connected"; pid: number; since: number }
  | { state: "reconnecting"; pid: number; since: number }
  | { state: "not-installed"; command: string; retryAt: number }
  | { state: "exited"; code: number | null; signal: string | null; retryAt: number }
  /** The CLI is too old, or Hookdeck refused or mismatched the plugin's connection. */
  | { state: "setup-failed"; error: string; retryAt: number }
  | { state: "stopped" };

/** What `status` shows: the process state plus detail parsed from its output. */
export interface TunnelStatus {
  state: TunnelState;
  /** The Hookdeck Source URL: the webhook URL to give Linear. */
  sourceUrl: string | null;
  lastError: string | null;
  /** The last event the CLI forwarded: when, the listener's status, round-trip ms. */
  lastForward: { at: number; status: number; ms: number } | null;
  restarts: number;
}

export interface TunnelDeps {
  /** Calls the Hookdeck API. */
  fetch: typeof globalThis.fetch;
  /** The plugin's own files directory; the CLI's config and HOME live under it. */
  directory: string;
  now: () => number;
  /** Every CLI output line, with the API key removed. */
  log: (line: string) => void;
  /** Reports each status change. */
  update: (status: TunnelStatus) => void;
}

/** Waits after the CLI exits or is missing: 2, 4, 8 … seconds, at most a minute. */
export const restartDelayMs = (failures: number) =>
  Math.min(2_000 * 2 ** Math.max(0, failures - 1), 60_000);
/** How long SIGTERM gets before SIGKILL. */
const STOP_GRACE_MS = 3_000;
/**
 * The oldest CLI the plugin runs: from v2.6.0, compact output prints its
 * "Connected." line when piped (v2.5.0 printed it only to a terminal), and
 * `listen` logs in with HOOKDECK_API_KEY from v2.5.0.
 */
export const MIN_CLI_VERSION = [2, 6, 0] as const;

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\]8;[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

/** Applies one line of `hookdeck listen --output compact` output to `status`. */
export function readLine(status: TunnelStatus, raw: string, now: number): TunnelStatus {
  const line = raw.replace(ANSI, "").trim();
  const sourceUrl = /Requests? (?:to|sents to) → (https?:\/\/\S+)/u.exec(line)?.[1];
  if (sourceUrl) return { ...status, sourceUrl };
  const { state } = status;
  const pid = "pid" in state ? state.pid : null;
  if (pid !== null && line.startsWith("Connected.")) {
    return { ...status, state: { state: "connected", pid, since: now } };
  }
  if (pid !== null && line.includes("Connection lost, reconnecting")) {
    return { ...status, state: { state: "reconnecting", pid, since: now } };
  }
  const forward = /\[(\d{3})\] [A-Z]+ \S+ \((\d+)ms\)/u.exec(line);
  if (forward) {
    // A CLI that forwards is connected, whether or not it said so.
    const connected =
      pid !== null && state.state === "starting"
        ? { state: { state: "connected" as const, pid, since: now } }
        : {};
    return {
      ...status,
      ...connected,
      lastForward: { at: now, status: Number(forward[1]), ms: Number(forward[2]) },
    };
  }
  const error = /^(?:ERROR:|.*\[ERROR\]|.*level=(?:error|fatal))\s*(.*)$/u.exec(line);
  if (error) return { ...status, lastError: (error[1] || line).slice(0, 500) };
  return status;
}

const keyFile = (apiKey: string) =>
  `${createHash("sha256").update(apiKey).digest("hex").slice(0, 16)}.toml`;

/**
 * The CLI's config for this key. The CLI stores the login it exchanges the key
 * for, and a stored login outranks HOOKDECK_API_KEY, so each key gets its own
 * file and the files of earlier keys are deleted.
 */
function configFor(directory: string, apiKey: string): string {
  mkdirSync(join(directory, "home"), { recursive: true, mode: 0o700 });
  const wanted = keyFile(apiKey);
  for (const name of readdirSync(directory)) {
    if (name.endsWith(".toml") && name !== wanted) rmSync(join(directory, name), { force: true });
  }
  return join(directory, wanted);
}

/** Signals every process in group `pgid`; a group that is gone already is fine. */
function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // ESRCH: nothing left in the group.
  }
}

/**
 * Kills the `hookdeck listen` process group a crashed bb left running, if a
 * process in it still runs with this plugin's config file.
 */
function killOrphan(directory: string): Effect.Effect<void> {
  const pidFile = join(directory, "listen.pid");
  return Effect.callback<void>((resume) => {
    let recorded: { pgid: number; config: string };
    try {
      recorded = JSON.parse(readFileSync(pidFile, "utf8")) as typeof recorded;
    } catch {
      return resume(Effect.void);
    }
    if (!Number.isSafeInteger(recorded.pgid) || recorded.pgid <= 1) {
      rmSync(pidFile, { force: true });
      return resume(Effect.void);
    }
    execFile("ps", ["-eo", "pgid=,args="], (error, stdout) => {
      const ours =
        !error &&
        stdout.split("\n").some((row) => {
          const match = /^\s*(\d+)\s+(.*)$/u.exec(row);
          return Number(match?.[1]) === recorded.pgid && match?.[2]?.includes(recorded.config);
        });
      if (ours) signalGroup(recorded.pgid, "SIGKILL");
      rmSync(pidFile, { force: true });
      resume(Effect.void);
    });
  });
}

/** Stops the CLI's whole process group: SIGTERM, then SIGKILL after a grace period. */
function stop(child: ChildProcess): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    const pgid = child.pid;
    // A process that never started (spawn failed) has no pid and emits no exit.
    if (pgid === undefined) return resume(Effect.void);
    // The group leader may be gone while a process it started still runs.
    if (child.exitCode !== null || child.signalCode !== null) {
      signalGroup(pgid, "SIGKILL");
      return resume(Effect.void);
    }
    const kill = setTimeout(() => signalGroup(pgid, "SIGKILL"), STOP_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(kill);
      signalGroup(pgid, "SIGKILL");
      resume(Effect.void);
    });
    signalGroup(pgid, "SIGTERM");
  });
}

/** The child's environment: an allowlist, plus the API key when it needs one. */
const childEnv = (directory: string, apiKey?: string) =>
  hostToolchain.environment({
    HOME: join(directory, "home"),
    ...(apiKey === undefined ? {} : { HOOKDECK_API_KEY: apiKey }),
    NO_COLOR: "1",
    TERM: "dumb",
  });

/** Null when `command --version` runs and reports at least MIN_CLI_VERSION; else why not. */
function checkVersion(directory: string, command: string): Effect.Effect<string | null> {
  return Effect.callback<string | null>((resume) => {
    execFile(
      command,
      ["--version"],
      { env: childEnv(directory), timeout: 10_000 },
      (error, stdout, stderr) => {
        const found = /version v?(\d+)\.(\d+)\.(\d+)/u.exec(`${stdout}${stderr}`);
        if (found === null) {
          const why = error ? `: ${error.message.slice(0, 200)}` : "";
          return resume(Effect.succeed(`could not read the Hookdeck CLI version${why}`));
        }
        const version = found.slice(1, 4).map(Number);
        const index = version.findIndex((part, i) => part !== MIN_CLI_VERSION[i]);
        const supported = index === -1 || (version[index] ?? 0) > (MIN_CLI_VERSION[index] ?? 0);
        resume(
          Effect.succeed(
            supported
              ? null
              : `Hookdeck CLI ${version.join(".")} is too old; install v${MIN_CLI_VERSION.join(".")} or later`,
          ),
        );
      },
    );
  });
}

/**
 * `hookdeck listen` on the plugin's connection only, in compact output. No
 * `--path`: the connection's CLI destination already holds WEBHOOK_PATH.
 */
function listenArgs(config: TunnelConfig, configFile: string): string[] {
  return [
    "listen",
    String(config.port),
    config.source,
    config.connection || DEFAULT_CONNECTION,
    "--output",
    "compact",
    "--color",
    "off",
    "--device-name",
    "bb-linear-agent",
    "--hookdeck-config",
    configFile,
  ];
}

interface Tracker {
  get(): TunnelStatus;
  set(next: TunnelStatus): void;
}

type RunOutcome =
  | { restart: "config" }
  | { restart: "exit"; code: number | null; signal: string | null };

/**
 * Runs one `hookdeck listen` until it exits or `changed` fires, then stops it.
 * The API key goes in the child's environment only, never its argv.
 */
const runOnce = (
  deps: TunnelDeps,
  tracker: Tracker,
  config: TunnelConfig,
  command: string,
  changed: Effect.Effect<unknown>,
): Effect.Effect<RunOutcome> =>
  Effect.scoped(
    Effect.gen(function* () {
      const redact = (line: string) => line.split(config.apiKey).join("[redacted]");
      const configFile = configFor(deps.directory, config.apiKey);
      // Output and errors of a run that has been stopped are dropped: the next
      // run, maybe for another Source, owns the status by then.
      let live = true;
      // The exit and error listeners go on in the same tick as spawn(): Node
      // emits a spawn failure on the next tick, and unheard it would throw.
      const { child, exit } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const process = spawn(command, listenArgs(config, configFile), {
            stdio: ["ignore", "pipe", "pipe"],
            // Its own process group, which stop() signals as a whole.
            detached: true,
            env: childEnv(deps.directory, config.apiKey),
          });
          const exit = new Promise<RunOutcome>((resolve) => {
            process.once("error", (error) => {
              deps.log(redact(`hookdeck: ${error.message}`));
              if (live) {
                tracker.set({ ...tracker.get(), lastError: redact(error.message).slice(0, 500) });
              }
              resolve({ restart: "exit", code: null, signal: null });
            });
            process.once("exit", (code, signal) => resolve({ restart: "exit", code, signal }));
          });
          return { child: process, exit };
        }),
        ({ child: process }) =>
          Effect.sync(() => {
            live = false;
          }).pipe(
            Effect.andThen(stop(process)),
            Effect.andThen(
              Effect.sync(() => rmSync(join(deps.directory, "listen.pid"), { force: true })),
            ),
          ),
      );
      const exited = Effect.promise(() => exit);
      if (child.pid !== undefined) {
        writeFileSync(
          join(deps.directory, "listen.pid"),
          JSON.stringify({ pgid: child.pid, config: configFile }),
          { mode: 0o600 },
        );
        tracker.set({
          ...tracker.get(),
          state: { state: "starting", pid: child.pid, since: deps.now() },
          lastError: null,
        });
      }
      for (const stream of [child.stdout, child.stderr]) {
        createInterface({ input: stream }).on("line", (line) => {
          if (!live) return;
          const clean = redact(line);
          if (clean.trim() !== "") deps.log(clean);
          tracker.set(readLine(tracker.get(), clean, deps.now()));
        });
      }
      return yield* Effect.raceFirst(
        changed.pipe(Effect.as<RunOutcome>({ restart: "config" })),
        exited,
      );
    }),
  );

/** What a run is for: a change of any of these makes earlier detail wrong. */
const identityOf = (config: TunnelConfig | null) =>
  config === null
    ? null
    : JSON.stringify([
        createHash("sha256").update(config.apiKey).digest("hex"),
        config.apiUrl,
        config.source,
        config.connection,
      ]);

type Prepared =
  | { ok: true; command: string; sourceUrl: string }
  | { ok: false; state: "not-installed" | "setup-failed"; error: string };

/** Finds a supported CLI and makes sure the plugin's connection exists. */
const prepare = (deps: TunnelDeps, config: TunnelConfig): Effect.Effect<Prepared> =>
  Effect.gen(function* () {
    const command = hostToolchain.resolve(config.command);
    if (command === null) {
      return {
        ok: false,
        state: "not-installed",
        error: `Hookdeck CLI not found: ${config.command}. Install it or set hookdeckPath.`,
      } as const;
    }
    const tooOld = yield* checkVersion(deps.directory, command);
    if (tooOld !== null) return { ok: false, state: "setup-failed", error: tooOld } as const;
    const connection = yield* Effect.promise(() =>
      ensureConnection(deps.fetch, {
        apiUrl: config.apiUrl,
        apiKey: config.apiKey,
        source: config.source,
        connection: config.connection,
      }),
    );
    if (!connection.ok) {
      const error = connection.error.split(config.apiKey).join("[redacted]");
      return { ok: false, state: "setup-failed", error } as const;
    }
    return { ok: true, command, sourceUrl: connection.sourceUrl } as const;
  });

/** The status while `prepare` keeps the CLI from starting, until `retryAt`. */
function blocked(
  status: TunnelStatus,
  failure: Extract<Prepared, { ok: false }>,
  command: string,
  retryAt: number,
): TunnelStatus {
  if (failure.state === "not-installed") {
    return { ...status, state: { state: "not-installed", command, retryAt } };
  }
  return {
    ...status,
    lastError: failure.error,
    state: { state: "setup-failed", error: failure.error, retryAt },
  };
}

function exitLine(
  exit: { code: number | null; signal: string | null },
  lastError: string | null,
  delayMs: number,
): string {
  const why = lastError === null ? "" : `: ${lastError}`;
  const how = exit.signal ?? `code ${exit.code}`;
  return `hookdeck listen exited (${how})${why}; restarting in ${Math.round(delayMs / 1000)} s`;
}

const STOPPED: TunnelStatus = {
  state: { state: "stopped" },
  sourceUrl: null,
  lastError: null,
  lastForward: null,
  restarts: 0,
};

/**
 * The tunnel service: runs `hookdeck listen` for the config `config` holds,
 * restarting it when the config changes or the process exits, with backoff,
 * until interrupted.
 */
export const runTunnel = (
  deps: TunnelDeps,
  config: SubscriptionRef.SubscriptionRef<TunnelConfig | null>,
) =>
  Effect.gen(function* () {
    mkdirSync(deps.directory, { recursive: true, mode: 0o700 });
    yield* killOrphan(deps.directory);
    let status: TunnelStatus = { ...STOPPED, state: { state: "not-configured" } };
    const tracker: Tracker = {
      get: () => status,
      set: (next) => {
        status = next;
        deps.update(next);
      },
    };
    let failures = 0;
    let identity: string | null = null;
    const backOff = (changed: Effect.Effect<unknown>) => {
      failures += 1;
      const delay = restartDelayMs(failures);
      return { retryAt: deps.now() + delay, wait: Effect.raceFirst(changed, Effect.sleep(delay)) };
    };

    while (true) {
      const current = yield* SubscriptionRef.get(config);
      const changed = SubscriptionRef.changes(config).pipe(
        Stream.filter((next) => next !== current),
        Stream.runHead,
      );
      // Another key, Source or connection: the last Source URL and errors are not this one's.
      if (identityOf(current) !== identity) {
        identity = identityOf(current);
        failures = 0;
        status = { ...status, sourceUrl: null, lastError: null, lastForward: null };
      }
      if (current === null) {
        tracker.set({ ...status, state: { state: "not-configured" } });
        yield* changed;
        continue;
      }
      // Published before the checks, which can take seconds, so status never
      // shows the previous run as connected meanwhile.
      tracker.set({ ...status, state: { state: "setting-up", since: deps.now() } });
      const prepared = yield* prepare(deps, current);
      if (!prepared.ok) {
        const { retryAt, wait } = backOff(changed);
        tracker.set(blocked(status, prepared, current.command, retryAt));
        if (failures === 1) yield* Effect.logError(prepared.error);
        yield* wait;
        continue;
      }
      tracker.set({ ...status, sourceUrl: prepared.sourceUrl });

      const startedAt = deps.now();
      const outcome = yield* runOnce(deps, tracker, current, prepared.command, changed);
      if (outcome.restart === "config") {
        failures = 0;
        continue;
      }
      // A CLI that ran a while before exiting starts the backoff over.
      if (deps.now() - startedAt > 60_000) failures = 0;
      const { retryAt, wait } = backOff(changed);
      const { code, signal } = outcome;
      tracker.set({
        ...status,
        restarts: status.restarts + 1,
        state: { state: "exited", code, signal, retryAt },
      });
      yield* Effect.logWarning(exitLine(outcome, status.lastError, retryAt - deps.now()));
      yield* wait;
    }
  }).pipe(Effect.ensuring(Effect.sync(() => deps.update(STOPPED))));
