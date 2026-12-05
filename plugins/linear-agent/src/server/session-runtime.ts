/**
 * Wires the session worker (sessions.ts), the thread mirror (mirror.ts) and
 * the Hookdeck replay (hookdeck-replay.ts) into the plugin: bb's thread
 * events, the two background services, and the tunnel's connect hook.
 */
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, FiberSet, Queue, Semaphore } from "effect";
import type { ReplayStatus } from "./cli.ts";
import type { TunnelStatus } from "./hookdeck.ts";
import { type ReplayTarget, replayMissed } from "./hookdeck-replay.ts";
import type { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import { threadMirror } from "./mirror.ts";
import { sessionWorker } from "./sessions.ts";
import type { Settings } from "./settings.ts";
import type { Store } from "./store.ts";
import { MAX_AGE_MS } from "./webhook.ts";

/** Session events processed at once; each spends most of its time waiting on Linear or bb. */
const WORKER_CONCURRENCY = 4;
/** The worker's fallback poll, for events logged while it was busy or deferred ones. */
const WORKER_IDLE_MS = 5_000;
/** The mirror's fallback poll while it tracks threads. */
const MIRROR_IDLE_MS = 30_000;
/** Waits between failed replay sweeps while the tunnel stays connected; the last repeats. */
const REPLAY_BACKOFF_MS = [2_000, 10_000, 60_000, 300_000];

/** Waits until `wake` is offered or `ms` pass, then drops queued wakes. */
const waitFor = (wake: Queue.Queue<void>, ms: number) =>
  Effect.raceFirst(Queue.take(wake), Effect.sleep(Math.max(10, ms))).pipe(
    Effect.andThen(Queue.clear(wake)),
    Effect.asVoid,
  );

/**
 * The worker loop: hands every due event in the log to `process`, at most
 * WORKER_CONCURRENCY at once and one per session, so two copies of a
 * session's `created` event never run side by side.
 */
const runWorker = (
  store: Store,
  now: () => number,
  wake: Queue.Queue<void>,
  process: (
    event: ReturnType<Store["pendingEvents"]>[number],
  ) => Effect.Effect<void, never, Linear>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fibers = yield* FiberSet.make<void, never>();
      const permits = yield* Semaphore.make(WORKER_CONCURRENCY);
      const seqs = new Set<number>();
      const sessions = new Set<string>();
      while (true) {
        for (const event of store.pendingEvents(now(), 50)) {
          const key = event.agentSessionId;
          if (seqs.has(event.seq) || (key !== null && sessions.has(key))) continue;
          seqs.add(event.seq);
          if (key !== null) sessions.add(key);
          yield* FiberSet.run(
            fibers,
            Semaphore.withPermit(permits, process(event)).pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  seqs.delete(event.seq);
                  if (key !== null) sessions.delete(key);
                  Queue.offerUnsafe(wake, undefined);
                }),
              ),
            ),
          );
        }
        const retryAt = store.nextEventRetryAt();
        yield* waitFor(
          wake,
          retryAt === null ? WORKER_IDLE_MS : Math.min(WORKER_IDLE_MS, retryAt - now()),
        );
      }
    }),
  );

export interface SessionRuntimeDeps {
  store: Store;
  now: () => number;
  /** Current settings, kept fresh by the plugin's onChange. */
  settings: () => Settings;
  appUrl: () => string | null;
  /** Calls the Hookdeck API. */
  fetch: Fetch;
}

export function registerSessions(
  bb: BbPluginApi,
  runtime: PluginRuntime<Linear>,
  deps: SessionRuntimeDeps,
) {
  const { store, now, appUrl } = deps;
  /** Everything that must never reach Linear or a log: settings secrets and every token. */
  const secrets = () =>
    [
      deps.settings().clientSecret,
      deps.settings().webhookSecret,
      deps.settings().hookdeckApiKey,
      ...store.installations().flatMap((install) => [install.accessToken, install.refreshToken]),
    ].filter((value): value is string => typeof value === "string" && value.length > 0);

  const workerWake = Effect.runSync(Queue.sliding<void>(1));
  const mirrorWake = Effect.runSync(Queue.sliding<void>(1));
  const mirror = threadMirror({
    sdk: bb.sdk,
    store,
    now,
    secrets,
    wake: () => Queue.offerUnsafe(mirrorWake, undefined),
  });
  const worker = sessionWorker({
    sdk: bb.sdk,
    store,
    now,
    settings: deps.settings,
    appUrl,
    secrets,
    track: mirror.track,
    spend: mirror.charge,
  });

  bb.events.on("experimental_thread.events", ({ thread }) => mirror.onThreadEvents(thread));
  bb.events.on("thread.idle", ({ thread, lastAssistantText }) =>
    mirror.onTurnEnded(thread.id, { kind: "response", text: lastAssistantText }),
  );
  bb.events.on("thread.failed", ({ thread, error }) =>
    mirror.onTurnEnded(thread.id, { kind: "error", text: error }),
  );
  bb.events.on("thread.archived", ({ thread }) => mirror.onGone(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => mirror.onGone(thread.id));

  bb.background.service("session-worker", {
    start: runtime.service(runWorker(store, now, workerWake, worker.processEvent)),
  });

  bb.background.service("session-mirror", {
    start: runtime.service(
      Effect.gen(function* () {
        yield* mirror.reconcile;
        while (true) {
          yield* mirror.tick;
          const next = mirror.nextWakeAt();
          yield* waitFor(
            mirrorWake,
            next === null ? MIRROR_IDLE_MS : Math.min(MIRROR_IDLE_MS, next - now()),
          );
        }
      }),
    ),
  });

  // Each time the tunnel connects, ask Hookdeck for what it dropped while it was
  // not. Sweeps repeat while the tunnel stays connected until one ends clean: a
  // failed sweep backs off, a capped one continues at once, and a reconnect
  // during a sweep queues one more.
  let replay: ReplayStatus | null = null;
  let connected: { pid: number; target: ReplayTarget } | null = null;
  let sweeping = false;
  let rerun = false;
  const sweepWhileConnected = Effect.gen(function* () {
    for (let failures = 0; ;) {
      const current = connected;
      if (current === null) return;
      rerun = false;
      const { target } = current;
      const started = now();
      const result = yield* Effect.promise((signal) =>
        replayMissed({ fetch: deps.fetch, store, now, horizonMs: MAX_AGE_MS }, target, signal),
      );
      replay = { at: started, ...result };
      if (result.retried > 0) {
        yield* Effect.logInfo(`Asked Hookdeck to redeliver ${result.retried} missed webhook(s)`);
      }
      if (result.error !== null) {
        const delay = REPLAY_BACKOFF_MS[Math.min(failures, REPLAY_BACKOFF_MS.length - 1)]!;
        failures += 1;
        yield* Effect.logWarning(
          `Replaying missed Hookdeck deliveries failed: ${result.error}; retrying in ${Math.round(delay / 1000)} s`,
        );
        yield* Effect.sleep(delay);
      } else if (!result.more && !rerun) {
        return;
      } else {
        failures = 0;
      }
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        sweeping = false;
      }),
    ),
  );
  const onTunnel = (next: TunnelStatus) => {
    const state = next.state;
    const pid = state.state === "connected" ? state.pid : null;
    const apiKey = deps.settings().hookdeckApiKey;
    if (pid === null || next.connection === null || !apiKey) {
      connected = null;
      return;
    }
    if (connected?.pid === pid) return;
    connected = { pid, target: { apiKey, ...next.connection } };
    if (sweeping) {
      rerun = true;
      return;
    }
    sweeping = true;
    runtime.fork(sweepWhileConnected);
  };
  return {
    /** Wakes the worker after the listener logs an event. */
    wake: () => {
      Queue.offerUnsafe(workerWake, undefined);
    },
    onTunnel,
    replay: () => replay,
  };
}
