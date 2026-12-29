/**
 * Turning Linear agent sessions into bb threads, in three steps the runtime
 * (session-runtime.ts) schedules from the database, never from the HTTP
 * handler:
 *
 * - `ingest` (synchronous, no network): each logged `created` event becomes a
 *   session row due for acknowledgement. A duplicate or replayed event finds
 *   the row already there.
 * - `ack` (the ack lane): posts the acknowledging `thought` (Linear marks a
 *   session unresponsive after 10 s without one), or the stale `error`. It
 *   never waits behind a spawn.
 * - `start` (the start lane): reads the issue, spawns the worktree thread (or
 *   adopts the one an interrupted spawn made), links it from the session, and
 *   moves the issue to the team's first started state.
 *
 * Every step records its result on the row before the next runs, so a retry
 * or a restart resumes where processing stopped. The error that ends a
 * session is the session's final activity, which the mirror (mirror.ts) posts
 * until Linear has it.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Option, Schema } from "effect";
import { formatLinear } from "./format-linear.ts";
import { sessionSummary, clip, redact, sessionEndFinal } from "./activities.ts";
import { redactInbound } from "./inbound-redact.ts";
import { decodePrompted, stopReply } from "./conversation.ts";
import {
  addSessionUrls,
  createActivity,
  postActivity,
  type IssueStart,
  issueStart,
  moveIssue,
  startStateFor,
} from "./agent-api.ts";
import { type OpeningGate, openingGate } from "./opening.ts";
import type { LinearCallError } from "./linear.ts";
import { threadPrompt } from "./prompt.ts";
import { projectRouter } from "./router.ts";
import { type RouteRule, routeText } from "./routing.ts";
import { hasThread, type NewSession, type PendingEvent, type SessionRow } from "./session-store.ts";
import { bbBaseUrl, PLUGIN_ID, publicUrl, type Settings } from "./settings.ts";
import { backoffMs, errorText, fromLinear, StepFailed } from "./steps.ts";
import type { Store } from "./store.ts";

/**
 * Linear marks a session `stale` after 30 minutes without activity. A session
 * whose work has not started by then was asked for while bb was away;
 * starting now, unannounced, would surprise whoever asked, so it gets an
 * `error` that says why instead. Checked before the acknowledgement and again
 * before every spawn; a thread that already exists is still adopted.
 */
export const STALE_HORIZON_MS = 30 * 60_000;
/**
 * Acknowledgement retries: 1 s, 3 s, 9 s … so the first lands inside Linear's
 * 10 s. Every failure, a refusal included, retries until the stale horizon,
 * which then expires the session.
 */
const ACK_RETRY = { base: 1_000, max: 60_000 };
/** An acknowledgement that found a final on the wire looks again after this. */
const FINAL_WAIT_MS = 1_000;
/**
 * Start-step retries: 2 s, 6 s, 18 s … at most 10 minutes. A spawn gives up
 * after `attempts` or on a refusal; the thread's link and issue move retry
 * every failure, a refusal included, until they are done, also after the
 * thread is archived or deleted.
 */
const START_RETRY = { base: 2_000, max: 10 * 60_000, attempts: 8 };
/** Threads listed per page while looking for an interrupted spawn's thread. */
const THREAD_PAGE = 200;

const GuidanceRule = Schema.Struct({
  body: Schema.String,
  origin: Schema.Struct({
    type: Schema.String,
    team: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          key: Schema.optional(Schema.String),
          name: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
});

/** The fields of an `AgentSessionEvent` `created` body the worker reads (Linear's SDL names). */
const Created = Schema.Struct({
  type: Schema.Literal("AgentSessionEvent"),
  action: Schema.Literal("created"),
  organizationId: Schema.String,
  actor: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        id: Schema.optional(Schema.NullOr(Schema.String)),
        type: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
  appUserId: Schema.optional(Schema.NullOr(Schema.String)),
  webhookTimestamp: Schema.Number,
  promptContext: Schema.optional(Schema.NullOr(Schema.String)),
  guidance: Schema.optional(Schema.NullOr(Schema.Array(GuidanceRule))),
  agentSession: Schema.Struct({
    id: Schema.String,
    url: Schema.optional(Schema.NullOr(Schema.String)),
    /** When Linear created the session, however late or often it sends the event. */
    createdAt: Schema.optional(Schema.NullOr(Schema.String)),
    /** The user who started the session; none, or the app itself, when an app created it. */
    commentId: Schema.optional(Schema.NullOr(Schema.String)),
    creatorId: Schema.optional(Schema.NullOr(Schema.String)),
    issueId: Schema.optional(Schema.NullOr(Schema.String)),
    issue: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          id: Schema.String,
          identifier: Schema.String,
          title: Schema.String,
          url: Schema.optional(Schema.String),
          team: Schema.optional(
            Schema.NullOr(Schema.Struct({ id: Schema.String, key: Schema.String })),
          ),
        }),
      ),
    ),
  }),
});
type Created = typeof Created.Type;
const decodeCreated = Schema.decodeUnknownOption(Schema.fromJsonString(Created));

export interface SessionDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads" | "projects">;
  store: Store;
  now: () => number;
  /** Current settings, kept fresh by onChange: read on every step. */
  settings: () => Settings;
  appUrl: () => string | null;
  /** Secret values that must never reach Linear. */
  secrets: () => readonly string[];
  /** Tells the mirror a session now has a running thread. */
  track: (session: SessionRow) => void;
  /** bb moved an issue: its linked-issue cards are stale (rpc.ts). */
  issueChanged?: (organizationId: string, issueId: string) => void;
  /** Shared with the mirror: the acknowledgement and a final never on the wire together. */
  closeSelf?: (org: string, id: string) => void;
  openings?: OpeningGate;
}

/** The bb thread's page, as the user's browser reaches bb. */
export function threadUrl(base: string | null, projectId: string, threadId: string): string | null {
  return base ? `${base}/projects/${projectId}/threads/${threadId}` : null;
}

/** The session row a `created` event records; the title is redacted before it is stored. */
function newSession(event: PendingEvent, created: Created, secrets: readonly string[]): NewSession {
  const issue = created.agentSession.issue ?? null;
  return {
    sessionId: created.agentSession.id,
    organizationId: created.organizationId,
    eventSeq: event.seq,
    webhookTimestamp: created.webhookTimestamp,
    sessionUrl: created.agentSession.url ?? null,
    issueId: issue?.id ?? created.agentSession.issueId ?? null,
    issueIdentifier: issue?.identifier ?? null,
    issueTitle: issue?.title == null ? null : redactInbound(issue.title, secrets),
    teamKey: issue?.team?.key ?? null,
  };
}

const identifierOf = (session: SessionRow) => session.issueIdentifier ?? "the issue";

/** The stored title, redacted again: rows a previous version wrote kept it as Linear sent it. */
const titleOf = (session: SessionRow, secrets: readonly string[]) =>
  session.issueTitle === null ? null : redactInbound(session.issueTitle, secrets);

/**
 * A `created` event for an issue bb is creating a session on (outbound.ts)
 * waits, unprocessed, until that create ends, when bb cannot tell it from the
 * session it asked for: an app created it, or no creator is named. The
 * create links its own session by the id Linear answers, so this event then
 * finds it recorded (`duplicate`), and every other one goes the usual way. A
 * session a person started (its `creatorId` is not the app) is never bb's
 * own, so it goes at once, and so does a session already recorded.
 */
function heldForCreate(store: Store, created: Created): boolean {
  const issueId = created.agentSession.issue?.id ?? created.agentSession.issueId ?? null;
  const creator = created.agentSession.creatorId ?? null;
  const byPerson = creator !== null && creator !== (created.appUserId ?? null);
  return (
    issueId !== null &&
    !byPerson &&
    store.session(created.agentSession.id) === null &&
    store.creatingOn(created.organizationId, issueId)
  );
}

/** The gate the session runtime shares with the mirror, or one of the worker's own (tests build lanes alone). */
const openingsOf = (deps: SessionDeps) => deps.openings ?? openingGate();

/**
 * The opening thought is off the wire: a final the mirror held back for it
 * (mirror.ts `postFinal`) is due now. One synchronous step with the gate's
 * release, so a final held just before is never left waiting.
 */
const openingDone = (store: Store, openings: OpeningGate, now: () => number, sessionId: string) =>
  Effect.sync(() => {
    openings.endOpening(sessionId);
    const after = store.session(sessionId);
    if (after !== null && after.finalKey !== null && after.finalDueAt === null) {
      store.patchSession(sessionId, { finalDueAt: now(), mirrorDueAt: now() }, now());
    }
  });

/** A failure after which the request may still have reached Linear, or may yet. */
const outcomeUnknown = (error: LinearCallError) =>
  error._tag === "LinearNetworkError" ||
  (error._tag === "LinearGraphqlError" && error.status >= 500);

/**
 * Whether the session's opening thought is owed: a new session from Linear,
 * or one bb started (outbound.ts), whose thread runs already and which never
 * expires. Its thread may answer first: Linear shows a session's state by
 * its latest activity, so a thought after the answer would reopen it, and
 * none goes. Once the session answered (a final posted, or a stop), its
 * opening phase has ended for good (`openingEndedAt`).
 */
const ackOwed = (s: SessionRow) => {
  if (s.ackAt !== null || s.openingEndedAt !== null) return false;
  if (s.origin !== "bb") return s.state === "new";
  const answered = s.finalKey !== null || ["response", "error"].includes(s.lastActivityType ?? "");
  return s.state === "running" && !answered;
};

/** The thread's link or issue move is owed and not scheduled. */
const setupOwed = (s: SessionRow) =>
  hasThread(s) && (!s.linksSet || !s.issueChecked) && s.startDueAt === null;

/**
 * Posts the opening thought under its fixed id and releases the gate, unless
 * its outcome is unknown (opening.ts): then finals keep waiting until the ack
 * lane posts it again.
 */
const postAck = (
  store: Store,
  openings: OpeningGate,
  now: () => number,
  session: SessionRow,
  known: readonly string[],
) =>
  Effect.gen(function* () {
    const what = session.issueIdentifier ? ` on ${session.issueIdentifier}` : "";
    const posted = yield* postActivity(session.organizationId, {
      sessionId: session.sessionId,
      key: "ack",
      ephemeral: true,
      content: {
        type: "thought",
        body: formatLinear(
          redact(
            session.origin === "bb"
              ? `Following a bb thread working${what}.`
              : `Starting a bb thread${what}.`,
            known,
          ),
        ),
      },
    }).pipe(
      Effect.result,
      // Interrupted on the wire: it may still land.
      Effect.onInterrupt(() => Effect.sync(() => openings.keepUnsettled(session.sessionId))),
    );
    if (posted._tag === "Success" || !outcomeUnknown(posted.failure)) {
      yield* openingDone(store, openings, now, session.sessionId);
    } else {
      openings.keepUnsettled(session.sessionId);
    }
    if (posted._tag === "Failure") {
      return yield* Effect.fail(fromLinear(posted.failure, "acknowledging"));
    }
  });

const stoppedBeforeStart = (stopActivityId: string, dropped: number) =>
  stopReply(stopActivityId, "before-start", dropped);

/**
 * Whether the session comes from bb delegating an issue to itself. Linear names
 * no creator for one, so it is told by its time: Linear created it while bb was
 * writing, however late the event arrives.
 */
function isSelfDelegation(
  store: Store,
  { organizationId, agentSession, actor, webhookTimestamp }: Created,
  appUserId: string,
) {
  if (agentSession.creatorId != null) return agentSession.creatorId === appUserId;
  if (actor?.id === appUserId) return true;
  const issueId = agentSession.issue?.id ?? agentSession.issueId;
  if (issueId == null) return false;
  const createdAt = Date.parse(agentSession.createdAt ?? "") || webhookTimestamp;
  return store.selfDelegated(organizationId, issueId, createdAt);
}
export function sessionWorker(deps: SessionDeps) {
  const { store, now } = deps;
  const openings = openingsOf(deps);
  const route = projectRouter(deps);

  /**
   * Ends the session; its error is the final activity the mirror posts. A
   * follow-up or stop that waited for the thread is answered now.
   */
  const end = (session: SessionRow, state: "failed" | "expired", body: string) =>
    Effect.sync(() => {
      store.endSession(
        session.sessionId,
        state,
        sessionEndFinal(state, body, deps.secrets()),
        body,
        now(),
      );
      store.wakeInbox(session.sessionId, now());
    }).pipe(
      Effect.andThen(Effect.logWarning(`Linear session ${session.sessionId} ${state}: ${body}`)),
    );

  /** Why a session past the stale horizon gets no thread: bb was away, or Linear kept refusing it. */
  const staleBody = (age: number, session: SessionRow) =>
    session.error === null
      ? `bb received this request ${Math.round(age / 60_000)} minutes after it was sent, past Linear's 30-minute stale horizon (bb was offline or unreachable), so it did not start work. Mention bb again to start now.`
      : `bb could not acknowledge this request within Linear's 30-minute stale horizon, so it did not start work. Mention bb again to start now.`;

  /**
   * A stop that came for a session whose thread has not started: the session
   * ends `stopped` and no thread starts. Done here, synchronously, before the
   * lanes are dispatched, so it beats the start lane's claim.
   */
  const stopIfNew = (sessionId: string) =>
    store.stopBeforeStart(sessionId, "new", stoppedBeforeStart, now());
  /** What ingest could not read, logged by the scheduler (ingest is synchronous). */
  const problems: string[] = [];

  /** The conversation's prompts for the session are due in the inbox lane. */
  const promptsArrived = (sessionId: string) => {
    if (store.session(sessionId) === null) return;
    stopIfNew(sessionId);
    store.wakeInbox(sessionId, now());
  };

  /** A `prompted` event: recorded once by Linear's activity id, then the inbox acts on it. */
  const ingestPrompted = (event: PendingEvent) => {
    const prompted = decodePrompted(event.payload);
    if (prompted === null) {
      store.finishEvent(event.seq, "invalid", now());
      problems.push(`Linear webhook event ${event.seq}: a prompted event bb cannot read`);
      return;
    }
    if (store.installation(prompted.organizationId) === null) {
      store.finishEvent(event.seq, "not-installed", now());
      return;
    }
    if (store.ignoredSelf(prompted.organizationId, prompted.sessionId)) {
      store.finishEvent(event.seq, "ignored-self", now());
      return;
    }
    // Redacted before it is stored, as the first prompt is: the author and the
    // body each on its own, so the activity-id marker added at send is intact.
    const secrets = deps.secrets();
    const redacted = {
      ...prompted,
      body: prompted.body === null ? null : redactInbound(prompted.body, secrets),
      author: prompted.author === null ? null : redactInbound(prompted.author, secrets),
    };
    const inserted = store.insertPrompt({ ...redacted, eventSeq: event.seq }, now(), () =>
      stopReply(prompted.activityId, "stale", 0),
    );
    store.finishEvent(event.seq, inserted ? "recorded" : "duplicate", now());
    // A prompt for a session not recorded yet waits for its `created` event.
    if (inserted) promptsArrived(prompted.sessionId);
  };

  /**
   * Ingest: every logged event becomes a session row, a prompt, or an
   * outcome, except a `created` event held for a create in flight. Returns
   * how many it handled. Synchronous.
   */
  const ingest = (): number => {
    let handled = 0;
    let afterSeq = 0;
    for (;;) {
      const events = store.pendingEvents(100, afterSeq);
      if (events.length === 0) return handled;
      afterSeq = events.at(-1)!.seq;
      for (const event of events) if (ingestEvent(event)) handled += 1;
    }
  };

  /** Handles one logged event; false when it is held for a create in flight. */
  const ingestEvent = (event: PendingEvent): boolean => {
    if (event.type === "AgentSessionEvent" && event.action === "prompted") {
      ingestPrompted(event);
      return true;
    }
    if (event.type !== "AgentSessionEvent" || event.action !== "created") {
      // Other events (inbox, permissions) belong to later phases.
      store.finishEvent(event.seq, "ignored", now());
      return true;
    }
    const created = decodeCreated(event.payload);
    if (Option.isNone(created)) {
      store.finishEvent(event.seq, "invalid", now());
    } else {
      const { organizationId, agentSession } = created.value;
      const install = store.installation(organizationId);
      if (!install) {
        store.finishEvent(event.seq, "not-installed", now());
        return true;
      }
      if (heldForCreate(store, created.value)) return false;
      if (store.session(agentSession.id) || store.ignoredSelf(organizationId, agentSession.id)) {
        store.finishEvent(event.seq, "duplicate", now());
        return true;
      }
      if (isSelfDelegation(store, created.value, install.appUserId)) {
        store.discardEarlyPrompts(organizationId, agentSession.id);
        store.finishEvent(event.seq, "ignored-self", now());
        if (agentSession.commentId == null) deps.closeSelf?.(organizationId, agentSession.id);
        return true;
      }
      const inserted = store.insertSession(newSession(event, created.value, deps.secrets()), now());
      store.finishEvent(event.seq, inserted ? "recorded" : "duplicate", now());
      // Prompts that came before their session's `created` event go now.
      if (inserted) promptsArrived(created.value.agentSession.id);
    }
    return true;
  };

  /** Moves a failed step's row to its next deadline, or fails a spawn that cannot succeed. */
  const retryOrEnd = (lane: "ack" | "start", session: SessionRow, error: StepFailed) => {
    const retry = lane === "ack" ? ACK_RETRY : START_RETRY;
    const attempts = lane === "ack" ? session.ackAttempts : session.startAttempts;
    const due = lane === "ack" ? "ackDueAt" : "startDueAt";
    const count = lane === "ack" ? "ackAttempts" : "startAttempts";
    if (error.retryAfterMs !== undefined) {
      // Rate-limited: come back when Linear or the gate says, without spending an attempt.
      store.patchSession(session.sessionId, { [due]: now() + error.retryAfterMs }, now());
      return Effect.void;
    }
    // Exactly-once writes (the acknowledgement; the thread's link and move,
    // also after it is archived) stay pending through refusals too: access
    // may come back. Only the spawn gives up.
    const exactlyOnce = lane === "ack" || hasThread(session);
    if (exactlyOnce || (error.retry && attempts + 1 < START_RETRY.attempts)) {
      store.patchSession(
        session.sessionId,
        { [due]: now() + backoffMs(attempts, retry.base, retry.max), [count]: attempts + 1 },
        now(),
      );
      if (!error.retry) store.noteRefusal(session.sessionId, `Linear refused ${error.message}`);
      const log = error.retry ? Effect.logWarning : Effect.logError;
      return log(
        `Linear session ${session.sessionId} (${lane}): ${error.retry ? "" : "refused "}${error.message}; retrying (attempt ${attempts + 1})`,
      );
    }
    return end(
      session,
      "failed",
      `bb could not start a thread for ${identifierOf(session)}. Check the project in bb and try again.`,
    );
  };

  /** The ack lane's step. */
  const ack = (session: SessionRow) =>
    Effect.gen(function* () {
      // Read fresh: a stop may have ended the session since this row was read.
      const current = store.session(session.sessionId) ?? session;
      // An acknowledgement of unknown outcome is settled first, whatever
      // happened since: finals wait for it (opening.ts).
      const unsettled = openings.unsettled(session.sessionId);
      if (!unsettled && !ackOwed(current)) {
        // The thread's link and issue move are still owed, also when its
        // thread was archived before the acknowledgement went.
        store.patchSession(
          session.sessionId,
          { ackDueAt: null, ...(setupOwed(current) ? { startDueAt: now() } : {}) },
          now(),
        );
        return;
      }
      const age = now() - session.webhookTimestamp;
      if (!unsettled && current.origin !== "bb" && age > STALE_HORIZON_MS) {
        return yield* end(session, "expired", staleBody(age, session));
      }
      if (!unsettled && !openings.beginOpening(session.sessionId)) {
        // A final is on the wire: decide again once Linear has it.
        store.patchSession(session.sessionId, { ackDueAt: now() + FINAL_WAIT_MS }, now());
        return;
      }
      yield* postAck(store, openings, now, current, deps.secrets());
      const after = store.session(session.sessionId) ?? current;
      if (!ackOwed(after)) {
        // Settled one of unknown outcome that is no longer owed: nothing to
        // record, but the thread's link and issue move may be (archived meanwhile).
        store.patchSession(
          session.sessionId,
          { ackDueAt: null, ...(setupOwed(after) ? { startDueAt: now() } : {}) },
          now(),
        );
        return;
      }
      const ackAt = now();
      store.recordActivity(session.sessionId, "thought", ackAt);
      store.patchSession(
        session.sessionId,
        {
          ackAt,
          ackLagMs: Math.max(0, ackAt - session.webhookTimestamp),
          ackDueAt: null,
          startDueAt: ackAt,
        },
        ackAt,
      );
      store.noteWritten(session.sessionId);
    }).pipe(Effect.catchTag("StepFailed", (error) => retryOrEnd("ack", session, error)));

  /** Reads the issue: its branch, team and identifier replace what the webhook said. */
  const readIssue = (session: SessionRow) =>
    Effect.gen(function* () {
      if (session.issueId === null || session.issueRead) return session;
      const issue = yield* issueStart(session.organizationId, session.issueId).pipe(
        Effect.mapError((error) => fromLinear(error, "reading the issue")),
      );
      store.patchSession(
        session.sessionId,
        {
          issueRead: true,
          branchName: issue.branchName || null,
          teamKey: issue.team.key,
          issueLabels: JSON.stringify((issue.labels?.nodes ?? []).map((label) => label.name)),
          issueIdentifier: issue.identifier,
          issueTitle: redactInbound(issue.title, deps.secrets()),
          startAttempts: 0,
        },
        now(),
      );
      return store.session(session.sessionId) ?? session;
    });

  /** Finds the thread an interrupted spawn made, through every page of the plugin's threads. */
  const findSpawned = (session: SessionRow, projectId: string) =>
    Effect.tryPromise({
      try: async () => {
        for (const archived of [false, true]) {
          for (let offset = 0; ;) {
            const threads = await deps.sdk.threads.list({
              projectId,
              originPluginId: PLUGIN_ID,
              archived,
              limit: THREAD_PAGE,
              offset,
            });
            if (threads.length === 0) break;
            const rows = await deps.sdk.threads.experimental_listPluginMetadata({
              threadIds: threads.map((thread) => thread.id),
            });
            const match = rows.threads.find(
              (row) =>
                (row.metadata as Record<string, unknown>).linearAgentSessionId ===
                session.sessionId,
            );
            const thread = match && threads.find((candidate) => candidate.id === match.threadId);
            if (thread) return thread;
            offset += threads.length;
          }
        }
        return null;
      },
      catch: (error) =>
        new StepFailed({
          message: `looking for an earlier spawn: ${errorText(error)}`,
          retry: true,
        }),
    });

  /**
   * Records the thread on the session and starts mirroring it. Synchronous, so
   * the spawn path calls it before its next await.
   */
  const record = (
    session: SessionRow,
    projectId: string,
    thread: { id: string; environmentId?: string | null },
  ) => {
    const url = threadUrl(bbBaseUrl(deps.settings(), deps.appUrl()), projectId, thread.id);
    store.patchSession(
      session.sessionId,
      {
        state: "running",
        projectId,
        threadId: thread.id,
        startAttempts: 0,
        ...(thread.environmentId ? { environmentId: thread.environmentId } : {}),
        ...(url ? { threadUrl: url } : {}),
      },
      now(),
    );
    const running = store.session(session.sessionId);
    if (running !== null) deps.track(running);
    return running ?? session;
  };

  const spawnThread = (session: SessionRow, projectId: string, prompt: string) =>
    Effect.tryPromise({
      try: async () => {
        // A managed worktree needs the machine that holds the project's checkout.
        const project = await deps.sdk.projects.get({ projectId });
        // A stop that came while the project was read cancels the spawn.
        if (store.stopBeforeStart(session.sessionId, "starting", stoppedBeforeStart, now())) {
          return store.session(session.sessionId) ?? session;
        }
        const source =
          project.sources.find((candidate) => candidate.isDefault) ?? project.sources[0];
        if (!source?.hostId) throw new Error(`project ${projectId} has no checkout on a machine`);
        const settings = deps.settings();
        const identifier = identifierOf(session);
        const title = titleOf(session, deps.secrets());
        const thread = await deps.sdk.threads.spawn({
          projectId,
          // Assembled from what Linear sent (the promptContext, the stored
          // title); redacted whole, so a row or event from before titles were
          // redacted carries nothing into bb either.
          prompt: redactInbound(prompt, deps.secrets()),
          title: clip(title ? `${identifier}: ${title}` : identifier, 200),
          environment: {
            type: "host",
            hostId: source.hostId,
            workspace: { type: "managed-worktree", baseBranch: { kind: "default" } },
          },
          ...(settings.threadProvider ? { providerId: settings.threadProvider } : {}),
          ...(settings.threadModel ? { model: settings.threadModel } : {}),
          pluginMetadata: {
            linearAgentSessionId: session.sessionId,
            linearOrganizationId: session.organizationId,
            linearIssueId: session.issueId ?? "",
          },
        });
        return record(session, projectId, thread);
      },
      // The session stays `starting`, so a retry looks for the thread before spawning again.
      catch: (error) =>
        new StepFailed({ message: `starting the thread: ${errorText(error)}`, retry: true }),
    });

  /** The thread's first prompt, from the `created` event and the issue read. */
  const promptFor = (session: SessionRow) =>
    Effect.try({
      try: () => {
        const payload = store.eventPayload(session.eventSeq);
        const created = payload === null ? Option.none() : decodeCreated(payload);
        if (Option.isNone(created)) throw new Error("its created event is missing");
        return threadPrompt({
          identifier: identifierOf(session),
          title: titleOf(session, deps.secrets()),
          branchName: session.branchName,
          promptContext: created.value.promptContext ?? null,
          guidance: created.value.guidance ?? [],
        });
      },
      catch: (error) =>
        new StepFailed({ message: `building the prompt: ${errorText(error)}`, retry: false }),
    });

  /**
   * Tells Linear which project routing chose and by which rule, so a wrong
   * pick is visible and fixable with a mapping. Best effort, once: the first
   * thought after the acknowledgement.
   */
  const announce = (session: SessionRow, projectId: string, rule: RouteRule, detail: string) =>
    Effect.gen(function* () {
      const name = yield* Effect.tryPromise(() => deps.sdk.projects.get({ projectId })).pipe(
        Effect.map((project) => project.name || projectId),
        Effect.orElseSucceed(() => projectId),
      );
      // Still owed, read with the gate taken in one step: a stop may have
      // answered the session meanwhile, and a thought must not follow that
      // answer, nor be on the wire while it goes (opening.ts).
      const owed = yield* Effect.sync(() => {
        const current = store.session(session.sessionId);
        const open =
          current !== null &&
          current.state === "new" &&
          current.stopAt === null &&
          current.finalKey === null &&
          current.openingEndedAt === null;
        return open && openings.beginOpening(session.sessionId);
      });
      if (!owed) return;
      yield* createActivity(
        session.organizationId,
        {
          sessionId: session.sessionId,
          key: "route",
          ephemeral: true,
          content: {
            type: "thought",
            body: formatLinear(
              redact(`Working in ${name} (${routeText(rule, detail)}).`, deps.secrets()),
            ),
          },
        },
        { stream: true },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => store.recordActivity(session.sessionId, "thought", now())),
        ),
        Effect.catch((error) =>
          Effect.logDebug(`Routing note for ${session.sessionId} dropped: ${error._tag}`),
        ),
        Effect.ensuring(openingDone(store, openings, now, session.sessionId)),
      );
    });

  /** Spawns the thread, or adopts the one an interrupted spawn made. */
  const ensureThread = Effect.fnUntraced(function* (initial: SessionRow) {
    let session = initial;
    if (session.state === "starting" && session.projectId !== null) {
      const found = yield* findSpawned(session, session.projectId);
      if (found !== null) return record(session, session.projectId, found);
      store.patchSession(session.sessionId, { state: "new" }, now(), "starting");
      session = store.session(session.sessionId) ?? session;
    }
    if (session.state !== "new") return session;
    // No thread yet: new work, so the stale horizon applies again.
    const age = now() - session.webhookTimestamp;
    if (age > STALE_HORIZON_MS) {
      yield* end(session, "expired", staleBody(age, session));
      return null;
    }
    const routed = yield* route(session);
    const { projectId } = routed;
    if (projectId === null) {
      yield* end(
        session,
        "failed",
        `bb has no project for Linear team ${session.teamKey ?? "(none)"}. Choose a project in bb and mention bb again.`,
      );
      return null;
    }
    if (routed.decided && routed.rule !== null) {
      yield* announce(session, projectId, routed.rule, routed.detail ?? "");
    }
    session = store.session(session.sessionId) ?? session;
    const prompt = yield* promptFor(session);
    // Claimed before the spawn: a restart that finds `starting` looks for the thread first.
    if (!store.patchSession(session.sessionId, { state: "starting", projectId }, now(), "new")) {
      return store.session(session.sessionId);
    }
    return yield* spawnThread({ ...session, state: "starting", projectId }, projectId, prompt);
  });

  const linkThread = (session: SessionRow) =>
    Effect.gen(function* () {
      // A row recorded before base URLs were checked may hold credentials.
      const url = publicUrl(session.threadUrl);
      yield* addSessionUrls(
        session.organizationId,
        session.sessionId,
        url ? [{ label: "bb thread", url }] : [],
        sessionSummary(session, deps.secrets()),
      ).pipe(Effect.mapError((error) => fromLinear(error, "linking the thread")));
      store.patchSession(session.sessionId, { linksSet: true, startAttempts: 0 }, now());
      store.noteWritten(session.sessionId);
    });

  /**
   * Moves the issue to the team's first started state. The issue is read again
   * right before the move, and moved only from backlog or unstarted, so work
   * someone finished meanwhile never moves back. The read pays for the move
   * too, so both go together. Linear's issue update takes no expected state,
   * so a change someone makes between the read and the move (milliseconds) is
   * not seen; README.md records this. A refusal (no permission, a workflow
   * rule, `success: false`) is retried like any failure (`retryOrEnd`).
   */
  const startIssue = (session: SessionRow) =>
    Effect.gen(function* () {
      // A session someone stopped is not work in progress: the issue stays put.
      if (session.issueId !== null && !store.hasStop(session.sessionId)) {
        const issue: IssueStart["issue"] = yield* issueStart(
          session.organizationId,
          session.issueId,
          { tokens: 2 },
        ).pipe(Effect.mapError((error) => fromLinear(error, "reading the issue state")));
        const target = startStateFor(issue);
        if (target !== null) {
          yield* moveIssue(session.organizationId, issue.id, target.id).pipe(
            Effect.mapError((error) => fromLinear(error, "moving the issue")),
          );
          deps.issueChanged?.(session.organizationId, issue.id);
          yield* Effect.logInfo(`Moved ${issue.identifier} to ${target.name}`);
        }
      }
      store.patchSession(session.sessionId, { issueChecked: true }, now());
      store.noteWritten(session.sessionId);
    });

  /** The start lane's step: each part runs once and is recorded before the next. */
  const start = (initial: SessionRow) =>
    Effect.gen(function* () {
      let session: SessionRow | null = initial;
      if (session.state === "new" || session.state === "starting") {
        session = yield* readIssue(session);
        session = yield* ensureThread(session);
      }
      if (session === null || !hasThread(session)) {
        if (session !== null) store.patchSession(session.sessionId, { startDueAt: null }, now());
        return;
      }
      if (!session.linksSet) yield* linkThread(session);
      if (!session.issueChecked) yield* startIssue(session);
      store.patchSession(session.sessionId, { startDueAt: null, startAttempts: 0 }, now());
    }).pipe(
      Effect.catchTag("StepFailed", (error) =>
        retryOrEnd("start", store.session(initial.sessionId) ?? initial, error),
      ),
    );

  return {
    ingest,
    ack,
    start,
    /** Takes what ingest could not read since the last call. */
    drainProblems: () => problems.splice(0),
  };
}
