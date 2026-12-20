/**
 * Runs the session lanes (sessions.ts, mirror.ts, inbox.ts) and the Hookdeck replay
 * (hookdeck-replay.ts): bb's thread events, the scheduler service, and the
 * tunnel's connect hook.
 *
 * The scheduler reads each lane's due rows from the database and runs each
 * row's step in its own fiber, with a separate permit pool per lane, so an
 * acknowledgement never waits behind a spawn and one slow thread never holds
 * another. It then sleeps until the earliest future deadline, or until a step
 * finishes or new work is logged. A row in flight is never picked twice.
 */
import { createActivity } from "./agent-api.ts";
import type { PluginRuntime } from "@bb-plugins/effect-bridge";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, FiberSet, Queue } from "effect";
import type { ReplayStatus } from "./cli.ts";
import type { TunnelStatus } from "./hookdeck.ts";
import { type ReplayTarget, replayMissed } from "./hookdeck-replay.ts";
import { sessionInbox } from "./inbox.ts";
import type { IssueApi } from "./issue-api.ts";
import { openingGate } from "./opening.ts";
import { outboundSessions, type StartInput } from "./outbound.ts";
import type { Linear } from "./linear.ts";
import type { Fetch } from "./linear-http.ts";
import { PR_POLL_MS, threadMirror } from "./mirror.ts";
import type { Lane, SessionRow } from "./session-store.ts";
import { sessionWorker } from "./sessions.ts";
import type { Settings } from "./settings.ts";
import { errorText } from "./steps.ts";
import type { Store } from "./store.ts";
import { MAX_AGE_MS } from "./webhook.ts";

/**
 * Steps run at once per lane. Acknowledgements are one quick Linear call;
 * starts spend seconds provisioning a worktree; mirror and inbox steps are per
 * session, the inbox's quick bb calls (stop, send); a follow-up's
 * acknowledgement is one Linear call.
 */
const PERMITS: Record<Lane, number> = {
  ack: 8,
  start: 4,
  mirror: 8,
  inbox: 8,
  stop: 8,
  promptAck: 8,
};
const DUE_COLUMN = {
  ack: "ackDueAt",
  start: "startDueAt",
  mirror: "mirrorDueAt",
  inbox: "inboxDueAt",
  stop: "stopDueAt",
  promptAck: "promptAckDueAt",
} as const;
const LANES = Object.keys(PERMITS) as Lane[];
/** The scheduler's longest sleep with nothing due. */
const IDLE_MS = 60_000;
/** A step that left its own deadline where it was (a bug) runs again after this, not at once. */
const STUCK_MS = 5_000;
/** Waits between failed replay sweeps while the tunnel stays connected; the last repeats. */
const REPLAY_BACKOFF_MS = [2_000, 10_000, 60_000, 300_000];

/** Waits until `wake` is offered or `ms` pass, then drops queued wakes. */
const waitFor = (wake: Queue.Queue<void>, ms: number) =>
  Effect.raceFirst(Queue.take(wake), Effect.sleep(Math.max(10, ms))).pipe(
    Effect.andThen(Queue.clear(wake)),
    Effect.asVoid,
  );

export interface SessionRuntimeDeps {
  store: Store;
  now: () => number;
  /** Current settings, kept fresh by the plugin's onChange. */
  settings: () => Settings;
  appUrl: () => string | null;
  /** Calls the Hookdeck API. */
  fetch: Fetch;
  issues: IssueApi;
  /** The linked-issue card's read of the thread is stale (rpc.ts). */
  linked: (threadId: string) => void;
  /** bb changed an issue (the move when a session starts): its card reads are stale (rpc.ts). */
  issueChanged: (organizationId: string, issueId: string) => void;
}

const closeSelf = (runtime: PluginRuntime<Linear>) => (organizationId: string, sessionId: string) =>
  runtime.fork(
    createActivity(
      organizationId,
      { sessionId, key: "ignored-self", content: { type: "response", body: "Tracked in bb." } },
      { stream: true },
    ).pipe(Effect.catch(() => Effect.void)),
  );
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

  const wakeQueue = Effect.runSync(Queue.sliding<void>(1));
  const wake = () => {
    Queue.offerUnsafe(wakeQueue, undefined);
  };
  /** Threads of running sessions: bb's per-thread events cost one set lookup otherwise. */
  const runningThreads = new Set<string>();
  let prNextAt = 0;
  const prSoon = (ms: number) => {
    prNextAt = Math.min(prNextAt, now() + ms);
  };

  const openings = openingGate();
  const mirror = threadMirror({ sdk: bb.sdk, store, now, secrets, openings });
  /** A session now has a running thread: mirror it, and show its card. */
  const track = (session: SessionRow) => {
    if (session.threadId !== null) {
      runningThreads.add(session.threadId);
      deps.linked(session.threadId);
    }
    store.notePump(session.sessionId, now());
    // Follow-ups and a stop that waited for the thread go now.
    store.wakeInbox(session.sessionId, now());
    // A new thread may reuse a branch that already has a pull request.
    prSoon(2_000);
    wake();
  };
  const worker = sessionWorker({
    closeSelf: closeSelf(runtime),
    sdk: bb.sdk,
    store,
    now,
    settings: deps.settings,
    appUrl,
    secrets,
    track,
    issueChanged: deps.issueChanged,
    openings,
  });
  // A create a previous run of the plugin had in flight has an unknown
  // outcome: hold nothing for it. Here, before any start is admitted, and not
  // in the scheduler, which bb restarts on its own while creates run.
  store.dropAllClaims();
  const startSession = outboundSessions({
    sdk: bb.sdk,
    store,
    issues: deps.issues,
    now,
    settings: deps.settings,
    appUrl,
    track,
    secrets,
    wake,
  });
  const inbox = sessionInbox({ sdk: bb.sdk, store, now, secrets });
  const steps: Record<Lane, (row: SessionRow) => Effect.Effect<void, never, Linear>> = {
    ack: worker.ack,
    start: worker.start,
    mirror: mirror.step,
    inbox: inbox.step,
    stop: inbox.stopStep,
    promptAck: inbox.acknowledgements,
  };

  const changed = (threadId: string, change: Parameters<typeof mirror.onThreadChange>[1]) => {
    if (mirror.onThreadChange(threadId, change)) wake();
  };
  bb.events.on("experimental_thread.events", ({ thread, sequence }) => {
    if (runningThreads.has(thread.id)) {
      changed(thread.id, { kind: "events", sequence, environmentId: thread.environmentId });
    }
  });
  bb.events.on("thread.idle", ({ thread }) => {
    if (!runningThreads.has(thread.id)) return;
    changed(thread.id, { kind: "idle" });
    // A PR is often opened at the end of a turn.
    prSoon(5_000);
  });
  bb.events.on("thread.failed", ({ thread, error }) => {
    if (runningThreads.has(thread.id)) changed(thread.id, { kind: "failed", error });
  });
  const gone = ({ thread }: { thread: { id: string } }) => {
    if (!runningThreads.delete(thread.id)) return;
    const session = store.sessionByThread(thread.id);
    if (session !== null) mirror.onGone(session);
    wake();
  };
  bb.events.on("interaction.pending", ({ thread, interaction }) => {
    if (!runningThreads.has(thread.id)) return;
    const session = store.sessionByThread(thread.id);
    if (session === null || session.state !== "running") return;
    const recorded = mirror.recordQuestion(session, interaction);
    if (recorded !== null) runtime.fork(Effect.logInfo(recorded));
    wake();
  });
  bb.events.on("thread.archived", gone);
  bb.events.on("thread.deleted", gone);

  /** Runs one row's step; afterwards the row must have moved its own deadline. */
  const runStep = (lane: Lane, row: SessionRow) => {
    const column = DUE_COLUMN[lane];
    const dispatched = row[column];
    return steps[lane](row).pipe(
      Effect.catchDefect((defect) =>
        Effect.logError(`Linear session ${row.sessionId} (${lane}) crashed: ${errorText(defect)}`),
      ),
      // Only a step that ran to its end; an interrupted one (bb stopping) left the row as it was on purpose.
      Effect.tap(() =>
        Effect.sync(() => {
          if (dispatched !== null && store.hasDeadline(row.sessionId, lane, dispatched)) {
            store.patchSession(row.sessionId, { [column]: now() + STUCK_MS }, now());
          }
        }),
      ),
    );
  };

  type Fibers = FiberSet.FiberSet<void, never>;
  const inFlight: Record<Lane, Set<string>> = {
    ack: new Set(),
    start: new Set(),
    mirror: new Set(),
    inbox: new Set(),
    stop: new Set(),
    promptAck: new Set(),
  };
  let prRunning = false;

  /** Starts the lane's due rows that are not in flight, up to its free permits. */
  const dispatch = (fibers: Fibers, lane: Lane, at: number) =>
    Effect.gen(function* () {
      const busy = inFlight[lane];
      const free = PERMITS[lane] - busy.size;
      if (free <= 0) return;
      const rows = store
        .dueSessions(lane, at, busy.size + free)
        .filter((row) => !busy.has(row.sessionId))
        .slice(0, free);
      for (const row of rows) {
        busy.add(row.sessionId);
        const done = Effect.sync(() => {
          busy.delete(row.sessionId);
          wake();
        });
        yield* FiberSet.run(fibers, runStep(lane, row).pipe(Effect.ensuring(done)));
      }
    });

  /** Starts the pull request pass when it is due and none runs. */
  const pullRequestPass = (fibers: Fibers, at: number) =>
    Effect.gen(function* () {
      if (prRunning || at < prNextAt) return;
      prRunning = true;
      prNextAt = at + PR_POLL_MS;
      const done = Effect.sync(() => {
        prRunning = false;
      });
      yield* FiberSet.run(
        fibers,
        mirror.pullRequests.pipe(
          Effect.catch((error) => Effect.logWarning(error.message)),
          Effect.ensuring(done),
        ),
      );
    });

  /**
   * How long to sleep after dispatching at `at`: until the earliest deadline
   * after it. Ones at or before it were dispatched, or wait for a permit, and
   * a step's end wakes the loop. Dispatch and this use the same `at`, so no
   * deadline falls between "due" and "future".
   */
  const sleepMs = (at: number) => {
    const deadlines = [...LANES.map((lane) => store.nextDueAt(lane, at)), prNextAt].filter(
      (deadline): deadline is number => deadline !== null && deadline > at,
    );
    return deadlines.length === 0 ? IDLE_MS : Math.min(IDLE_MS, Math.min(...deadlines) - at);
  };

  const scheduler = Effect.scoped(
    Effect.gen(function* () {
      const fibers = yield* FiberSet.make<void, never>();
      // Nothing is replayed to a plugin that was not running: every running
      // session reads its thread again.
      store.wakeOnStart(now());
      for (const id of store.runningThreadIds()) runningThreads.add(id);
      while (true) {
        while (worker.ingest() > 0) {}
        for (const problem of worker.drainProblems()) yield* Effect.logError(problem);
        const at = now();
        for (const lane of LANES) yield* dispatch(fibers, lane, at);
        yield* pullRequestPass(fibers, at);
        yield* waitFor(wakeQueue, sleepMs(at));
      }
    }),
  );

  bb.background.service("session-scheduler", { start: runtime.service(scheduler) });

  // Each time the tunnel connects, ask Hookdeck for what it dropped while it was
  // not. Sweeps repeat while the tunnel stays connected until one ends clean: a
  // failed sweep backs off, a capped one continues at once, one that left
  // requests unsettled or unconfirmed comes back for them, and a reconnect
  // during a sweep queues one more.
  let replay: ReplayStatus | null = null;
  let connected: { pid: number; target: ReplayTarget } | null = null;
  let sweeping = false;
  let rerun = false;
  /** Ends a back-off or revisit wait early when the tunnel connects again. */
  const replayWake = Effect.runSync(Queue.sliding<void>(1));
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
        yield* waitFor(replayWake, delay);
      } else if (result.more || rerun) {
        failures = 0;
      } else if (result.revisitAt !== null) {
        // Requests not settled yet, or a retry Hookdeck did not confirm.
        failures = 0;
        yield* waitFor(replayWake, Math.max(1_000, result.revisitAt - now()));
      } else {
        return;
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
    connected = { pid, target: { apiKey, ...next.connection, connectedAt: now() } };
    if (sweeping) {
      rerun = true;
      Queue.offerUnsafe(replayWake, undefined);
      return;
    }
    sweeping = true;
    runtime.fork(sweepWhileConnected);
  };
  return {
    /** Wakes the scheduler after the listener logs an event. */
    wake,
    secrets,
    /** `bb linear session start` (outbound.ts). */
    startSession: (input: StartInput) => startSession(input, (effect) => runtime.run(effect)),
    onTunnel,
    replay: () => replay,
  };
}
