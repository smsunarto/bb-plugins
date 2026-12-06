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
 * failures, refusals and restarts. A pull request found for the session is
 * recorded the same way before it is linked.
 *
 * Best effort: thoughts and steps stream at most one per STEP_INTERVAL_MS per
 * session, the newest one, held only in memory. One that fails, that the rate
 * gate refuses, or that is waiting when bb stops is dropped, never retried.
 * After a start, a session already running reads its history for finals only,
 * until it has caught up: its steps from then are history, not news.
 *
 * The conversation: what a prompt or a bb interaction owes Linear (a stop's
 * response, an elicitation, a notice) moves into the final slot once the
 * thread's events are read up to now, so it lands after the turn ends that
 * came before it. A turn a stop silenced streams nothing and posts no final.
 * While a turn runs with nothing pending, a heartbeat `thought` goes out after
 * HEARTBEAT_MS without activity, so Linear never marks the session stale (30
 * minutes).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { z } from "zod";
import {
  type EventRow,
  failureFinal,
  finalContent,
  isQuiet,
  readPage,
  type Step,
} from "./activities.ts";
import { addSessionUrls, createActivity, postActivity } from "./agent-api.ts";
import { classifyInteraction, type PendingInteraction } from "./conversation.ts";
import type { SessionRow } from "./session-store.ts";
import { backoffMs, errorText, fromLinear, isTransient, StepFailed } from "./steps.ts";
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
/**
 * A running turn with no activity for this long gets a heartbeat thought:
 * well inside the 30 minutes after which Linear marks a session stale.
 */
export const HEARTBEAT_MS = 20 * 60_000;
/** A heartbeat that failed or was refused is tried again after this. */
const HEARTBEAT_RETRY_MS = 60_000;
/**
 * Back-off after a failed read or final post: 2 s, 6 s, 18 s … at most 5
 * minutes, or an hour while Linear refuses the post (a start retries at once).
 */
const RETRY = { base: 2_000, max: 5 * 60_000, refusedMax: 60 * 60_000 };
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
  /** Sessions running when bb started that have not read up to now yet: no steps from history. */
  const catchingUp = new Set(store.runningSessionIds());
  /** A failed heartbeat's retry time, per session. */
  const beatRetryAt = new Map<string, number>();

  const readFailed = (what: string) => (error: unknown) =>
    new StepFailed({ message: `${what}: ${errorText(error)}`, retry: true });

  const backoff = (sessionId: string, refused = false) => {
    const count = failures.get(sessionId) ?? 0;
    failures.set(sessionId, count + 1);
    const max = refused ? RETRY.refusedMax : RETRY.max;
    return { delay: backoffMs(count, RETRY.base, max), first: count === 0 };
  };

  /**
   * Whether bb confirms the thread deleted, so its unread events are gone for
   * good. Any other answer, a failed question included, is "not confirmed".
   */
  const confirmedDeleted = (threadId: string) =>
    Effect.promise(() =>
      deps.sdk.threads.get({ threadId }).then(
        (thread) => thread.deletedAt != null,
        (error: unknown) => /thread_not_found|thread not found/i.test(errorText(error)),
      ),
    );

  /** Reads the thread once per bb start: one archived, deleted or failed while bb was away. */
  const checkStatus = (session: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      if (statusRead.has(session.sessionId)) return;
      const thread = yield* Effect.tryPromise({
        try: () => deps.sdk.threads.get({ threadId }),
        catch: readFailed("reading the thread"),
      });
      // `interaction.pending` is not replayed to a plugin that was not running.
      yield* reconcileInteractions(session, threadId);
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
   * Records a pending interaction of the session's thread, owing its
   * elicitation or its notice (conversation.ts decides which). One of a turn a
   * stop silenced is left to bb.
   */
  const recordInteraction = (
    session: SessionRow,
    interaction: PendingInteraction,
  ): string | null => {
    if (
      isQuiet(session, session.quietThroughSeq) &&
      interaction.turnId !== null &&
      interaction.turnId === session.turnId
    ) {
      return null;
    }
    const classified = classifyInteraction(interaction, session.threadUrl, deps.secrets());
    const inserted = store.insertInteraction(
      {
        interactionId: interaction.id,
        sessionId: session.sessionId,
        threadId: interaction.threadId,
        turnId: interaction.turnId ?? null,
        relay: classified.relay,
        reason: classified.reason,
        spec: classified.relay ? JSON.stringify(classified.spec) : null,
        reply: classified.relay ? classified.ask : classified.notice,
      },
      now(),
    );
    if (!inserted) return null;
    // A step waiting to stream would land after the question and hide it.
    pendingStep.delete(session.sessionId);
    return `Linear session ${session.sessionId}: bb interaction ${interaction.id} ${classified.relay ? "relayed as an elicitation" : `kept in bb (${classified.reason})`}`;
  };

  /**
   * Matches the session's interactions to what bb has pending now: new ones
   * are recorded, and open ones bb no longer has (answered in bb, or their
   * turn ended) are closed, so an answer from Linear goes on as a follow-up.
   */
  const reconcileInteractions = (session: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      const pending = yield* Effect.tryPromise({
        try: () => deps.sdk.threads.interactions.list({ threadId }),
        catch: readFailed("reading the thread's pending interactions"),
      });
      const ids = new Set(pending.map((interaction) => interaction.id));
      for (const open of store.openInteractions(session.sessionId)) {
        if (!ids.has(open.interactionId)) {
          store.setInteractionStatus(open.interactionId, "gone", now());
        }
      }
      for (const interaction of pending) {
        const recorded = recordInteraction(session, interaction);
        if (recorded !== null) yield* Effect.logInfo(recorded);
      }
    });

  /**
   * Posts the session's final activity when it is due. Only Linear having it
   * frees the slot; a failure or refusal sets its own retry time, which new
   * thread events never move.
   */
  const postFinal = (session: SessionRow & { finalKey: string; finalBody: string }) =>
    Effect.gen(function* () {
      if ((session.finalDueAt ?? 0) > now()) return false;
      const { content, signal } = finalContent(session.finalBody);
      // Linear has the activity no earlier than this: an answer to an
      // elicitation is one Linear wrote after it (conversation-store.ts `answerable`).
      const sentAt = now();
      const outcome = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: session.finalKey,
        content,
        ...(signal ? { signal } : {}),
      }).pipe(
        Effect.mapError((error) => fromLinear(error, `posting the ${content.type}`)),
        Effect.result,
      );
      if (outcome._tag === "Success") {
        store.finalPosted(session.sessionId, session.finalKey, sentAt, now());
        store.recordActivity(session.sessionId, content.type, now());
        store.noteWritten(session.sessionId);
        failures.delete(session.sessionId);
        return true;
      }
      const error = outcome.failure;
      const retry =
        error.retryAfterMs === undefined ? backoff(session.sessionId, !error.retry) : null;
      store.patchSession(
        session.sessionId,
        { finalDueAt: now() + (error.retryAfterMs ?? retry!.delay) },
        now(),
      );
      if (!error.retry) {
        store.noteRefusal(session.sessionId, `Linear refused ${error.message}`);
        yield* Effect.logError(
          `Linear session ${session.sessionId}: refused ${error.message}; retrying`,
        );
      } else if (retry?.first) {
        yield* Effect.logWarning(`Linear session ${session.sessionId}: ${error.message}; retrying`);
      }
      return false;
    });

  /** After a drain: a failure bb reported that no turn answered becomes the session's final. */
  const finishDrain = (sessionId: string) => {
    const session = store.session(sessionId);
    if (session === null || session.failedText === null) return;
    // A stopped turn's failure is answered by the stop's response.
    const answered = session.turnState === "failed" || isQuiet(session, session.quietThroughSeq);
    store.pumpPage(
      sessionId,
      {
        cursorSeq: session.cursorSeq,
        turnId: session.turnId,
        turnStartSeq: session.turnStartSeq,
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
        if (read.step !== null && !catchingUp.has(initial.sessionId)) {
          pendingStep.set(initial.sessionId, read.step);
        }
        if (events.length < PAGE) {
          store.finishPump(initial.sessionId, gen);
          finishDrain(initial.sessionId);
          catchingUp.delete(initial.sessionId);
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
      if (
        step === undefined ||
        session.finalKey !== null ||
        session.state !== "running" ||
        isQuiet(session, session.quietThroughSeq) ||
        store.openInteractions(session.sessionId).length > 0
      ) {
        // Silenced, or a person is asked: a step would end `awaitingInput`.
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

  /**
   * Posts due finals and reads the thread, in order, a bounded number of
   * rounds. A pending final needs nothing from bb, so it goes before the
   * thread's status is read.
   */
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
        const read = yield* readThread(session);
        if (read === "final") continue;
        if (read === "busy") return;
        // Read up to now: what the conversation owes goes next, in order.
        if (!store.slotReply(sessionId, now())) return;
        // A step read before the reply must not land after it.
        pendingStep.delete(sessionId);
      }
    });

  /**
   * Reads a running session's new thread events: `final` when a turn's end
   * was recorded, `busy` when more events came meanwhile, else `idle`.
   */
  const readThread = (session: SessionRow) =>
    Effect.gen(function* () {
      if (session.state !== "running" || session.threadId === null) return "idle" as const;
      yield* checkStatus(session, session.threadId);
      if (session.pumpGen <= session.pumpDoneGen) return "idle" as const;
      if (store.openInteractions(session.sessionId).length > 0) {
        yield* reconcileInteractions(session, session.threadId);
      }
      if ((yield* pump(session, session.threadId)) === "final") return "final" as const;
      const after = store.session(session.sessionId);
      // The drain answered a failure bb reported (`finishDrain`): post it now.
      if (after?.finalKey) return "final" as const;
      // Events arrived while reading: read them before a reply goes out.
      return after !== null && after.pumpGen > after.pumpDoneGen
        ? ("busy" as const)
        : ("idle" as const);
    });

  /**
   * When a heartbeat is due, or null: a turn runs, nothing waits on a person
   * or on Linear, and the stop did not silence it.
   */
  const heartbeatAt = (session: SessionRow) => {
    if (
      session.state !== "running" ||
      session.turnState !== "open" ||
      session.finalKey !== null ||
      isQuiet(session, session.quietThroughSeq) ||
      store.openInteractions(session.sessionId).length > 0
    ) {
      beatRetryAt.delete(session.sessionId);
      return null;
    }
    const last = Math.max(session.lastActivityAt ?? 0, session.ackAt ?? 0, session.createdAt);
    return Math.max(last + HEARTBEAT_MS, beatRetryAt.get(session.sessionId) ?? 0);
  };

  /**
   * Posts the heartbeat when due; returns when the next one is due. Best
   * effort, inside the workspace's rate gate; a failure is tried again a
   * minute later, well before the stale horizon.
   */
  const heartbeat = (session: SessionRow) =>
    Effect.gen(function* () {
      const at = heartbeatAt(session);
      if (at === null || at > now()) return at;
      const posted = yield* createActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: `beat:${now()}`,
        content: { type: "thought", body: "Still working on this in bb." },
        ephemeral: true,
      }).pipe(Effect.result);
      if (posted._tag === "Success") {
        beatRetryAt.delete(session.sessionId);
        store.recordActivity(session.sessionId, "thought", now());
        return now() + HEARTBEAT_MS;
      }
      beatRetryAt.set(session.sessionId, now() + HEARTBEAT_RETRY_MS);
      yield* Effect.logDebug(
        `Heartbeat for Linear session ${session.sessionId} failed: ${posted.failure._tag}`,
      );
      return now() + HEARTBEAT_RETRY_MS;
    });

  /** The mirror lane's step for one session. Sets its next deadline before it returns. */
  const step = (initial: SessionRow) =>
    Effect.gen(function* () {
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
      const stepAt = yield* streamStep(store.session(initial.sessionId) ?? session);
      const beatAt = yield* heartbeat(store.session(initial.sessionId) ?? session);
      const wants = [stepAt, beatAt].filter((at): at is number => at !== null);
      store.finishMirror(initial.sessionId, wants.length > 0 ? Math.min(...wants) : null, now());
    }).pipe(
      Effect.catchTag("StepFailed", (error) =>
        Effect.gen(function* () {
          const session = store.session(initial.sessionId) ?? initial;
          // An archived thread's events are kept: only a deleted one ends unread.
          if (
            session.threadGone &&
            session.threadId !== null &&
            (yield* confirmedDeleted(session.threadId))
          ) {
            failures.delete(session.sessionId);
            store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
            store.finishMirror(session.sessionId, null, now());
            yield* Effect.logWarning(
              `Linear session ${session.sessionId} ended: its thread was deleted (${error.message})`,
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

  /**
   * Links the session's recorded pull request `url`. A failure or refusal is
   * logged and the link tried again on the next pass, from the recorded URL.
   */
  const linkPullRequest = (session: SessionRow, url: string) => {
    const number = /\/pull\/(\d+)/.exec(url)?.[1];
    return addSessionUrls(session.organizationId, session.sessionId, [
      { label: number ? `Pull request #${number}` : "Pull request", url },
    ]).pipe(
      Effect.andThen(
        Effect.sync(() => {
          store.patchSession(session.sessionId, { prLinked: true }, now());
          store.noteWritten(session.sessionId);
        }),
      ),
      Effect.andThen(Effect.logInfo(`Linked ${url} to Linear session ${session.sessionId}`)),
      Effect.catch((error) => {
        if (!isTransient(error)) {
          store.noteRefusal(session.sessionId, `Linear refused linking ${url}: ${error.message}`);
        }
        return Effect.logWarning(
          `Linking ${url} to Linear session ${session.sessionId} failed: ${error._tag}: ${error.message}`,
        );
      }),
    );
  };

  /**
   * One pull request pass. Pull requests found earlier and not linked yet go
   * first, from their recorded URL, whatever a lookup says now. Then the least
   * recently checked eligible sessions are looked up, each by its own
   * environment, so every session gets its turn; a found pull request is
   * recorded before it is linked. Each link stands alone: one refused never
   * holds the others.
   */
  const pullRequests = Effect.gen(function* () {
    const unlinked = store.unlinkedPrs(PR_BATCH);
    store.markPrChecked(
      unlinked.map((session) => session.sessionId),
      now(),
    );
    for (const session of unlinked) yield* linkPullRequest(session, session.prUrl as string);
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
    // Every URL found is recorded before the first link goes out.
    const found = due.flatMap((session) => {
      const row = rows[session.environmentId as string];
      return row?.outcome === "available" ? [{ session, url: row.pullRequest.url }] : [];
    });
    for (const { session, url } of found)
      store.patchSession(session.sessionId, { prUrl: url }, now());
    for (const { session, url } of found) yield* linkPullRequest(session, url);
  });

  return {
    step,
    pullRequests,
    recordInteraction,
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
