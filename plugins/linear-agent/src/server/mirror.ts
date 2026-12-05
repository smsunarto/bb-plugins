/**
 * The thread mirror: the mirror lane's step for one session, and the pull
 * request pass. Each step runs for one session alone, so a slow read never
 * holds another session or workspace.
 *
 * Exactly once: a session's final activity (the root turn's response or
 * error, or the error that ends the session) is recorded with the cursor that
 * reached it (session-store.ts `pumpPage`), posted under an id its key fixes
 * until Linear has it (agent-api.ts `postActivity`), and only then is the
 * thread read further. So every turn is answered once, in order, across
 * failures and restarts.
 *
 * Best effort: thoughts and steps stream at most one per STEP_INTERVAL_MS per
 * session, the newest one, held only in memory. One that fails, that the rate
 * gate refuses, or that is waiting when bb stops is dropped, never retried.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { z } from "zod";
import {
  type ActivityContent,
  type EventRow,
  failureFinal,
  readPage,
  type Step,
} from "./activities.ts";
import { addSessionUrls, createActivity, postActivity } from "./agent-api.ts";
import type { SessionRow } from "./session-store.ts";
import { backoffMs, errorText, fromLinear, StepFailed } from "./steps.ts";
import type { Store } from "./store.ts";

/** The event types the pump reads. `item/completed` carries agent messages too. */
const EVENT_TYPES = ["item/started", "item/completed", "turn/started", "turn/completed"] as const;
/** bb refuses a thread event page over 100 ("Thread event limit cannot exceed 100"). */
const PAGE = 100;
/** Pages read per step, so one very busy thread yields to the others; it stays due. */
const MAX_PAGES = 5;
/** Final activities posted per step at most; the session stays due for the rest. */
const MAX_FINALS = 3;
/** The gap between two streamed steps of one session. */
export const STEP_INTERVAL_MS = 5_000;
/** Back-off after a failed read or final post: 2 s, 6 s, 18 s … at most 5 minutes. */
const RETRY = { base: 2_000, max: 5 * 60_000 };
/**
 * Reads of an archived or deleted thread that may fail in a row (about four
 * minutes of back-off) before its session ends undrained: a deleted thread's
 * events are gone, and a passing failure must not lose an archived one's.
 */
const GONE_READ_ATTEMPTS = 5;
/** How often eligible sessions are asked about a pull request. */
export const PR_POLL_MS = 60_000;
/** Sessions stop looking for a PR this long after their last update. */
const PR_LOOKUP_WINDOW_MS = 7 * 24 * 60 * 60_000;
/** Environments asked about per pass: the github-pr-status RPC's limit. */
const PR_BATCH = 200;
const GITHUB_PR_STATUS = "bb--github-pr-status";

export interface MirrorDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads" | "plugins">;
  store: Store;
  now: () => number;
  secrets: () => readonly string[];
}

const PullRequestRows = z.record(
  z.string(),
  z.union([
    z.object({
      outcome: z.literal("available"),
      pullRequest: z.object({ number: z.number(), url: z.string(), title: z.string() }),
    }),
    z.object({ outcome: z.enum(["absent", "unavailable"]) }),
  ]),
);

export function threadMirror(deps: MirrorDeps) {
  const { store, now } = deps;
  /** Sessions whose thread status was read since bb started. */
  const statusRead = new Set<string>();
  /** In memory only, per session: the newest step not streamed yet, and when one last was. */
  const pendingStep = new Map<string, Step>();
  const lastStepAt = new Map<string, number>();
  /** Consecutive failures, for back-off; a restart starts over. */
  const failures = new Map<string, number>();

  const readFailed = (what: string) => (error: unknown) =>
    new StepFailed({ message: `${what}: ${errorText(error)}`, retry: true });

  const backoff = (sessionId: string) => {
    const count = failures.get(sessionId) ?? 0;
    failures.set(sessionId, count + 1);
    return { delay: backoffMs(count, RETRY.base, RETRY.max), first: count === 0 };
  };

  /** Reads the thread once per bb start: one archived, deleted or failed while bb was away. */
  const checkStatus = (session: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      if (statusRead.has(session.sessionId)) return;
      const thread = yield* Effect.tryPromise({
        try: () => deps.sdk.threads.get({ threadId }),
        catch: readFailed("reading the thread"),
      });
      statusRead.add(session.sessionId);
      if (thread.archivedAt || thread.deletedAt) {
        store.patchSession(session.sessionId, { threadGone: true }, now());
      }
      // Read fresh: bb's "thread failed" may have set the text while this read was out.
      if (thread.status === "error" && store.session(session.sessionId)?.failedText === null) {
        store.patchSession(session.sessionId, { failedText: "" }, now());
      }
    });

  /**
   * Posts the session's final activity when it is due. Linear having it, or
   * refusing it for good, frees the slot; a transient failure sets its own
   * retry time, which new thread events never move.
   */
  const postFinal = (session: SessionRow & { finalKey: string; finalBody: string }) =>
    Effect.gen(function* () {
      if ((session.finalDueAt ?? 0) > now()) return false;
      const content = JSON.parse(session.finalBody) as ActivityContent;
      const outcome = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: session.finalKey,
        content,
      }).pipe(
        Effect.mapError((error) => fromLinear(error, `posting the ${content.type}`)),
        Effect.result,
      );
      if (outcome._tag === "Success") {
        store.clearFinal(session.sessionId, session.finalKey, now());
        store.recordActivity(session.sessionId, content.type, now());
        failures.delete(session.sessionId);
        return true;
      }
      const error = outcome.failure;
      if (!error.retry) {
        store.clearFinal(session.sessionId, session.finalKey, now());
        store.patchSession(session.sessionId, { error: `Linear refused ${error.message}` }, now());
        yield* Effect.logError(`Linear session ${session.sessionId}: refused ${error.message}`);
        return true;
      }
      const retry = error.retryAfterMs === undefined ? backoff(session.sessionId) : null;
      store.patchSession(
        session.sessionId,
        { finalDueAt: now() + (error.retryAfterMs ?? retry!.delay) },
        now(),
      );
      if (retry?.first) {
        yield* Effect.logWarning(`Linear session ${session.sessionId}: ${error.message}; retrying`);
      }
      return false;
    });

  /** After a drain: a failure bb reported that no turn answered becomes the session's final. */
  const finishDrain = (sessionId: string) => {
    const session = store.session(sessionId);
    if (session === null || session.failedText === null) return;
    const answered = session.turnState === "failed";
    store.pumpPage(
      sessionId,
      {
        cursorSeq: session.cursorSeq,
        turnId: session.turnId,
        turnState: "failed",
        turnMessage: null,
        final: answered
          ? null
          : failureFinal(session.cursorSeq, session.failedText || null, deps.secrets()),
        clearFailed: true,
      },
      now(),
    );
  };

  /** Reads new thread events until drained, a root turn ends, or the page cap. */
  const pump = (initial: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      const gen = initial.pumpGen;
      let from = initial;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const events = (yield* Effect.tryPromise({
          try: () =>
            deps.sdk.threads.events.list({
              threadId,
              ...(from.cursorSeq > 0 ? { afterSeq: String(from.cursorSeq) } : {}),
              order: "asc",
              limit: String(PAGE),
              types: [...EVENT_TYPES],
            }),
          catch: readFailed("reading thread events"),
        })) as unknown as EventRow[];
        failures.delete(initial.sessionId);
        const read = readPage(events, from, deps.secrets());
        if (events.length > 0) {
          store.pumpPage(initial.sessionId, { ...read, clearFailed: false }, now());
        }
        if (read.final !== null) {
          pendingStep.delete(initial.sessionId);
          return "final" as const;
        }
        if (read.step !== null) pendingStep.set(initial.sessionId, read.step);
        if (events.length < PAGE) {
          store.finishPump(initial.sessionId, gen);
          finishDrain(initial.sessionId);
          return "drained" as const;
        }
        from = store.session(initial.sessionId) ?? from;
      }
      return "more" as const;
    });

  /** Streams the newest step if the throttle allows; returns when to try again, or null. */
  const streamStep = (session: SessionRow) =>
    Effect.gen(function* () {
      const step = pendingStep.get(session.sessionId);
      if (step === undefined || session.finalKey !== null || session.state !== "running") {
        pendingStep.delete(session.sessionId);
        return null;
      }
      const next = (lastStepAt.get(session.sessionId) ?? 0) + STEP_INTERVAL_MS;
      if (now() < next) return next;
      pendingStep.delete(session.sessionId);
      lastStepAt.set(session.sessionId, now());
      yield* createActivity(
        session.organizationId,
        { sessionId: session.sessionId, ...step },
        { stream: true },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => store.recordActivity(session.sessionId, step.content.type, now())),
        ),
        // Best effort: a failed or refused step is dropped.
        Effect.catch((error) =>
          Effect.logDebug(`Dropped a streamed step of ${session.sessionId}: ${error._tag}`),
        ),
      );
      return null;
    });

  /** Posts due finals and reads the thread, in order, a bounded number of rounds. */
  const advance = (sessionId: string) =>
    Effect.gen(function* () {
      for (let round = 0; round < MAX_FINALS + 1; round += 1) {
        const session = store.session(sessionId);
        if (session === null) return;
        if (session.finalKey !== null && session.finalBody !== null) {
          const posted = yield* postFinal({
            ...session,
            finalKey: session.finalKey,
            finalBody: session.finalBody,
          });
          if (!posted) return;
          continue;
        }
        if (session.state !== "running" || session.threadId === null) return;
        if (session.pumpGen <= session.pumpDoneGen) return;
        if ((yield* pump(session, session.threadId)) !== "final") return;
      }
    });

  /** The mirror lane's step for one session. Sets its next deadline before it returns. */
  const step = (initial: SessionRow) =>
    Effect.gen(function* () {
      if (initial.state === "running" && initial.threadId !== null) {
        yield* checkStatus(initial, initial.threadId);
      }
      yield* advance(initial.sessionId);
      const session = store.session(initial.sessionId);
      if (session === null) return;
      if (
        session.state === "running" &&
        session.threadGone &&
        session.finalKey === null &&
        session.pumpGen <= session.pumpDoneGen
      ) {
        // Archived or deleted, and everything it said is posted.
        store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
      }
      const wantAt = yield* streamStep(store.session(initial.sessionId) ?? session);
      store.finishMirror(initial.sessionId, wantAt, now());
    }).pipe(
      Effect.catchTag("StepFailed", (error) =>
        Effect.gen(function* () {
          const session = store.session(initial.sessionId) ?? initial;
          if (
            session.threadGone &&
            (failures.get(session.sessionId) ?? 0) + 1 >= GONE_READ_ATTEMPTS
          ) {
            failures.delete(session.sessionId);
            store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
            store.finishMirror(session.sessionId, null, now());
            yield* Effect.logWarning(
              `Linear session ${session.sessionId} ended: its thread is gone and unreadable (${error.message})`,
            );
            return;
          }
          const { delay, first } = backoff(session.sessionId);
          store.patchSession(session.sessionId, { mirrorDueAt: now() + delay }, now());
          if (first) {
            yield* Effect.logWarning(
              `Mirroring Linear session ${session.sessionId}: ${error.message}; retrying`,
            );
          }
        }),
      ),
    );

  /** Links one session's pull request; a refusal is logged and the session asked again later. */
  const linkPullRequest = (session: SessionRow, pr: { url: string; number: number }) =>
    addSessionUrls(session.organizationId, session.sessionId, [
      { label: `Pull request #${pr.number}`, url: pr.url },
    ]).pipe(
      Effect.andThen(
        Effect.sync(() => store.patchSession(session.sessionId, { prUrl: pr.url }, now())),
      ),
      Effect.andThen(Effect.logInfo(`Linked ${pr.url} to Linear session ${session.sessionId}`)),
      Effect.catch((error) =>
        Effect.logWarning(
          `Linking ${pr.url} to Linear session ${session.sessionId} failed: ${error._tag}: ${error.message}`,
        ),
      ),
    );

  /**
   * One pull request pass: the least recently checked eligible sessions, each
   * by its own environment, so every session gets its turn. Each link stands
   * alone: one refused never holds the others.
   */
  const pullRequests = Effect.gen(function* () {
    const due = store.prCandidates(now(), PR_LOOKUP_WINDOW_MS, PR_BATCH);
    if (due.length === 0) return;
    const keys = [...new Set(due.map((session) => session.environmentId as string))];
    const rows = yield* Effect.tryPromise({
      try: () =>
        deps.sdk.plugins.callRpc({
          pluginId: GITHUB_PR_STATUS,
          method: "pullRequests",
          input: { keys },
          outputSchema: PullRequestRows,
        }),
      catch: readFailed(`looking up pull requests through ${GITHUB_PR_STATUS}`),
    });
    store.markPrChecked(
      due.map((session) => session.sessionId),
      now(),
    );
    for (const session of due) {
      const row = rows[session.environmentId as string];
      if (row?.outcome === "available") yield* linkPullRequest(session, row.pullRequest);
    }
  });

  return {
    step,
    pullRequests,
    /** The thread has new events (or ended a turn, or failed): pump its session. */
    onThreadChange(
      session: SessionRow,
      change: { environmentId?: string | null; failed?: string | null },
    ) {
      if (change.environmentId && change.environmentId !== session.environmentId) {
        store.patchSession(session.sessionId, { environmentId: change.environmentId }, now());
      }
      if (change.failed !== undefined) {
        store.patchSession(session.sessionId, { failedText: change.failed ?? "" }, now());
      }
      store.notePump(session.sessionId, now());
    },
    /** The thread was archived or deleted: drain what it said, then the session ends. */
    onGone(session: SessionRow) {
      store.patchSession(session.sessionId, { threadGone: true }, now());
      store.notePump(session.sessionId, now());
    },
  };
}
