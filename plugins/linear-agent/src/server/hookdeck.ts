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
 * Health comes first from the process: it runs or it exited. Parsed output
 * only adds detail (the Source URL, connected or reconnecting, the last
 * error), and a line it does not recognise never changes the state.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { experimental_hostToolchain as hostToolchain } from "@get-bb/plugin-sdk/process";
import { Effect, Stream, SubscriptionRef } from "effect";
import { WEBHOOK_PATH } from "./settings.ts";

/** What the tunnel needs; null while unconfigured or before the listener is up. */
export interface TunnelConfig {
  apiKey: string;
  source: string;
  connection: string;
  command: string;
  port: number;
}

export type TunnelState =
  | { state: "not-configured" }
  | { state: "waiting-for-listener" }
  | { state: "starting"; pid: number; since: number }
  | { state: "connected"; pid: number; since: number }
  | { state: "reconnecting"; pid: number; since: number }
  | { state: "not-installed"; command: string; retryAt: number }
  | { state: "exited"; code: number | null; signal: string | null; retryAt: number }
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
    return {
      ...status,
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

/** Kills a `hookdeck listen` a crashed bb left running, if the pid is still ours. */
function killOrphan(directory: string): Effect.Effect<void> {
  const pidFile = join(directory, "listen.pid");
  return Effect.callback<void>((resume) => {
    let recorded: { pid: number; config: string };
    try {
      recorded = JSON.parse(readFileSync(pidFile, "utf8")) as typeof recorded;
    } catch {
      return resume(Effect.void);
    }
    execFile("ps", ["-o", "args=", "-p", String(recorded.pid)], (error, stdout) => {
      if (!error && stdout.includes(recorded.config)) {
        try {
          process.kill(recorded.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
      rmSync(pidFile, { force: true });
      resume(Effect.void);
    });
  });
}

function stop(child: ChildProcess): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    // A process that never started (spawn failed) has no pid and emits no exit.
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) {
      return resume(Effect.void);
    }
    const kill = setTimeout(() => child.kill("SIGKILL"), STOP_GRACE_MS);
    child.once("exit", () => {
      clearTimeout(kill);
      resume(Effect.void);
    });
    child.kill("SIGTERM");
  });
}

/** `hookdeck listen` forwarding the Source to the listener, in compact output. */
function listenArgs(config: TunnelConfig, configFile: string): string[] {
  return [
    "listen",
    String(config.port),
    config.source,
    ...(config.connection ? [config.connection] : []),
    "--path",
    WEBHOOK_PATH,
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
      // The exit and error listeners go on in the same tick as spawn(): Node
      // emits a spawn failure on the next tick, and unheard it would throw.
      const { child, exit } = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const process = spawn(command, listenArgs(config, configFile), {
            stdio: ["ignore", "pipe", "pipe"],
            env: hostToolchain.environment({
              HOME: join(deps.directory, "home"),
              HOOKDECK_API_KEY: config.apiKey,
              NO_COLOR: "1",
              TERM: "dumb",
            }),
          });
          const exit = new Promise<RunOutcome>((resolve) => {
            process.once("error", (error) => {
              deps.log(redact(`hookdeck: ${error.message}`));
              tracker.set({ ...tracker.get(), lastError: redact(error.message).slice(0, 500) });
              resolve({ restart: "exit", code: null, signal: null });
            });
            process.once("exit", (code, signal) => resolve({ restart: "exit", code, signal }));
          });
          return { child: process, exit };
        }),
        ({ child: process }) =>
          stop(process).pipe(
            Effect.andThen(
              Effect.sync(() => rmSync(join(deps.directory, "listen.pid"), { force: true })),
            ),
          ),
      );
      const exited = Effect.promise(() => exit);
      if (child.pid !== undefined) {
        writeFileSync(
          join(deps.directory, "listen.pid"),
          JSON.stringify({ pid: child.pid, config: configFile }),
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
    let status: TunnelStatus = {
      state: { state: "not-configured" },
      sourceUrl: null,
      lastError: null,
      lastForward: null,
      restarts: 0,
    };
    const tracker: Tracker = {
      get: () => status,
      set: (next) => {
        status = next;
        deps.update(next);
      },
    };
    let failures = 0;

    while (true) {
      const current = yield* SubscriptionRef.get(config);
      const changed = SubscriptionRef.changes(config).pipe(
        Stream.filter((next) => next !== current),
        Stream.runHead,
      );
      if (current === null) {
        tracker.set({ ...status, state: { state: "not-configured" } });
        yield* changed;
        failures = 0;
        continue;
      }
      const command = hostToolchain.resolve(current.command);
      if (command === null) {
        failures += 1;
        const delay = restartDelayMs(failures);
        tracker.set({
          ...status,
          state: { state: "not-installed", command: current.command, retryAt: deps.now() + delay },
        });
        if (failures === 1) {
          yield* Effect.logError(
            `Hookdeck CLI not found: ${current.command}. Install it or set hookdeckPath.`,
          );
        }
        yield* Effect.raceFirst(changed, Effect.sleep(delay));
        continue;
      }

      const startedAt = deps.now();
      const outcome = yield* runOnce(deps, tracker, current, command, changed);
      if (outcome.restart === "config") {
        failures = 0;
        continue;
      }
      // A CLI that ran a while before exiting starts the backoff over.
      failures = deps.now() - startedAt > 60_000 ? 1 : failures + 1;
      const delay = restartDelayMs(failures);
      const { code, signal } = outcome;
      tracker.set({
        ...status,
        restarts: status.restarts + 1,
        state: { state: "exited", code, signal, retryAt: deps.now() + delay },
      });
      yield* Effect.logWarning(
        `hookdeck listen exited (${signal ?? `code ${code}`})${status.lastError ? `: ${status.lastError}` : ""}; restarting in ${delay / 1000} s`,
      );
      yield* Effect.raceFirst(changed, Effect.sleep(delay));
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() =>
        deps.update({
          state: { state: "stopped" },
          sourceUrl: null,
          lastError: null,
          lastForward: null,
          restarts: 0,
        }),
      ),
    ),
  );
