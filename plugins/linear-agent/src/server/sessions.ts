/**
 * The session worker: it processes the webhook event log (never the HTTP
 * handler), and turns each Linear agent session's `created` event into a bb
 * thread. Each step is recorded on the session row before the next one runs,
 * so a retry or a bb restart resumes where processing stopped, and a duplicate
 * or replayed `created` event never spawns a second thread.
 *
 * Steps, in order: acknowledge with a `thought` (Linear marks a session
 * unresponsive after 10 s without one); read the issue for its branch name and
 * state; spawn a worktree thread in the team's project; link the thread from
 * the session; move the issue to the team's first started state.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Option, Schema } from "effect";
import {
  type ActivityContent,
  createActivity,
  type IssueStart,
  issueStart,
  moveIssue,
  startStateFor,
  updateSessionUrls,
} from "./agent-api.ts";
import { clip, LIMITS, redact } from "./activities.ts";
import type { Linear, LinearCallError } from "./linear.ts";
import { threadPrompt } from "./prompt.ts";
import type { NewSession, PendingEvent, SessionRow } from "./session-store.ts";
import { bbBaseUrl, PLUGIN_ID, projectForTeam, type Settings } from "./settings.ts";
import type { Store } from "./store.ts";

/**
 * Linear marks a session `stale` after 30 minutes without activity. A session
 * first processed later than that was asked for while bb was away; starting
 * work now, unannounced, would surprise whoever asked, so it gets an `error`
 * that says why instead.
 */
export const STALE_HORIZON_MS = 30 * 60_000;
/**
 * Retries of a step that failed for a reason that may pass: 2 s, 6 s, 18 s …
 * at most 10 minutes. The first is short so an acknowledgement can still land
 * inside Linear's 10 s.
 */
const retryDelayMs = (attempts: number) => Math.min(2_000 * 3 ** attempts, 10 * 60_000);
const MAX_ATTEMPTS = 8;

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
  webhookTimestamp: Schema.Number,
  promptContext: Schema.optional(Schema.NullOr(Schema.String)),
  guidance: Schema.optional(Schema.NullOr(Schema.Array(GuidanceRule))),
  agentSession: Schema.Struct({
    id: Schema.String,
    url: Schema.optional(Schema.NullOr(Schema.String)),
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
  /** Tells the mirror a session now has a thread. */
  track: (session: SessionRow) => void;
  /** Counts one Linear call against the workspace's rate budget (activities.ts `Budget`). */
  spend: (organizationId: string) => void;
}

/** A step failed; `retry` says whether a later attempt may succeed. */
class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  message: Schema.String,
  retry: Schema.Boolean,
  /** Linear's Retry-After, when it rate-limited the step. */
  retryAfterMs: Schema.optional(Schema.Number),
}) {}

const retryable = (error: LinearCallError): boolean => {
  switch (error._tag) {
    case "LinearNetworkError":
    case "LinearRateLimited":
      return true;
    case "LinearGraphqlError":
      return error.status >= 500;
    case "TokenUnavailable":
      return error.reason === "refresh-failing";
    default:
      return false;
  }
};

const fromLinear = (error: LinearCallError) =>
  new StepFailed({
    message: `${error._tag}: ${error.message}`,
    retry: retryable(error),
    ...(error._tag === "LinearRateLimited" && error.retryAfterMs !== null
      ? { retryAfterMs: error.retryAfterMs }
      : {}),
  });

const FINAL_STATES = new Set(["failed", "expired", "ended"]);

const identifierOf = (created: Created, issue: IssueStart["issue"] | null) =>
  issue?.identifier ?? created.agentSession.issue?.identifier ?? "the issue";

/** The session row a `created` event records. */
function newSession(event: PendingEvent, created: Created): NewSession {
  const issue = created.agentSession.issue ?? null;
  return {
    sessionId: created.agentSession.id,
    organizationId: created.organizationId,
    eventSeq: event.seq,
    webhookTimestamp: created.webhookTimestamp,
    issueId: issue?.id ?? created.agentSession.issueId ?? null,
    issueIdentifier: issue?.identifier ?? null,
    issueTitle: issue?.title ?? null,
    teamKey: issue?.team?.key ?? null,
    sessionUrl: created.agentSession.url ?? null,
  };
}

/** The bb thread's page, as the user's browser reaches bb. */
export function threadUrl(base: string | null, projectId: string, threadId: string): string | null {
  return base ? `${base}/projects/${projectId}/threads/${threadId}` : null;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function sessionWorker(deps: SessionDeps) {
  const { store, now } = deps;

  /** Runs one Linear call, counted against the workspace's rate budget. */
  const spent = <A, E, R>(organizationId: string, call: Effect.Effect<A, E, R>) =>
    Effect.sync(() => deps.spend(organizationId)).pipe(Effect.andThen(call));

  const post = (session: SessionRow, key: string, content: ActivityContent, ephemeral = false) =>
    spent(
      session.organizationId,
      createActivity(session.organizationId, {
        sessionId: session.sessionId,
        key,
        content,
        ephemeral,
      }),
    ).pipe(
      Effect.tap(() =>
        Effect.sync(() => store.recordActivity(session.sessionId, content.type, now())),
      ),
      Effect.mapError(fromLinear),
    );

  const fail = (session: SessionRow, state: "failed" | "expired", body: string) =>
    post(session, state, {
      type: "error",
      body: clip(redact(body, deps.secrets()), LIMITS.error),
    }).pipe(
      Effect.andThen(
        Effect.sync(() => store.patchSession(session.sessionId, { state, error: body }, now())),
      ),
    );

  /** Finds the thread a spawn interrupted by a restart may have made. */
  const findSpawned = (session: SessionRow) =>
    Effect.tryPromise({
      try: async () => {
        if (!session.projectId) return null;
        const threads = await deps.sdk.threads.list({
          projectId: session.projectId,
          originPluginId: PLUGIN_ID,
          limit: 100,
        });
        const ids = threads.map((thread) => thread.id);
        if (ids.length === 0) return null;
        const rows = await deps.sdk.threads.experimental_listPluginMetadata({
          pluginId: PLUGIN_ID,
          threadIds: ids,
        });
        const match = rows.threads.find(
          (row) =>
            (row.metadata as Record<string, unknown>).linearAgentSessionId === session.sessionId,
        );
        return match ? (threads.find((thread) => thread.id === match.threadId) ?? null) : null;
      },
      catch: (error) =>
        new StepFailed({
          message: `looking for an earlier spawn: ${errorText(error)}`,
          retry: true,
        }),
    });

  /**
   * Records the thread on the session and starts mirroring it. Synchronous, so
   * the spawn path can call it before its next await: bb holds a new thread's
   * events only until `spawn` returns.
   */
  const record = (
    session: SessionRow,
    projectId: string,
    thread: { id: string; environmentId?: string | null },
  ): SessionRow | null => {
    const url = threadUrl(bbBaseUrl(deps.settings(), deps.appUrl()), projectId, thread.id);
    store.patchSession(
      session.sessionId,
      {
        state: "running",
        projectId,
        threadId: thread.id,
        ...(thread.environmentId ? { environmentId: thread.environmentId } : {}),
        ...(url ? { threadUrl: url } : {}),
      },
      now(),
    );
    const running = store.session(session.sessionId);
    if (running !== null) deps.track(running);
    return running;
  };

  const adopt = (
    session: SessionRow,
    projectId: string,
    thread: { id: string; environmentId?: string | null },
  ) => Effect.sync(() => record(session, projectId, thread));

  /** The thread's first prompt; a broken instructions file is a reason the session fails. */
  const promptFor = (created: Created, issue: IssueStart["issue"] | null) =>
    Effect.try({
      try: () =>
        threadPrompt({
          identifier: identifierOf(created, issue),
          title: created.agentSession.issue?.title ?? null,
          branchName: issue?.branchName ?? null,
          promptContext: created.promptContext ?? null,
          guidance: created.guidance ?? [],
        }),
      catch: (error) => new StepFailed({ message: errorText(error), retry: false }),
    });

  const spawn = Effect.fnUntraced(function* (
    session: SessionRow,
    created: Created,
    issue: IssueStart["issue"] | null,
  ) {
    const settings = deps.settings();
    const identifier = identifierOf(created, issue);
    const projectId = session.projectId ?? projectForTeam(settings, session.teamKey);
    if (projectId === null) {
      yield* fail(
        session,
        "failed",
        `bb has no project for Linear team ${session.teamKey ?? "(none)"}. Set defaultProject or add the team to projectMap with \`bb plugin config linear-agent\`, then mention bb again.`,
      );
      return null;
    }
    const prompt = yield* promptFor(created, issue).pipe(Effect.result);
    if (prompt._tag === "Failure") {
      yield* fail(
        session,
        "failed",
        `bb could not build the prompt for ${identifier}: ${prompt.failure.message}`,
      );
      return null;
    }
    // Claimed before the spawn: a restart that finds "starting" looks for the thread first.
    if (!store.patchSession(session.sessionId, { state: "starting", projectId }, now(), "new")) {
      return store.session(session.sessionId);
    }
    const title = created.agentSession.issue?.title ?? null;
    return yield* Effect.tryPromise({
      try: async () => {
        // A managed worktree needs the machine that holds the project's checkout.
        const project = await deps.sdk.projects.get({ projectId });
        const source =
          project.sources.find((candidate) => candidate.isDefault) ?? project.sources[0];
        if (!source?.hostId) throw new Error(`project ${projectId} has no checkout on a machine`);
        const thread = await deps.sdk.threads.spawn({
          projectId,
          prompt: prompt.success,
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
      catch: (error) => new StepFailed({ message: errorText(error), retry: false }),
    }).pipe(
      Effect.catchTag("StepFailed", (error) =>
        fail(
          { ...session, projectId },
          "failed",
          `bb could not start a thread for ${identifier}: ${error.message}`,
        ).pipe(Effect.as(null)),
      ),
    );
  });

  const linkThread = (session: SessionRow) =>
    session.threadUrl
      ? spent(
          session.organizationId,
          updateSessionUrls(session.organizationId, session.sessionId, {
            set: [{ label: "bb thread", url: session.threadUrl }],
          }),
        ).pipe(
          Effect.mapError(fromLinear),
          Effect.andThen(
            Effect.sync(() => store.patchSession(session.sessionId, { linksSet: true }, now())),
          ),
        )
      : Effect.sync(() => store.patchSession(session.sessionId, { linksSet: true }, now()));

  /** Best effort: a failure is logged, never fatal, and the step is not retried. */
  const startIssue = (session: SessionRow, issue: IssueStart["issue"] | null) =>
    Effect.gen(function* () {
      const target = issue === null ? null : startStateFor(issue);
      if (issue !== null && target !== null) {
        yield* spent(
          session.organizationId,
          moveIssue(session.organizationId, issue.id, target.id),
        );
        yield* Effect.logInfo(`Moved ${issue.identifier} to ${target.name}`);
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Could not move ${session.issueIdentifier ?? session.issueId} to a started state: ${error.message}`,
        ),
      ),
      Effect.ensuring(
        Effect.sync(() => store.patchSession(session.sessionId, { issueChecked: true }, now())),
      ),
    );

  /** Reads the issue once per processing attempt; null when the session has none or the read fails. */
  const readIssue = (session: SessionRow) =>
    session.issueId === null
      ? Effect.succeed(null)
      : spent(session.organizationId, issueStart(session.organizationId, session.issueId)).pipe(
          Effect.map((issue): IssueStart["issue"] | null => issue),
          Effect.catch((error) =>
            Effect.logWarning(
              `Could not read Linear issue ${session.issueIdentifier ?? session.issueId}: ${error.message}`,
            ).pipe(Effect.as(null)),
          ),
        );

  /**
   * Posts the acknowledging thought, or, past the stale horizon, the error
   * that explains why no work starts. Returns the session as it is now.
   */
  const acknowledge = Effect.fnUntraced(function* (session: SessionRow) {
    if (session.ackAt !== null || session.state !== "new") return session;
    const age = now() - session.webhookTimestamp;
    if (age > STALE_HORIZON_MS) {
      yield* fail(
        session,
        "expired",
        `bb received this request ${Math.round(age / 60_000)} minutes after it was sent, past Linear's 30-minute stale horizon (bb was offline or unreachable), so it did not start work. Mention bb again to start now.`,
      );
      return store.session(session.sessionId) ?? session;
    }
    const what = session.issueIdentifier ? ` on ${session.issueIdentifier}` : "";
    yield* post(session, "ack", { type: "thought", body: `Starting a bb thread to work${what}.` });
    const ackAt = now();
    const ackLagMs = Math.max(0, ackAt - session.webhookTimestamp);
    store.patchSession(session.sessionId, { ackAt, ackLagMs }, ackAt);
    return store.session(session.sessionId) ?? session;
  });

  /** Spawns the thread, or adopts the one an interrupted spawn made. */
  const ensureThread = Effect.fnUntraced(function* (
    initial: SessionRow,
    created: Created,
    issue: IssueStart["issue"] | null,
  ) {
    let session = initial;
    if (session.state === "starting") {
      const found = yield* findSpawned(session);
      if (found !== null && session.projectId) {
        return (yield* adopt(session, session.projectId, found)) ?? session;
      }
      store.patchSession(session.sessionId, { state: "new" }, now(), "starting");
      session = store.session(session.sessionId) ?? session;
    }
    if (session.state !== "new") return session;
    return (yield* spawn(session, created, issue)) ?? store.session(session.sessionId) ?? session;
  });

  const handleCreated = Effect.fnUntraced(function* (event: PendingEvent, created: Created) {
    const sessionId = created.agentSession.id;
    store.insertSession(newSession(event, created), now());
    const recorded = store.session(sessionId);
    if (recorded === null) return "missing";
    if (FINAL_STATES.has(recorded.state)) return "already-done";
    let session = yield* acknowledge(recorded);
    if (session.state === "expired") return "expired";
    const pending = session.state === "new" || session.state === "starting";
    const issue = pending || !session.issueChecked ? yield* readIssue(session) : null;
    if (pending) session = yield* ensureThread(session, created, issue);
    if (session.state !== "running") return session.state;
    if (!session.linksSet) yield* linkThread(session);
    if (!session.issueChecked) yield* startIssue(session, issue);
    return "started";
  });

  /** Processes one logged event; never fails, so one bad event cannot stop the worker. */
  const processEvent = (event: PendingEvent) =>
    Effect.gen(function* () {
      if (event.type !== "AgentSessionEvent" || event.action !== "created") {
        // Other events (prompted, inbox, permissions) belong to later phases.
        store.finishEvent(event.seq, "ignored", now());
        return;
      }
      const created = decodeCreated(event.payload);
      if (Option.isNone(created)) {
        store.finishEvent(event.seq, "invalid", now(), "not an AgentSessionEvent created body");
        return;
      }
      if (store.installation(created.value.organizationId) === null) {
        store.finishEvent(event.seq, "not-installed", now());
        return;
      }
      const outcome = yield* handleCreated(event, created.value);
      store.finishEvent(event.seq, outcome, now());
    }).pipe(
      Effect.catch((error: StepFailed) =>
        Effect.gen(function* () {
          const attempts = event.attempts + 1;
          if (error.retry && attempts < MAX_ATTEMPTS) {
            const delay = Math.max(retryDelayMs(event.attempts), error.retryAfterMs ?? 0);
            store.deferEvent(event.seq, now() + delay, error.message);
            yield* Effect.logWarning(
              `Linear session event ${event.seq}: ${error.message}; retrying (attempt ${attempts})`,
            );
            return;
          }
          store.finishEvent(event.seq, "failed", now(), error.message);
          yield* Effect.logError(`Linear session event ${event.seq} failed: ${error.message}`);
        }),
      ),
      Effect.catchDefect((defect) =>
        Effect.sync(() => store.finishEvent(event.seq, "failed", now(), errorText(defect))).pipe(
          Effect.andThen(
            Effect.logError(`Linear session event ${event.seq} crashed: ${errorText(defect)}`),
          ),
        ),
      ),
    );

  return { processEvent };
}

export type SessionWorker = ReturnType<typeof sessionWorker>;
export type { Linear };
