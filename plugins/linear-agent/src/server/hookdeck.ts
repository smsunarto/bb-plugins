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
 * destination. The same run also listens on the OAuth Source, which forwards
 * Linear's install redirect (a GET with `code` and `state`) to the same
 * listener. A problem with the OAuth Source never stops webhooks: the CLI then
 * listens on the webhook Source alone and status shows why.
 *
 * Forwarded URLs carry the redirect's `code` and `state`, so every CLI line
 * has its query strings removed before it is logged or parsed. Health comes first from the process: it runs or it exited.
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
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { experimental_hostToolchain as hostToolchain } from "@get-bb/plugin-sdk/process";
import { Effect, Fiber, Option, Schema, Stream, SubscriptionRef } from "effect";
import { ensureConnection, ensureOAuthSource } from "./hookdeck-api.ts";
import { DEFAULT_CONNECTION } from "./settings.ts";

/** What the tunnel needs; null while unconfigured or before the listener is up. */
export interface TunnelConfig {
  apiKey: string;
  source: string;
  /** The Source Linear's OAuth redirect goes to. */
  oauthSource: string;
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
  /** The OAuth Source URL: the callback URL to register on the Linear OAuth app. */
  oauthSourceUrl: string | null;
  /** Why the OAuth Source is not set up, so the CLI listens on the webhook Source alone. */
  oauthError: string | null;
  /** The OAuth connection setup last verified; null while it is not usable. */
  oauthConnectionId: string | null;
  /**
   * The OAuth connection the running CLI bound at its start. The CLI binds
   * connection ids for its whole run (hookdeck-cli v3.2.0
   * pkg/listen/proxy/proxy.go), so a recreated connection needs a restart.
   */
  oauthBoundConnectionId: string | null;
  /** Whether the running CLI delivers the verified OAuth connection: what install needs. */
  oauthListening: boolean;
  /** The Source and connection ids the CLI listens on, once set up. */
  connection: { sourceId: string; connectionId: string } | null;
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
  /** How often a ready OAuth Source is checked again; OAUTH_RECHECK_MS when absent. Tests shorten it. */
  oauthRecheckMs?: number;
}

/** `status` with `oauthListening` derived from the bound and the verified OAuth connection. */
const withListening = (status: TunnelStatus): TunnelStatus => ({
  ...status,
  oauthListening:
    status.oauthBoundConnectionId !== null &&
    status.oauthBoundConnectionId === status.oauthConnectionId,
});

/** Waits after the CLI exits or is missing: 2, 4, 8 … seconds, at most a minute. */
export const restartDelayMs = (failures: number) =>
  Math.min(2_000 * 2 ** Math.max(0, failures - 1), 60_000);
/**
 * Waits before setting up the OAuth Source again while the CLI listens on the
 * webhook Source alone: 5, 10, 20 … seconds, at most 5 minutes.
 */
export const oauthRetryDelayMs = (attempt: number) =>
  Math.min(5_000 * 2 ** Math.max(0, attempt - 1), 5 * 60_000);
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

/**
 * Removes the query string of every URL in a CLI line: the CLI prints each
 * forwarded URL whole, and the OAuth redirect's query holds `code` and `state`.
 */
export const stripQueries = (line: string) =>
  line.replace(/(https?:\/\/[^\s?#"]*)\?[^\s"#]*/gu, "$1?[query-removed]");

/**
 * Applies one line of `hookdeck listen --output compact` output to `status`.
 * The Source URLs come from Hookdeck's API (`prepare`), never from output: the
 * CLI prints one per Source it listens on.
 */
export function readLine(status: TunnelStatus, raw: string, now: number): TunnelStatus {
  const line = raw.replace(ANSI, "").trim();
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
      pid !== null && (state.state === "starting" || state.state === "reconnecting")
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

/** Whether any process is in group `pgid`; EPERM means one is, owned by someone else. */
function groupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The run `runOnce` records while a CLI runs, so a later start can find it. */
const Recorded = Schema.Struct({ pgid: Schema.Int, config: Schema.String });
const decodeRecorded = Schema.decodeUnknownOption(Schema.fromJsonString(Recorded));

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a process in group `pgid` runs with `config` in its arguments.
 * `pgrep -g` reads that one group, on Linux and macOS alike; exit 1 means no
 * match, anything else is a failed inspection.
 */
const groupRunsConfig = (pgid: number, config: string) =>
  Effect.callback<boolean, Error>((resume, signal) => {
    execFile(
      "pgrep",
      ["-g", String(pgid), "-f", escapeRegex(config)],
      { signal, timeout: 10_000 },
      (error) => {
        if (error === null) return resume(Effect.succeed(true));
        if (error.code === 1) return resume(Effect.succeed(false));
        resume(Effect.fail(new Error(`pgrep failed: ${error.message.slice(0, 200)}`)));
      },
    );
  });

/**
 * Runs once when the tunnel service starts. Makes sure no `hookdeck listen` an
 * earlier bb run recorded still runs: kills
 * its process group if it is ours, and only then forgets the record. Returns
 * why not when that cannot be proven; the record stays for the next attempt,
 * since a second CLI on the same connection would split the deliveries.
 */
const clearOrphan = (directory: string): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const pidFile = join(directory, "listen.pid");
    let raw: string;
    try {
      raw = readFileSync(pidFile, "utf8");
    } catch (error) {
      // Only a missing file proves there is no record.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      return `could not read the record of an earlier run (${pidFile}): ${(error as Error).message}`;
    }
    const recorded = decodeRecorded(raw);
    // An undecodable record may still stand for a running CLI (the plugin writes
    // records atomically, so it is not ours as written): it blocks until someone
    // stops that CLI and deletes the record.
    if (Option.isNone(recorded) || recorded.value.pgid <= 1) {
      return `the record of an earlier run (${pidFile}) is unreadable, so whether its hookdeck listen still runs is unknown; stop any hookdeck listen using ${directory}, then delete the record`;
    }
    const { pgid, config } = recorded.value;
    if (groupExists(pgid)) {
      const ours = yield* Effect.result(groupRunsConfig(pgid, config));
      if (ours._tag === "Failure") {
        return `could not check whether the hookdeck listen of an earlier run (process group ${pgid}) still runs: ${ours.failure.message}`;
      }
      if (ours.success) {
        signalGroup(pgid, "SIGKILL");
        for (let i = 0; i < 40 && groupExists(pgid); i += 1) yield* Effect.sleep(50);
        if (groupExists(pgid))
          return `the hookdeck listen of an earlier run (process group ${pgid}) did not stop`;
      }
    }
    rmSync(pidFile, { force: true });
    return null;
  });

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
  return Effect.callback<string | null>((resume, signal) => {
    execFile(
      command,
      ["--version"],
      { env: childEnv(directory), timeout: 10_000, signal },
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
function listenArgs(config: TunnelConfig, configFile: string, oauth: boolean): string[] {
  return [
    "listen",
    String(config.port),
    // The connection name below picks the plugin's connection on each Source.
    oauth ? `${config.source},${config.oauthSource}` : config.source,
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

interface Exit {
  code: number | null;
  signal: string | null;
}

/**
 * Runs one `hookdeck listen` until it exits; interrupting it stops the CLI's
 * process group first. The API key goes in the child's environment only,
 * never its argv.
 */
const runOnce = (
  deps: TunnelDeps,
  tracker: Tracker,
  config: TunnelConfig,
  command: string,
  /** The OAuth connection to bind too, or null for the webhook Source alone. */
  oauth: string | null,
): Effect.Effect<Exit> =>
  Effect.scoped(
    Effect.gen(function* () {
      const redact = (line: string) => stripQueries(line.split(config.apiKey).join("[redacted]"));
      const configFile = configFor(deps.directory, config.apiKey);
      const pidFile = join(deps.directory, "listen.pid");
      // The exit and error listeners go on in the same tick as spawn(): Node
      // emits a spawn failure on the next tick, and unheard it would throw.
      const { child, exit } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const process = spawn(command, listenArgs(config, configFile, oauth !== null), {
            stdio: ["ignore", "pipe", "pipe"],
            // Its own process group, which stop() signals as a whole.
            detached: true,
            env: childEnv(deps.directory, config.apiKey),
          });
          const exit = new Promise<Exit & { error?: string }>((resolve) => {
            process.once("error", (error) =>
              resolve({ code: null, signal: null, error: redact(error.message).slice(0, 500) }),
            );
            process.once("exit", (code, signal) => resolve({ code, signal }));
          });
          return { child: process, exit };
        }),
        ({ child: process }) =>
          stop(process).pipe(
            Effect.andThen(
              Effect.sync(() => {
                rmSync(pidFile, { force: true });
                // An exited CLI delivers nothing, the OAuth redirect included.
                tracker.set(withListening({ ...tracker.get(), oauthBoundConnectionId: null }));
              }),
            ),
          ),
      );
      if (child.pid !== undefined) {
        // Written whole and renamed into place, so a crash never leaves half a record.
        const temporary = `${pidFile}.tmp`;
        writeFileSync(temporary, JSON.stringify({ pgid: child.pid, config: configFile }), {
          mode: 0o600,
        });
        renameSync(temporary, pidFile);
        tracker.set(
          withListening({
            ...tracker.get(),
            state: { state: "starting", pid: child.pid, since: deps.now() },
            oauthBoundConnectionId: oauth,
            lastError: null,
          }),
        );
      }
      // Released before the process is stopped, so nothing it prints while it
      // exits reaches the status of whatever runs next.
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          [child.stdout, child.stderr].map((stream) =>
            createInterface({ input: stream }).on("line", (line) => {
              const clean = redact(line);
              if (clean.trim() !== "") deps.log(clean);
              tracker.set(readLine(tracker.get(), clean, deps.now()));
            }),
          ),
        ),
        (readers) => Effect.sync(() => readers.forEach((reader) => reader.close())),
      );
      const outcome = yield* Effect.promise(() => exit);
      if (outcome.error !== undefined) {
        deps.log(`hookdeck: ${outcome.error}`);
        tracker.set({ ...tracker.get(), lastError: outcome.error });
      }
      return outcome;
    }),
  );

/** Finds or creates the OAuth Source (hookdeck-api.ts), with the key removed from any error. */
const setUpOAuth = (deps: TunnelDeps, config: TunnelConfig, destinationId: string) =>
  Effect.promise((signal) =>
    ensureOAuthSource(
      deps.fetch,
      {
        apiKey: config.apiKey,
        source: config.oauthSource,
        connection: config.connection,
        destinationId,
      },
      signal,
    ),
  ).pipe(
    Effect.map((oauth) =>
      oauth.ok
        ? oauth
        : { ok: false as const, error: oauth.error.split(config.apiKey).join("[redacted]") },
    ),
  );

/** A ready OAuth Source is checked again this often, so a connection paused or added later refuses installs. */
export const OAUTH_RECHECK_MS = 5 * 60_000;

/**
 * The OAuth Source's own loop, beside the webhook tunnel and never in its
 * way: sets the Source up, retrying with backoff, then checks it again every
 * OAUTH_RECHECK_MS. `ready` holds the verified connection's id, or null
 * while it is not usable; the status shows its URL or why not.
 */
const oauthLoop = (
  deps: TunnelDeps,
  tracker: Tracker,
  config: TunnelConfig,
  destinationId: () => string,
  ready: SubscriptionRef.SubscriptionRef<string | null>,
) =>
  Effect.gen(function* () {
    let attempt = 1;
    while (true) {
      const oauth = yield* setUpOAuth(deps, config, destinationId());
      tracker.set(
        withListening({
          ...tracker.get(),
          oauthSourceUrl: oauth.ok ? oauth.sourceUrl : null,
          oauthError: oauth.ok ? null : oauth.error,
          oauthConnectionId: oauth.ok ? oauth.connectionId : null,
        }),
      );
      yield* SubscriptionRef.set(ready, oauth.ok ? oauth.connectionId : null);
      if (oauth.ok) {
        attempt = 1;
        yield* Effect.sleep(deps.oauthRecheckMs ?? OAUTH_RECHECK_MS);
        continue;
      }
      if (attempt === 1) yield* Effect.logError(oauth.error);
      yield* Effect.sleep(oauthRetryDelayMs(attempt));
      attempt += 1;
    }
  });

/**
 * Runs the CLI until it exits. It binds the verified OAuth connection when
 * there is one, else listens on the webhook Source alone. It stops early with
 * "oauth-ready" when a verified OAuth connection appears that it did not bind,
 * such as a first one or a recreated one, so the lifecycle restarts it on it.
 */
const listen = (
  deps: TunnelDeps,
  tracker: Tracker,
  config: TunnelConfig,
  command: string,
  ready: SubscriptionRef.SubscriptionRef<string | null>,
) =>
  Effect.gen(function* () {
    const bound = yield* SubscriptionRef.get(ready);
    // `changes` replays the current value, so a change just before this is not missed.
    // A connection that turns unusable (null) needs no restart: install refuses meanwhile.
    const rebind = SubscriptionRef.changes(ready).pipe(
      Stream.filter((id) => id !== null && id !== bound),
      Stream.runHead,
      Effect.as("oauth-ready" as const),
    );
    return yield* Effect.raceFirst(runOnce(deps, tracker, config, command, bound), rebind);
  });

/** The status once `prepare` succeeded: the webhook Source's URL and connection. */
function preparedStatus(status: TunnelStatus, prepared: Ready): TunnelStatus {
  return { ...status, sourceUrl: prepared.sourceUrl, connection: prepared.connection };
}

type Ready = Extract<Prepared, { ok: true }>;

type Prepared =
  | {
      ok: true;
      command: string;
      sourceUrl: string;
      connection: { sourceId: string; connectionId: string };
      /** The webhook connection's CLI destination, which the OAuth connection reuses. */
      destinationId: string;
    }
  | { ok: false; state: "not-installed" | "setup-failed"; error: string };

/**
 * Finds a supported CLI and makes sure the plugin's webhook connection
 * exists; the OAuth Source is set up apart (oauthLoop), so it never delays
 * webhooks. Interrupting it aborts the check in flight.
 */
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
    const connection = yield* Effect.promise((signal) =>
      ensureConnection(
        deps.fetch,
        { apiKey: config.apiKey, source: config.source, connection: config.connection },
        signal,
      ),
    );
    if (!connection.ok) {
      const error = connection.error.split(config.apiKey).join("[redacted]");
      return { ok: false, state: "setup-failed", error } as const;
    }
    return {
      ok: true,
      command,
      sourceUrl: connection.sourceUrl,
      connection: { sourceId: connection.sourceId, connectionId: connection.connectionId },
      destinationId: connection.destinationId,
    } as const;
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

function exitLine(exit: Exit, lastError: string | null, delayMs: number): string {
  const why = lastError === null ? "" : `: ${lastError}`;
  const how = exit.signal ?? `code ${exit.code}`;
  return `hookdeck listen exited (${how})${why}; restarting in ${Math.round(delayMs / 1000)} s`;
}

const STOPPED: TunnelStatus = {
  state: { state: "stopped" },
  sourceUrl: null,
  oauthSourceUrl: null,
  oauthError: null,
  oauthConnectionId: null,
  oauthBoundConnectionId: null,
  oauthListening: false,
  connection: null,
  lastError: null,
  lastForward: null,
  restarts: 0,
};

/**
 * Everything one configuration does, until interrupted: prepare, run the CLI,
 * and restart it with backoff when it exits or cannot start. It starts from a
 * clean status, so nothing of an earlier configuration shows.
 */
const lifecycle = (
  deps: TunnelDeps,
  tracker: Tracker,
  config: TunnelConfig | null,
): Effect.Effect<never> =>
  Effect.gen(function* () {
    tracker.set({
      ...tracker.get(),
      sourceUrl: null,
      oauthSourceUrl: null,
      oauthError: null,
      oauthConnectionId: null,
      oauthBoundConnectionId: null,
      oauthListening: false,
      connection: null,
      lastError: null,
      lastForward: null,
      state: { state: "not-configured" },
    });
    if (config === null) return yield* Effect.never;
    let failures = 0;
    const backOff = () => {
      failures += 1;
      return restartDelayMs(failures);
    };
    const ready = yield* SubscriptionRef.make<string | null>(null);
    let oauthStarted = false;
    // Kept across an OAuth handover, so that restart repeats no setup.
    let prepared: Ready | null = null;
    while (true) {
      if (prepared === null) {
        tracker.set({ ...tracker.get(), state: { state: "setting-up", since: deps.now() } });
        const result = yield* prepare(deps, config);
        if (!result.ok) {
          const delay = backOff();
          tracker.set(blocked(tracker.get(), result, config.command, deps.now() + delay));
          if (failures === 1) yield* Effect.logError(result.error);
          yield* Effect.sleep(delay);
          continue;
        }
        prepared = result;
        tracker.set(preparedStatus(tracker.get(), prepared));
        if (!oauthStarted) {
          oauthStarted = true;
          // The latest webhook destination, should a later prepare recreate it.
          const destination = () => prepared?.destinationId ?? result.destinationId;
          yield* Effect.forkChild(oauthLoop(deps, tracker, config, destination, ready));
        }
      }
      const startedAt = deps.now();
      const exit = yield* listen(deps, tracker, config, prepared.command, ready);
      // A verified OAuth connection the CLI did not bind: it stopped, and binds it now.
      if (exit === "oauth-ready") continue;
      prepared = null;
      // A CLI that ran a while before exiting starts the backoff over.
      if (deps.now() - startedAt > 60_000) failures = 0;
      const delay = backOff();
      const status = tracker.get();
      tracker.set({
        ...status,
        restarts: status.restarts + 1,
        state: {
          state: "exited",
          code: exit.code,
          signal: exit.signal,
          retryAt: deps.now() + delay,
        },
      });
      yield* Effect.logWarning(exitLine(exit, status.lastError, delay));
      yield* Effect.sleep(delay);
    }
  });

/**
 * The tunnel service: runs the lifecycle of the configuration `config` holds,
 * until interrupted. Each change interrupts the running lifecycle, which
 * aborts its checks and stops its CLI before the next one starts, so the
 * latest configuration always wins and no two CLIs overlap. A lifecycle that
 * dies fails the service.
 */
export const runTunnel = (
  deps: TunnelDeps,
  config: SubscriptionRef.SubscriptionRef<TunnelConfig | null>,
) =>
  Effect.gen(function* () {
    mkdirSync(deps.directory, { recursive: true, mode: 0o700 });
    let status: TunnelStatus = { ...STOPPED, state: { state: "not-configured" } };
    const tracker: Tracker = {
      get: () => status,
      set: (next) => {
        status = next;
        deps.update(next);
      },
    };
    // Before any configuration counts: a CLI an earlier bb run left behind still
    // takes deliveries, whatever the key or the listener are now.
    for (let failures = 1; ; failures += 1) {
      const orphan = yield* clearOrphan(deps.directory);
      if (orphan === null) break;
      const delay = restartDelayMs(failures);
      tracker.set({
        ...status,
        lastError: orphan,
        state: { state: "setup-failed", error: orphan, retryAt: deps.now() + delay },
      });
      if (failures === 1) yield* Effect.logError(orphan);
      yield* Effect.sleep(delay);
    }
    while (true) {
      const current = yield* SubscriptionRef.get(config);
      const changed = SubscriptionRef.changes(config).pipe(
        Stream.filter((next) => next !== current),
        Stream.runHead,
      );
      // A lifecycle that dies (a defect) fails the service, as bb should see.
      yield* Effect.acquireUseRelease(
        Effect.forkChild(lifecycle(deps, tracker, current)),
        (fiber) => Effect.raceFirst(changed, Fiber.join(fiber)),
        (fiber) => Fiber.interrupt(fiber),
      );
    }
  }).pipe(Effect.ensuring(Effect.sync(() => deps.update(STOPPED))));
