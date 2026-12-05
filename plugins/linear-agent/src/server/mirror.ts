/**
 * The thread mirror: it streams each tracked thread's progress into its
 * Linear agent session. bb's thread events only mark a thread dirty (one map
 * lookup, so the many threads Linear did not start cost nothing); a single
 * loop then reads the new events through `threads.events.list` from the
 * session's persisted cursor, maps them to activities (activities.ts), and
 * posts them coalesced, inside the workspace's budget.
 *
 * A turn's end is posted once: `response` when the thread goes idle, `error`
 * when it fails, and only when the cursor moved past the last answered seq.
 * Events are not replayed while bb is down, so `start` reconciles every
 * running session against its thread.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect } from "effect";
import { z } from "zod";
import { type ActivityContent, createActivity, updateSessionUrls } from "./agent-api.ts";
import {
  Budget,
  type Candidate,
  candidatesFrom,
  clip,
  coalesce,
  nextPost,
  type EventRow,
  LIMITS,
  redact,
  SESSION_INTERVAL_MS,
  STREAM_BURST,
  STREAM_RATE_PER_HOUR,
} from "./activities.ts";
import type { LinearCallError } from "./linear.ts";
import type { SessionRow } from "./session-store.ts";
import type { Store } from "./store.ts";

/** The event types the mirror reads; turn events move the cursor once per turn. */
const EVENT_TYPES = ["item/started", "item/completed", "turn/started", "turn/completed"] as const;
/** bb refuses a thread event page over 100 ("Thread event limit cannot exceed 100"). */
const PAGE = 100;
/** Pages read per pump, so one very busy thread cannot hold the loop. */
const MAX_PAGES = 5;
/** How often sessions without a PR link ask the GitHub PR plugin. */
const PR_POLL_MS = 60_000;
/** Sessions stop looking for a PR this long after their last update. */
const PR_LOOKUP_WINDOW_MS = 7 * 24 * 60 * 60_000;
const GITHUB_PR_STATUS = "bb--github-pr-status";

type Terminal = { kind: "response"; text: string | null } | { kind: "error"; text: string | null };

interface Tracked {
  sessionId: string;
  organizationId: string;
  threadId: string;
  dirty: boolean;
  pending: Candidate[];
  terminal: Terminal | null;
  lastPostAt: number;
  /** Posts that failed in a row; a failing session backs off. */
  failures: number;
  /**
   * Read the thread's status before streaming: a turn may have ended before
   * the mirror tracked it (bb restarted, or a turn faster than the spawn).
   */
  checkStatus: boolean;
  retryAt: number;
}

export interface MirrorDeps {
  sdk: Pick<BbPluginApi["sdk"], "threads" | "plugins">;
  store: Store;
  now: () => number;
  secrets: () => readonly string[];
  /** Asks the loop to run soon. */
  wake: () => void;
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

/** The message of an error, or of the error an Effect wrapper (`UnknownError`) carries. */
const errorText = (error: unknown): string => {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

function asContent(candidate: Candidate): ActivityContent {
  return candidate.kind === "thought"
    ? { type: "thought", body: candidate.body }
    : {
        type: "action",
        action: candidate.action,
        parameter: candidate.parameter,
        ...(candidate.result === undefined ? {} : { result: candidate.result }),
      };
}

/** Adds the PR link to sessions whose thread's environment has a pull request now. */
const linkPullRequests = (
  deps: Pick<MirrorDeps, "sdk" | "store" | "now">,
  charge: (organizationId: string) => void,
) =>
  Effect.gen(function* () {
    const { store, now } = deps;
    const time = now();
    const due = store
      .sessionsIn(["running", "ended"])
      .filter((s) => s.environmentId && !s.prUrl && time - s.updatedAt < PR_LOOKUP_WINDOW_MS);
    if (due.length === 0) return;
    const keys = [...new Set(due.map((s) => s.environmentId as string))].slice(0, 200);
    const rows = yield* Effect.tryPromise(() =>
      deps.sdk.plugins.callRpc({
        pluginId: GITHUB_PR_STATUS,
        method: "pullRequests",
        input: { keys },
        outputSchema: PullRequestRows,
      }),
    );
    for (const session of due) {
      const row = rows[session.environmentId as string];
      if (row?.outcome !== "available") continue;
      const { url, number } = row.pullRequest;
      yield* updateSessionUrls(session.organizationId, session.sessionId, {
        add: [{ label: `Pull request #${number}`, url }],
      });
      charge(session.organizationId);
      store.patchSession(session.sessionId, { prUrl: url }, now());
      yield* Effect.logInfo(`Linked ${url} to Linear session ${session.sessionId}`);
    }
  });

export function threadMirror(deps: MirrorDeps) {
  const { store, now } = deps;
  const tracked = new Map<string, Tracked>();
  const budgets = new Map<string, Budget>();
  let nextPrPollAt = 0;
  let prPolling = false;
  let prFailures = 0;

  const budget = (organizationId: string) => {
    let found = budgets.get(organizationId);
    if (found === undefined) {
      found = new Budget(STREAM_RATE_PER_HOUR, STREAM_BURST, now());
      budgets.set(organizationId, found);
    }
    return found;
  };

  const track = (session: SessionRow) => {
    if (session.threadId === null || session.state !== "running") return;
    if (tracked.has(session.threadId)) return;
    tracked.set(session.threadId, {
      sessionId: session.sessionId,
      organizationId: session.organizationId,
      threadId: session.threadId,
      dirty: true,
      pending: [],
      terminal: null,
      lastPostAt: 0,
      failures: 0,
      retryAt: 0,
      checkStatus: true,
    });
    // A new thread may reuse a branch that already has a pull request.
    nextPrPollAt = Math.min(nextPrPollAt, now() + 2_000);
    deps.wake();
  };

  /** A failed post: a 429 blocks the workspace, anything else backs the session off. */
  const noteFailure = (entry: Tracked, error: LinearCallError) =>
    Effect.gen(function* () {
      entry.failures += 1;
      const delay = Math.min(2_000 * 2 ** entry.failures, 5 * 60_000);
      entry.retryAt = now() + delay;
      if (error._tag === "LinearRateLimited") {
        budget(entry.organizationId).block(now() + (error.retryAfterMs ?? 60_000));
      }
      if (entry.failures === 1 || entry.failures % 10 === 0) {
        yield* Effect.logWarning(
          `Posting to Linear session ${entry.sessionId} failed (${error._tag}: ${error.message}); retrying`,
        );
      }
    });

  const post = (entry: Tracked, key: string, content: ActivityContent, ephemeral: boolean) =>
    createActivity(entry.organizationId, {
      sessionId: entry.sessionId,
      key,
      content,
      ephemeral,
    }).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          entry.failures = 0;
          entry.lastPostAt = now();
          store.recordActivity(entry.sessionId, content.type, now());
        }),
      ),
    );

  /** Reads events after the cursor into `pending`, persisting the cursor as it goes. */
  const pump = (entry: Tracked) =>
    Effect.gen(function* () {
      entry.dirty = false;
      const session = store.session(entry.sessionId);
      if (session === null) return;
      let cursor = session.cursorSeq;
      for (let page = 0; page < MAX_PAGES; page += 1) {
        const rows = (yield* Effect.tryPromise(() =>
          deps.sdk.threads.events.list({
            threadId: entry.threadId,
            ...(cursor > 0 ? { afterSeq: String(cursor) } : {}),
            order: "asc",
            limit: String(PAGE),
            types: [...EVENT_TYPES],
          }),
        )) as unknown as EventRow[];
        if (rows.length === 0) break;
        entry.pending.push(...candidatesFrom(rows, deps.secrets()));
        cursor = Math.max(cursor, ...rows.map((row) => Number(row.seq)));
        store.patchSession(entry.sessionId, { cursorSeq: cursor }, now());
        if (rows.length < PAGE) break;
        if (page === MAX_PAGES - 1) entry.dirty = true;
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.sync(() => {
          entry.dirty = true;
          entry.retryAt = now() + 5_000;
        }).pipe(
          Effect.andThen(
            Effect.logWarning(
              `Reading thread ${entry.threadId} events failed: ${errorText(error)}`,
            ),
          ),
        ),
      ),
    );

  /** Posts the turn's end once: pending steps first, then the response or error. */
  const finishTurn = (entry: Tracked, terminal: Terminal) =>
    Effect.gen(function* () {
      const session = store.session(entry.sessionId);
      if (session === null) return;
      // An error also ends a thread that failed before its first turn moved the cursor.
      const due =
        session.cursorSeq > session.answeredSeq ||
        (terminal.kind === "error" && session.lastActivityType !== "error");
      if (!due) {
        entry.terminal = null;
        return;
      }
      const steps = coalesce(entry.pending.filter((c) => c.kind === "action" && !c.ephemeral));
      if (steps !== null) {
        budget(entry.organizationId).charge(now());
        yield* post(entry, `steps:${session.cursorSeq}`, asContent(steps), false);
      }
      entry.pending = [];
      let text = terminal.text;
      if (terminal.kind === "response" && !text) {
        text = (yield* Effect.tryPromise(() =>
          deps.sdk.threads.output({ threadId: entry.threadId }),
        ).pipe(
          Effect.map((output) => output.output),
          Effect.orElseSucceed(() => null),
        )) as string | null;
      }
      const secrets = deps.secrets();
      const content: ActivityContent =
        terminal.kind === "response"
          ? {
              type: "response",
              body: clip(
                redact(text?.trim() || "bb finished this turn without a final message.", secrets),
                LIMITS.response,
              ),
            }
          : {
              type: "error",
              body: clip(
                redact(`bb's thread stopped with an error${text ? `: ${text}` : "."}`, secrets),
                LIMITS.error,
              ),
            };
      budget(entry.organizationId).charge(now());
      yield* post(entry, `${terminal.kind}:${session.cursorSeq}`, content, false);
      store.patchSession(entry.sessionId, { answeredSeq: session.cursorSeq }, now());
      entry.terminal = null;
      // A PR is often opened at the end of a turn.
      nextPrPollAt = Math.min(nextPrPollAt, now() + 5_000);
    });

  /** Posts at most one coalesced activity when the session and workspace allow it. */
  const stream = (entry: Tracked) =>
    Effect.gen(function* () {
      if (entry.pending.length === 0) return;
      if (now() - entry.lastPostAt < SESSION_INTERVAL_MS) return;
      if (!budget(entry.organizationId).tryTake(now())) return;
      const taken = entry.pending;
      const { post: candidate, keep } = nextPost(taken);
      entry.pending = keep;
      if (candidate === null) return;
      const session = store.session(entry.sessionId);
      yield* post(
        entry,
        `stream:${session?.cursorSeq ?? 0}:${taken.length}:${candidate.kind}`,
        asContent(candidate),
        candidate.ephemeral,
      ).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            // Keep the work for the next attempt; newer events append after it.
            entry.pending = [...taken, ...entry.pending.slice(keep.length)];
          }),
        ),
      );
    });

  const step = (entry: Tracked) =>
    Effect.gen(function* () {
      if (now() < entry.retryAt) return;
      // After a 429 nothing posts for the workspace until Linear's Retry-After.
      const blocked = budget(entry.organizationId).blockedAt(now());
      if (blocked !== null) {
        entry.retryAt = blocked;
        return;
      }
      if (entry.checkStatus) yield* checkStatus(entry);
      if (!tracked.has(entry.threadId) || entry.checkStatus) return;
      if (entry.dirty || entry.terminal !== null) yield* pump(entry);
      if (entry.terminal !== null) yield* finishTurn(entry, entry.terminal);
      else yield* stream(entry);
    }).pipe(
      Effect.catchTags({
        LinearNetworkError: (error) => noteFailure(entry, error),
        LinearRateLimited: (error) => noteFailure(entry, error),
        LinearUnauthorized: (error) => noteFailure(entry, error),
        LinearGraphqlError: (error) => noteFailure(entry, error),
        TokenUnavailable: (error) => noteFailure(entry, error),
      }),
    );

  const pollPullRequests = linkPullRequests(deps, (organizationId) =>
    budget(organizationId).charge(now()),
  ).pipe(
    Effect.tap(() => Effect.sync(() => (prFailures = 0))),
    Effect.catch((error) => {
      prFailures += 1;
      const line = `Looking up pull requests through ${GITHUB_PR_STATUS} failed: ${errorText(error)}`;
      // The first failure of a run of them is worth a warning; the repeats are not.
      return prFailures === 1 ? Effect.logWarning(line) : Effect.logDebug(line);
    }),
  );

  /** One pass over every tracked session. Returns when the loop should run again at the latest. */
  const tick = Effect.gen(function* () {
    for (const entry of tracked.values()) yield* step(entry);
    if (!prPolling && now() >= nextPrPollAt) {
      nextPrPollAt = now() + PR_POLL_MS;
      prPolling = true;
      yield* Effect.forkDetach(
        pollPullRequests.pipe(Effect.ensuring(Effect.sync(() => (prPolling = false)))),
      );
    }
  });

  /** Tracks every running session; each one's status is checked on its first step. */
  const reconcile = Effect.sync(() => {
    for (const session of store.sessionsIn(["running"])) track(session);
  });

  /** Queues the end of a turn the thread finished before the mirror saw it. */
  const checkStatus = (entry: Tracked) =>
    Effect.tryPromise(() => deps.sdk.threads.get({ threadId: entry.threadId })).pipe(
      Effect.map((thread) => {
        entry.checkStatus = false;
        if (thread.archivedAt || thread.deletedAt) end(entry.threadId);
        else if (entry.terminal !== null) return;
        else if (thread.status === "idle") entry.terminal = { kind: "response", text: null };
        else if (thread.status === "error") entry.terminal = { kind: "error", text: null };
      }),
      Effect.catch((error) =>
        Effect.sync(() => {
          entry.retryAt = now() + 5_000;
        }).pipe(
          Effect.andThen(
            Effect.logWarning(`Reading thread ${entry.threadId} failed: ${errorText(error)}`),
          ),
        ),
      ),
    );

  const end = (threadId: string) => {
    const entry = tracked.get(threadId);
    if (entry === undefined) return;
    tracked.delete(threadId);
    store.patchSession(entry.sessionId, { state: "ended" }, now(), "running");
  };

  return {
    track,
    tick,
    /** Counts a Linear call made elsewhere (the session worker) against the workspace's bucket. */
    charge(organizationId: string) {
      budget(organizationId).charge(now());
    },
    reconcile,
    /** Retry times and post intervals the loop must wake for. */
    nextWakeAt(): number | null {
      let at: number | null = null;
      const consider = (time: number) => (at = at === null ? time : Math.min(at, time));
      for (const entry of tracked.values()) {
        if (entry.retryAt > now()) consider(entry.retryAt);
        if (entry.pending.length > 0)
          consider(Math.max(entry.lastPostAt + SESSION_INTERVAL_MS, now() + 1_000));
      }
      if (tracked.size > 0) consider(nextPrPollAt);
      return at;
    },
    /** bb's handlers: one map lookup for threads Linear did not start. */
    onThreadEvents(thread: { id: string; environmentId: string | null }) {
      const entry = tracked.get(thread.id);
      if (entry === undefined) return;
      entry.dirty = true;
      if (thread.environmentId) {
        const session = store.session(entry.sessionId);
        if (session !== null && session.environmentId !== thread.environmentId) {
          store.patchSession(entry.sessionId, { environmentId: thread.environmentId }, now());
        }
      }
      deps.wake();
    },
    /** A turn ended: idle posts the response, failed posts the error. */
    onTurnEnded(threadId: string, terminal: Terminal) {
      const entry = tracked.get(threadId);
      if (entry === undefined) return;
      entry.terminal = terminal;
      entry.retryAt = 0;
      deps.wake();
    },
    /** The thread was archived or deleted: the session ends. */
    onGone: end,
  };
}

export type ThreadMirror = ReturnType<typeof threadMirror>;
