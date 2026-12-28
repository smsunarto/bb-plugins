import { Cause, Effect, Schedule } from "effect";
import type { ThreadRun } from "./db";
import { isAwaitingChildren } from "./dispatch";
import { messageOf, recover, sdkErrorCode, type ServerContext } from "./server-context";
import type { PullRequest } from "./types";
import { verifyLive, verifyShadow, type VerifiedStatus } from "./verify";

/**
 * Outcomes that need no human follow-up. Failures, empty runs, and attribution
 * drift keep their thread open so they stay visible in the sidebar.
 */
const SETTLED_STATUSES: ReadonlySet<VerifiedStatus> = new Set(["commented", "shadowed"]);

/** Error events `describeThreadFailure` reads, newest first, at most this many. */
export const FAILURE_EVENT_TYPES = ["provider/error", "system/error"] as const;
export const FAILURE_EVENT_LIMIT = 10;

/**
 * The newest error among `events`, as `type: message`. `events` is newest
 * first, as `threads.events.list({ order: "desc" })` returns it; a row keeps
 * the event's fields under `data`.
 */
export function latestErrorDetail(events: readonly unknown[]): string | null {
  for (const raw of events) {
    if (typeof raw !== "object" || raw === null) continue;
    const event = raw as { type?: unknown; data?: unknown; message?: unknown; error?: unknown };
    const type = typeof event.type === "string" ? event.type : "";
    if (!type.includes("error")) continue;
    const data =
      typeof event.data === "object" && event.data !== null
        ? (event.data as { message?: unknown; error?: unknown })
        : {};
    const message = [data.message, data.error, event.message, event.error].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    );
    return `${type}: ${message ?? JSON.stringify(raw).slice(0, 400)}`;
  }
  return null;
}

/**
 * `thread.failed`'s `error` is only the latest system/error message, so a
 * provider-level rejection (bad model, auth, cold-start) arrives as null and
 * the run would record a useless "it failed". Recover the real message from
 * the event log, which is where provider/error actually lands.
 */
const describeThreadFailure = Effect.fnUntraced(function* (
  ctx: ServerContext,
  threadId: string,
  reported: string | null,
) {
  if (reported !== null && reported.trim().length > 0) return reported;
  // Only the newest few error events: a long review's full log is thousands of rows.
  const detail = yield* Effect.promise(async (signal) =>
    ctx.bb.sdk.threads.events.list({
      threadId,
      order: "desc",
      limit: FAILURE_EVENT_LIMIT,
      types: FAILURE_EVENT_TYPES,
      signal,
    }),
  ).pipe(
    Effect.map((events) => latestErrorDetail(Array.isArray(events) ? events : [])),
    recover((error) =>
      Effect.as(
        Effect.logWarning(`could not read failure detail for ${threadId}: ${messageOf(error)}`),
        null,
      ),
    ),
  );
  return detail ?? "the review thread failed (no error detail recorded — open the thread)";
});

/**
 * Settles a cleanly finished review thread with bb's Archive, which the
 * sidebar calls Settle. Verification can take seconds, so the thread is read
 * again first: one the human resumed, or whose later turn failed, stays open.
 * The run is already recorded, so a failed archive only leaves the thread
 * open for the human to settle.
 */
export const settleThread = Effect.fnUntraced(function* (
  ctx: ServerContext,
  threadId: string,
  status: VerifiedStatus,
) {
  if (!SETTLED_STATUSES.has(status)) return;
  // A PR's review thread stays open for follow-up reviews until the PR closes.
  if (ctx.store.isOpenReviewThread(threadId)) return;
  if (!(yield* Effect.promise(() => ctx.readSettings())).settleFinishedThreads) return;
  yield* Effect.gen(function* () {
    const thread = yield* Effect.promise(async () => ctx.bb.sdk.threads.get({ threadId }));
    if (thread.status !== "idle" || thread.archivedAt !== null) return;
    yield* Effect.promise(async () => ctx.bb.sdk.threads.archive({ threadId }));
  }).pipe(
    recover((error) =>
      Effect.logWarning(`could not settle review thread ${threadId}: ${messageOf(error)}`),
    ),
  );
});

/**
 * Settles the review threads of PRs that are no longer open, merged or
 * closed. A thread still running waits for a later poll.
 */
export const settleClosedReviewThreads = Effect.fnUntraced(function* (
  ctx: ServerContext,
  repo: string,
  openPullRequests: Map<number, PullRequest>,
) {
  const closed = ctx.store
    .listOpenReviewThreads(repo)
    .filter(({ prNumber }) => !openPullRequests.has(prNumber));
  if (closed.length === 0) return;
  const { settleFinishedThreads } = yield* Effect.promise(() => ctx.readSettings());
  for (const { threadId } of closed) {
    const settle = Effect.sync(() => ctx.store.settleReviewThread(threadId, Date.now()));
    yield* Effect.gen(function* () {
      const thread = yield* Effect.promise(async () => ctx.bb.sdk.threads.get({ threadId }));
      if (thread.archivedAt === null) {
        if (thread.status !== "idle" && thread.status !== "error") return;
        if (settleFinishedThreads) {
          yield* Effect.promise(async () => ctx.bb.sdk.threads.archive({ threadId }));
        }
      }
      yield* settle;
    }).pipe(
      recover((error) =>
        sdkErrorCode(error) === "thread_not_found"
          ? settle
          : Effect.logWarning(`could not settle review thread ${threadId}: ${messageOf(error)}`),
      ),
    );
  }
});

/** Records a claimed run's outcome: the failure, or what verification finds. */
const settleRun = Effect.fnUntraced(function* (
  ctx: ServerContext,
  run: ThreadRun,
  finalMessage: string | null,
  failure: string | null,
) {
  if (failure !== null) {
    ctx.store.updateRun(run.id, { status: "failed", detail: failure });
    ctx.announce();
    return;
  }

  const result =
    run.mode === "shadow"
      ? verifyShadow({ runId: run.id, finalMessage })
      : yield* Effect.suspend(() =>
          verifyLive({
            gh: ctx.getGh(),
            repo: run.repo,
            prNumber: run.prNumber,
            targetKind: run.targetKind,
            runId: run.id,
            startedAt: run.startedAt,
            authenticatedLogin: ctx.getGhLogin(),
          }),
        ).pipe(
          // GitHub's list endpoints can lag a just-submitted review, so a
          // bare no_comment gets one retry before it is believed.
          Effect.repeat({
            schedule: Schedule.spaced("4 seconds"),
            while: (verified) => verified.status === "no_comment",
            times: 1,
          }),
          // The finish is already claimed, so no later thread event retries this
          // run; record the failure and leave `bb slopcop verify` as the way back.
          Effect.tapCause((cause) =>
            Effect.sync(() => {
              if (Cause.hasInterruptsOnly(cause)) return;
              ctx.store.updateRun(run.id, {
                status: "failed",
                detail: `verification failed: ${messageOf(Cause.squash(cause))}`,
              });
              ctx.announce();
            }),
          ),
        );

  // Recording the outcome takes the run out of `reviewing`, so no later pass
  // would come back to settle its thread; a stop waits for the settle too.
  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      ctx.store.replaceComments(run.id, result.comments);
      ctx.store.updateRun(run.id, {
        status: result.status,
        detail: result.detail,
        commentCount: result.comments.length,
      });
      ctx.announce(run.id);
      yield* Effect.logInfo(
        `run ${run.id} (${run.ruleName} ${run.targetKind} #${run.prNumber}) -> ${result.status}`,
      );
      yield* settleThread(ctx, run.threadId, result.status);
    }),
  );
});

/**
 * Settles the run `claim` hands over, holding it in `verifying` until its
 * outcome is recorded. The claim and the hold are one step, so no pass can
 * see a claim of ours that is not held.
 */
function settleClaimed(
  ctx: ServerContext,
  verifying: Set<string>,
  claim: () => ThreadRun | null,
  finalMessage: string | null,
  failure: string | null,
) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const run = claim();
      if (run !== null) verifying.add(run.threadId);
      return run;
    }),
    (run) => (run === null ? Effect.void : settleRun(ctx, run, finalMessage, failure)),
    (run) => Effect.sync(() => run !== null && verifying.delete(run.threadId)),
  );
}

function finishRun(
  ctx: ServerContext,
  verifying: Set<string>,
  run: ThreadRun,
  finalMessage: string | null,
  failure: string | null,
) {
  return failure === null && isAwaitingChildren(finalMessage)
    ? Effect.void
    : settleClaimed(
        ctx,
        verifying,
        () => ctx.store.claimFinished(run, Date.now()),
        finalMessage,
        failure,
      );
}

function reconcileRun(ctx: ServerContext, verifying: Set<string>, run: ThreadRun) {
  const { threadId } = run;
  // An unclaimed run is claimed here, and a thread event that claims it first
  // wins; a claim no one here holds is one a reload interrupted, and stands.
  const finish = (finalMessage: string | null, failure: string | null) =>
    run.finishedAt === null
      ? finishRun(ctx, verifying, run, finalMessage, failure)
      : settleClaimed(
          ctx,
          verifying,
          () => {
            // Two reload recovery passes can finish looking up the same row.
            if (verifying.has(threadId)) return null;
            const current = ctx.store.getRun(run.id);
            return current?.status === "reviewing" &&
              current.threadId === threadId &&
              current.finishedAt === run.finishedAt
              ? run
              : null;
          },
          finalMessage,
          failure,
        );

  return Effect.gen(function* () {
    // A claim this process holds is under verification by the event that made it.
    if (run.finishedAt !== null && verifying.has(threadId)) return;
    const thread = yield* Effect.promise(async () => ctx.bb.sdk.threads.get({ threadId }));
    if (thread.archivedAt !== null) {
      yield* finish(null, "review thread archived before it reported");
    } else if (thread.status === "idle") {
      const { output } = yield* Effect.promise(async () => ctx.bb.sdk.threads.output({ threadId }));
      if (!isAwaitingChildren(output)) yield* finish(output, null);
    } else if (thread.status === "error") {
      yield* finish(null, yield* describeThreadFailure(ctx, threadId, null));
    }
  }).pipe(
    recover((error) =>
      sdkErrorCode(error) === "thread_not_found"
        ? finish(null, "review thread no longer exists")
        : Effect.logWarning(`could not reconcile review thread ${threadId}: ${messageOf(error)}`),
    ),
  );
}

/**
 * Finishes a run from a thread event; what cannot be recorded is logged.
 * Unloading the plugin interrupts it, and the next load reconciles the run.
 */
function finishInBackground(
  ctx: ServerContext,
  threadId: string,
  finish: Effect.Effect<void, unknown>,
): void {
  ctx.runtime.fork(
    finish.pipe(
      recover((error) =>
        Effect.logError(`could not finish the run for thread ${threadId}: ${messageOf(error)}`),
      ),
    ),
  );
}

export function createReconciler(ctx: ServerContext) {
  /**
   * Threads whose claim this process holds, from the claim until the outcome is
   * recorded. Only the holder adds and removes its own entry, so reconciliation
   * can tell a claim under verification here from one a reload interrupted.
   */
  const verifying = new Set<string>();

  return {
    /**
     * Settles every run still marked `reviewing` from what its thread says now.
     * Thread events only reach a running plugin: a thread that finished, failed,
     * was archived or was deleted while SlopCop was disabled or reloading never
     * reports, and its run would hold a concurrency slot for good. A run a
     * reload caught between its claim and its verification is picked up the
     * same way. Runs ahead of every poll pass, so the cap counts only threads
     * that are really running.
     */
    reconcileReviewing: () =>
      Effect.forEach(ctx.store.listReviewing(), (run) => reconcileRun(ctx, verifying, run), {
        concurrency: "unbounded",
        discard: true,
      }),

    registerThreadEvents: () => {
      ctx.bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
        const run = ctx.store.pendingRun(thread.id);
        if (run === null) return;
        finishInBackground(ctx, thread.id, finishRun(ctx, verifying, run, lastAssistantText, null));
      });

      ctx.bb.events.on("thread.failed", ({ thread, error }) => {
        // Most failed threads are not reviews; skip reading their event logs.
        const run = ctx.store.pendingRun(thread.id);
        if (run === null) return;
        finishInBackground(
          ctx,
          thread.id,
          describeThreadFailure(ctx, thread.id, error).pipe(
            Effect.flatMap((detail) => finishRun(ctx, verifying, run, null, detail)),
          ),
        );
      });

      // A review thread put away by hand ends its run too; otherwise the run sits
      // at "reviewing" and holds a concurrency slot with nothing left to free it.
      ctx.bb.events.on("thread.archived", ({ thread }) => {
        const run = ctx.store.pendingRun(thread.id);
        if (run === null) return;
        finishInBackground(
          ctx,
          thread.id,
          finishRun(ctx, verifying, run, null, "review thread archived before it reported"),
        );
      });
      ctx.bb.events.on("thread.deleted", ({ thread }) => {
        const run = ctx.store.pendingRun(thread.id);
        if (run === null) return;
        finishInBackground(
          ctx,
          thread.id,
          finishRun(ctx, verifying, run, null, "review thread deleted before it reported"),
        );
      });
    },
  };
}

export type Reconciler = ReturnType<typeof createReconciler>;
