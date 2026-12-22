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
 * The conversation: what it owes Linear (a stop's response, a question's
 * elicitation) moves into the final slot once the thread's events are read
 * up to now, so it lands after the turn ends that came before it. After a
 * stop (`stopAt`) nothing of the thread is read or posted until a follow-up
 * goes (inbox.ts). While a turn runs with nothing pending, a heartbeat
 * `thought` goes out after HEARTBEAT_MS without activity, so Linear never
 * marks the session stale (30 minutes).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { z } from "zod";
import {
  type ActivityContent,
  type EventRow,
  failureFinal,
  type PlanRead,
  sessionSummary,
  readPage,
  type Step,
} from "./activities.ts";
import { addSessionUrls, createActivity, postActivity, setPlan } from "./agent-api.ts";
import { type PendingInteraction, questionNotice } from "./conversation.ts";
import { type OpeningGate, openingGate } from "./opening.ts";
import type { MirrorStatus, SessionRow } from "./session-store.ts";
import { publicUrl, withoutUrlCredentials } from "./settings.ts";
import { backoffMs, errorText, fromLinear, isTransient, StepFailed } from "./steps.ts";
import type { Store } from "./store.ts";

/**
 * The event types the pump reads. `item/completed` carries agent messages and
 * plans (`planSteps`) too; `turn/plan/updated` is the plan of older threads.
 */
const EVENT_TYPES = [
  "item/started",
  "item/completed",
  "turn/started",
  "turn/completed",
  "turn/plan/updated",
] as const;
/** bb refuses a thread event page over 100 ("Thread event limit cannot exceed 100"). */
const PAGE = 100;
/** Pages read per step, so one very busy thread yields to the others; it stays due. */
const MAX_PAGES = 5;
/** Final activities posted per step at most; the session stays due for the rest. */
const MAX_FINALS = 3;
/** The gap between two streamed steps of one session. */
export const STEP_INTERVAL_MS = 5_000;
/** The gap between two plan updates of one session; only the newest plan goes. */
export const PLAN_INTERVAL_MS = 10_000;
/** Times one plan is sent before it is dropped (a later plan is always sent). */
const PLAN_TRIES = 2;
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
  /** Shared with the ack lane: the acknowledgement and a final never on the wire together. */
  openings?: OpeningGate;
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

/**
 * The plan half of the mirror, per session and in memory only.
 */
function planMirror(now: () => number, secrets: MirrorDeps["secrets"]) {
  /**
   * Per session, in memory only: the newest plan not sent yet (with the tries
   * it had), the seq of the last plan sent, and when one last went. A plan is
   * only ever replaced by a newer one (a higher seq), and one session's plans
   * go out one at a time from its own mirror step, so a stale plan never goes
   * after a newer one.
   */
  const pendingPlan = new Map<string, PlanRead & { tries: number }>();
  const sentPlanSeq = new Map<string, number>();
  const lastPlanAt = new Map<string, number>();

  /** Keeps `plan` to send if it is newer than anything pending or sent. */
  const note = (sessionId: string, plan: PlanRead) => {
    const newest = Math.max(pendingPlan.get(sessionId)?.seq ?? 0, sentPlanSeq.get(sessionId) ?? 0);
    if (plan.seq > newest) pendingPlan.set(sessionId, { ...plan, tries: 0 });
  };

  /**
   * Sends the session's newest plan when the throttle allows; returns when to
   * try again, or null. Best effort, admitted as a streamed post: a failure is
   * tried once more at the next slot (an unanswered update may not have
   * landed), then dropped. Nothing goes while a stop holds the session silent.
   */
  const stream = (session: MirrorStatus) =>
    Effect.gen(function* () {
      const plan = pendingPlan.get(session.sessionId);
      if (plan === undefined) return null;
      if (session.state !== "running" || session.stopAt !== null) {
        pendingPlan.delete(session.sessionId);
        return null;
      }
      const next = (lastPlanAt.get(session.sessionId) ?? 0) + PLAN_INTERVAL_MS;
      if (now() < next) return next;
      lastPlanAt.set(session.sessionId, now());
      const sent = yield* setPlan(
        session.organizationId,
        session.sessionId,
        plan.entries,
        sessionSummary(session, secrets()),
      ).pipe(Effect.result);
      // A newer plan read while this one was out replaces it; this one is done either way.
      const current = pendingPlan.get(session.sessionId);
      if (sent._tag === "Success") {
        sentPlanSeq.set(
          session.sessionId,
          Math.max(sentPlanSeq.get(session.sessionId) ?? 0, plan.seq),
        );
        if (current?.seq === plan.seq) pendingPlan.delete(session.sessionId);
        return pendingPlan.has(session.sessionId) ? now() + PLAN_INTERVAL_MS : null;
      }
      if (current?.seq === plan.seq) {
        if (plan.tries + 1 >= PLAN_TRIES) pendingPlan.delete(session.sessionId);
        else pendingPlan.set(session.sessionId, { ...plan, tries: plan.tries + 1 });
      }
      yield* Effect.logDebug(
        `Plan update for Linear session ${session.sessionId} failed: ${sent.failure._tag}`,
      );
      return pendingPlan.has(session.sessionId) ? now() + PLAN_INTERVAL_MS : null;
    });

  return {
    note,
    stream,
    /** The session ended: nothing of its plan is kept. */
    forget(sessionId: string) {
      for (const map of [pendingPlan, sentPlanSeq, lastPlanAt]) map.delete(sessionId);
    },
    held: () => [...pendingPlan.keys(), ...sentPlanSeq.keys(), ...lastPlanAt.keys()],
  };
}

/** The gate the session runtime shares, or one of the mirror's own (tests build lanes alone). */
const openingsOf = (deps: MirrorDeps) => deps.openings ?? openingGate();

export function threadMirror(deps: MirrorDeps) {
  const { store, now } = deps;
  const openings = openingsOf(deps);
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
  const plans = planMirror(now, deps.secrets);

  /** The session ended: its in-memory state goes, so ended sessions hold none. */
  const forget = (sessionId: string) => {
    for (const map of [pendingStep, lastStepAt, failures, beatRetryAt]) {
      map.delete(sessionId);
    }
    statusRead.delete(sessionId);
    catchingUp.delete(sessionId);
    plans.forget(sessionId);
  };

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
      const pending = yield* Effect.tryPromise({
        try: () => deps.sdk.threads.interactions.list({ threadId }),
        catch: readFailed("reading the thread's pending questions"),
      });
      for (const interaction of pending) {
        const recorded = recordQuestion(session, interaction);
        if (recorded !== null) yield* Effect.logInfo(recorded);
      }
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
   * Owes Linear the elicitation for a pending bb interaction of the session's
   * thread, once (conversation.ts `questionNotice`). None while a stop holds
   * the session silent. Returns what to log.
   */
  const recordQuestion = (session: SessionRow, interaction: PendingInteraction) => {
    if (session.stopAt !== null) return null;
    const notice = questionNotice(interaction, session.threadUrl);
    if (!store.oweReply(session.sessionId, notice, now())) return null;
    // A step waiting to stream would land after the question and hide it.
    pendingStep.delete(session.sessionId);
    return `Linear session ${session.sessionId}: bb interaction ${interaction.id} posted as an elicitation`;
  };

  /**
   * Posts the session's final activity when it is due. Only Linear having it
   * frees the slot; a failure or refusal sets its own retry time, which new
   * thread events never move.
   */
  const postFinal = (session: SessionRow & { finalKey: string; finalBody: string }) =>
    Effect.gen(function* () {
      if ((session.finalDueAt ?? 0) > now()) return false;
      if (!openings.beginFinal(session.sessionId)) {
        // The opening acknowledgement is on the wire and lands first. No
        // deadline meanwhile; the ack lane makes the final due once Linear
        // has it (sessions.ts `openingDone`).
        store.patchSession(session.sessionId, { finalDueAt: null }, now());
        return false;
      }
      const stored = JSON.parse(session.finalBody) as ActivityContent;
      // A question notice owed before base URLs were checked may link a URL with credentials.
      const content =
        stored.type === "elicitation"
          ? { ...stored, body: withoutUrlCredentials(stored.body) }
          : stored;
      const outcome = yield* postActivity(session.organizationId, {
        sessionId: session.sessionId,
        key: session.finalKey,
        content,
      }).pipe(
        Effect.mapError((error) => fromLinear(error, `posting the ${content.type}`)),
        Effect.result,
        Effect.ensuring(Effect.sync(() => openings.endFinal(session.sessionId))),
      );
      if (outcome._tag === "Success") {
        // One transaction: the slot, the activity, and an opening the answer retires.
        store.finalPosted(session.sessionId, session.finalKey, content.type, now());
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
    const session = store.mirrorStatus(sessionId);
    if (session === null || session.failedText === null) return;
    // After a stop, the stop's response answers it.
    const answered = session.turnState === "failed" || session.stopAt !== null;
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
  const pump = (initial: SessionRow, threadId: string, pages: { remaining: number }) =>
    Effect.gen(function* () {
      const gen = initial.pumpGen;
      let from = initial;
      while (pages.remaining > 0) {
        pages.remaining -= 1;
        const events = (yield* Effect.tryPromise({
          try: () =>
            deps.sdk.threads.events.list({
              threadId,
              ...(from.cursorSeq > 0 ? { afterSeq: from.cursorSeq } : {}),
              order: "asc",
              limit: PAGE,
              types: [...EVENT_TYPES],
            }),
          catch: readFailed("reading thread events"),
        })) as unknown as EventRow[];
        failures.delete(initial.sessionId);
        if (events.length > 0) {
          const read = readPage(
            events,
            {
              ...from,
              threadUrl: publicUrl(from.threadUrl),
              note: (start, end) => store.turnNote(initial.sessionId, start, end),
            },
            deps.secrets(),
          );
          // History during catch-up too: the newest plan is the thread's current one.
          if (read.plan !== null) plans.note(initial.sessionId, read.plan);
          store.pumpPage(initial.sessionId, { ...read, clearFailed: false }, now());
          if (read.final !== null) {
            pendingStep.delete(initial.sessionId);
            return "final" as const;
          }
          if (read.step !== null && !catchingUp.has(initial.sessionId)) {
            pendingStep.set(initial.sessionId, read.step);
          }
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
  const streamStep = (session: MirrorStatus) =>
    Effect.gen(function* () {
      const step = pendingStep.get(session.sessionId);
      if (
        step === undefined ||
        session.finalKey !== null ||
        session.state !== "running" ||
        session.stopAt !== null
      ) {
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
      // A final can split the drain into several pumps within a single step.
      const pages = { remaining: MAX_PAGES };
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
        if (pages.remaining === 0) return;
        const read = yield* readThread(session, pages);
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
  const readThread = (session: SessionRow, pages: { remaining: number }) =>
    Effect.gen(function* () {
      if (session.state !== "running" || session.threadId === null) return "idle" as const;
      yield* checkStatus(session, session.threadId);
      if (session.pumpGen <= session.pumpDoneGen) return "idle" as const;
      if (session.stopAt !== null) {
        // Silent after a stop: the first follow-up moves the cursor past it.
        store.finishPump(session.sessionId, session.pumpGen);
        return "idle" as const;
      }
      if ((yield* pump(session, session.threadId, pages)) === "final") return "final" as const;
      const after = store.mirrorStatus(session.sessionId);
      // The drain answered a failure bb reported (`finishDrain`): post it now.
      if (after?.finalKey) return "final" as const;
      // Events arrived while reading: read them before a reply goes out.
      return after !== null && after.pumpGen > after.pumpDoneGen
        ? ("busy" as const)
        : ("idle" as const);
    });

  /**
   * When a heartbeat is due, or null: the thread works on a turn, nothing
   * waits on Linear, and no stop silenced it. Whether a question waits on a
   * person is asked of bb when it is due (`heartbeat`).
   */
  const heartbeatAt = (session: MirrorStatus) => {
    if (
      session.state !== "running" ||
      session.threadId === null ||
      session.turnState !== "open" ||
      session.finalKey !== null ||
      session.stopAt !== null
    ) {
      beatRetryAt.delete(session.sessionId);
      return null;
    }
    const last = Math.max(session.lastActivityAt ?? 0, session.ackAt ?? 0, session.createdAt);
    return Math.max(last + HEARTBEAT_MS, beatRetryAt.get(session.sessionId) ?? 0);
  };

  /**
   * Posts the heartbeat when due; returns when the next one is due. Best
   * effort, admitted as a streamed step (it never spends the tokens kept for
   * acknowledgements and finals); a failure is tried again a minute later,
   * well before the stale horizon.
   */
  const heartbeat = (session: MirrorStatus) =>
    Effect.gen(function* () {
      const at = heartbeatAt(session);
      const { threadId } = session;
      if (at === null || at > now() || threadId === null) return at;
      // A question bb still has pending keeps the session `awaitingInput`: a
      // thought would end that. Asked again a minute later, so the heartbeat
      // follows soon after someone answers in bb.
      const pending = yield* Effect.tryPromise(() =>
        deps.sdk.threads.interactions.list({ threadId }),
      ).pipe(Effect.result);
      if (pending._tag === "Failure" || pending.success.length > 0) {
        beatRetryAt.set(session.sessionId, now() + HEARTBEAT_RETRY_MS);
        return now() + HEARTBEAT_RETRY_MS;
      }
      const posted = yield* createActivity(
        session.organizationId,
        {
          sessionId: session.sessionId,
          key: `beat:${now()}`,
          content: { type: "thought", body: "Still working on this in bb." },
          ephemeral: true,
        },
        { stream: true },
      ).pipe(Effect.result);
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
      const session = store.mirrorStatus(initial.sessionId);
      if (session === null) return;
      if (
        session.state === "running" &&
        session.threadGone &&
        session.finalKey === null &&
        session.pumpGen <= session.pumpDoneGen
      ) {
        // Archived or deleted, and everything it said is posted.
        store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
        forget(session.sessionId);
        return store.finishMirror(session.sessionId, null, now());
      }
      const stepAt = yield* streamStep(session);
      const planAt = yield* plans.stream(store.mirrorStatus(initial.sessionId) ?? session);
      const beatAt = yield* heartbeat(store.mirrorStatus(initial.sessionId) ?? session);
      const wants = [stepAt, planAt, beatAt].filter((at): at is number => at !== null);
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
            store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
            forget(session.sessionId);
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
    return addSessionUrls(
      session.organizationId,
      session.sessionId,
      [{ label: number ? `Pull request #${number}` : "Pull request", url }],
      sessionSummary(session, deps.secrets()),
    ).pipe(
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
    recordQuestion,
    /** Sessions whose state the mirror holds in memory (tests check ended ones hold none). */
    held: () =>
      new Set([
        ...pendingStep.keys(),
        ...lastStepAt.keys(),
        ...failures.keys(),
        ...beatRetryAt.keys(),
        ...plans.held(),
        ...statusRead,
      ]).size,
    /** Returns whether the scheduler needs to wake for this thread. */
    onThreadChange(
      threadId: string,
      change:
        | { kind: "events"; sequence: number; environmentId: string | null }
        | { kind: "idle" }
        | { kind: "failed"; error: string | null },
    ) {
      const session = store.runningMirror(threadId);
      if (session === undefined) return false;
      if (change.kind === "events") {
        if (change.environmentId && change.environmentId !== session.environmentId) {
          store.patchSession(session.sessionId, { environmentId: change.environmentId }, now());
        } else if (change.sequence <= session.cursorSeq) {
          // A debounced event can land after idle already drained the page.
          return false;
        }
      } else if (change.kind === "failed") {
        store.patchSession(session.sessionId, { failedText: change.error ?? "" }, now());
      }
      store.notePump(session.sessionId, now());
      return true;
    },
    /** The thread was archived or deleted: drain what it said, then the session ends. */
    onGone(session: SessionRow) {
      store.patchSession(session.sessionId, { threadGone: true }, now());
      store.notePump(session.sessionId, now());
    },
  };
}
