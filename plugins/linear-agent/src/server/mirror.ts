/**
 * The thread mirror: the mirror lane's step for one session, and the pull
 * request pass. Each step runs for one session alone, so a slow read never
 * holds another session or workspace.
 *
 * A step:
 * 1. Once per bb start, reads the thread's status: a thread archived,
 *    deleted or failed while bb was away emits nothing to read.
 * 2. Pumps: reads the thread's new events from the session's cursor and
 *    writes their activities to the outbox in the same transaction that moves
 *    the cursor (session-store.ts `applyPumpPage`). A turn's end becomes its
 *    `response` or `error` row there, keyed by its `turn/completed` event.
 * 3. Posts the outbox in order (activities.ts `planPost`). A post's rows are
 *    claimed under a stable key before it is sent, so a retry after a crash
 *    or a lost answer sends the same activity id again.
 *
 * Nothing is kept only in memory, so a restart loses, repeats and reorders
 * nothing; it marks every running session due (`wakeAllRunning`).
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { z } from "zod";
import {
  type EventRow,
  failureRow,
  needsFallbackOutput,
  planPost,
  postContent,
  readPage,
} from "./activities.ts";
import { addSessionUrls, createActivity } from "./agent-api.ts";
import type { SessionRow } from "./session-store.ts";
import { backoffMs, errorText, fromLinear, StepFailed } from "./steps.ts";
import type { Store } from "./store.ts";

/** The event types the pump reads. `item/completed` carries agent messages too. */
const EVENT_TYPES = ["item/started", "item/completed", "turn/started", "turn/completed"] as const;
/** bb refuses a thread event page over 100 ("Thread event limit cannot exceed 100"). */
const PAGE = 100;
/** Pages read per step, so one very busy thread yields to the others; it stays due. */
const MAX_PAGES = 5;
/** Posts sent per step at most; the session stays due for the rest. */
const MAX_POSTS = 10;
/** Back-off after a failed step: 2 s, 6 s, 18 s … at most 5 minutes. */
const FAILURE_RETRY = { base: 2_000, max: 5 * 60_000 };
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

  const readFailed = (what: string) => (error: unknown) =>
    new StepFailed({ message: `${what}: ${errorText(error)}`, retry: true });

  /** Reads the thread once per bb start; true when the session can go on mirroring. */
  const checkStatus = (session: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      if (statusRead.has(session.sessionId)) return true;
      const thread = yield* Effect.tryPromise({
        try: () => deps.sdk.threads.get({ threadId }),
        catch: readFailed("reading the thread"),
      });
      statusRead.add(session.sessionId);
      if (thread.archivedAt || thread.deletedAt) {
        store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
        return false;
      }
      if (thread.status === "error" && session.failedText === null) {
        store.patchSession(session.sessionId, { failedText: "" }, now());
      }
      return true;
    });

  /** Reads new events into the outbox; returns whether the thread is drained. */
  const pump = (initial: SessionRow, threadId: string) =>
    Effect.gen(function* () {
      const gen = initial.pumpGen;
      let cursor = initial.cursorSeq;
      let turn = { turnState: initial.turnState, turnMessage: initial.turnMessage };
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const events = (yield* Effect.tryPromise({
          try: () =>
            deps.sdk.threads.events.list({
              threadId,
              ...(cursor > 0 ? { afterSeq: String(cursor) } : {}),
              order: "asc",
              limit: String(PAGE),
              types: [...EVENT_TYPES],
            }),
          catch: readFailed("reading thread events"),
        })) as unknown as EventRow[];
        if (events.length > 0) {
          const fallback = needsFallbackOutput(events, turn)
            ? yield* Effect.tryPromise({
                try: () => deps.sdk.threads.output({ threadId }),
                catch: readFailed("reading the thread's output"),
              }).pipe(Effect.map((output) => output.output as string | null))
            : null;
          const read = readPage(events, turn, deps.secrets(), fallback);
          cursor = Math.max(cursor, ...events.map((event) => Number(event.seq)));
          store.applyPumpPage(
            initial.sessionId,
            { ...read, cursorSeq: cursor, clearFailed: false },
            now(),
          );
          turn = { turnState: read.turnState, turnMessage: read.turnMessage };
        }
        if (events.length < PAGE) {
          finishDrain(initial.sessionId, cursor, turn);
          store.finishPump(initial.sessionId, gen);
          return true;
        }
      }
      return false;
    });

  /** After a drain: a failure bb reported that no turn answered becomes the turn's error. */
  const finishDrain = (
    sessionId: string,
    cursor: number,
    turn: { turnState: SessionRow["turnState"]; turnMessage: string | null },
  ) => {
    const failedText = store.session(sessionId)?.failedText ?? null;
    if (failedText === null) return;
    const answered = turn.turnState === "failed";
    store.applyPumpPage(
      sessionId,
      {
        rows: answered ? [] : [failureRow(cursor, failedText || null, deps.secrets())],
        cursorSeq: cursor,
        turnState: "failed",
        turnMessage: null,
        clearFailed: true,
      },
      now(),
    );
  };

  /** Posts the outbox in order; returns when it should run again (null: nothing to post). */
  const post = (sessionId: string) =>
    Effect.gen(function* () {
      for (let sent = 0; sent < MAX_POSTS; sent += 1) {
        const session = store.session(sessionId);
        if (session === null) return null;
        const next = planPost(store.outbox(sessionId), now(), session.lastPostAt);
        if (next.kind === "idle") return null;
        if (next.kind === "wait") return next.until;
        const rows = next.kind === "resend" ? next.rows : next.claim;
        if (next.kind === "post") {
          store.claimPost(
            sessionId,
            next.postKey,
            next.claim.map((row) => row.id),
            next.drop.map((row) => row.id),
          );
        }
        const { content, ephemeral } = postContent(rows);
        const outcome = yield* createActivity(
          session.organizationId,
          { sessionId, key: next.postKey, content, ephemeral },
          next.stream ? "stream" : "normal",
        ).pipe(
          Effect.mapError((error) => fromLinear(error, "posting an activity")),
          Effect.as("sent" as const),
          // Refused for good (a malformed activity, or an id Linear already
          // holds after a lost answer): drop it so the rows behind it go out.
          Effect.catchTag("StepFailed", (error) =>
            error.retry
              ? Effect.fail(error)
              : Effect.logError(
                  `Linear refused an activity for session ${sessionId}; dropping it: ${error.message}`,
                ).pipe(Effect.as("dropped" as const)),
          ),
        );
        store.deletePost(sessionId, next.postKey);
        const at = now();
        if (outcome === "sent") store.recordActivity(sessionId, content.type, at);
        store.patchSession(sessionId, { lastPostAt: at, mirrorFailures: 0 }, at);
      }
      return now();
    });

  /** The mirror lane's step for one session. Sets its next deadline before it returns. */
  const step = (initial: SessionRow) =>
    Effect.gen(function* () {
      let drained = true;
      if (initial.state === "running" && initial.threadId !== null) {
        const live = yield* checkStatus(initial, initial.threadId);
        const session = store.session(initial.sessionId) ?? initial;
        if (live && (session.pumpGen > session.pumpDoneGen || session.failedText !== null)) {
          drained = yield* pump(session, initial.threadId);
        }
      }
      const postAt = yield* post(initial.sessionId);
      const due = drained ? postAt : now();
      store.patchSession(initial.sessionId, { mirrorDueAt: due }, now());
    }).pipe(
      Effect.catchTag("StepFailed", (error) =>
        Effect.gen(function* () {
          const session = store.session(initial.sessionId) ?? initial;
          const failures = session.mirrorFailures;
          const delay =
            error.retryAfterMs ?? backoffMs(failures, FAILURE_RETRY.base, FAILURE_RETRY.max);
          store.patchSession(
            initial.sessionId,
            {
              mirrorDueAt: now() + delay,
              mirrorFailures: error.retryAfterMs === undefined ? failures + 1 : failures,
            },
            now(),
          );
          if (error.retryAfterMs === undefined && (failures === 0 || failures % 10 === 9)) {
            yield* Effect.logWarning(
              `Mirroring Linear session ${initial.sessionId}: ${error.message}; retrying`,
            );
          }
        }),
      ),
    );

  /**
   * One pull request pass: the least recently checked eligible sessions, each
   * by its own environment, so every session gets its turn.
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
      if (row?.outcome !== "available") continue;
      const { url, number } = row.pullRequest;
      yield* addSessionUrls(session.organizationId, session.sessionId, [
        { label: `Pull request #${number}`, url },
      ]).pipe(Effect.mapError((error) => fromLinear(error, "linking the pull request")));
      store.patchSession(session.sessionId, { prUrl: url }, now());
      yield* Effect.logInfo(`Linked ${url} to Linear session ${session.sessionId}`);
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
    /** The thread was archived or deleted: the session ends, its outbox still drains. */
    onGone(session: SessionRow) {
      store.patchSession(session.sessionId, { state: "ended" }, now(), "running");
    },
  };
}

export type ThreadMirror = ReturnType<typeof threadMirror>;
