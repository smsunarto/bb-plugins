import { Effect, Fiber, Latch, Result } from "effect";
import { OBLIGATION_OVERDUE_MS } from "./store/outcomes.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ANSWER_MAX_ATTEMPTS, deliverAnswer, postAnsweredComment } from "./asks.ts";
import { isNotFound } from "./audience.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  joinCrew,
  listCrew,
  listCrewMetadata,
  steer,
  type CrewMetadata,
  type ListedThread,
  readInteractions,
} from "./crew.ts";
import { errorMessage, httpStatus } from "../core/errors.ts";
import {
  call,
  claiming,
  orFail,
  readOnce,
  supervised,
  toItsEnd,
  within,
  type Work,
} from "./effects.ts";
import { hasFallbackCandidates, runFallbacks, type FallbackOptions } from "./fallback.ts";
import { leased } from "./locks.ts";
import { sendPush } from "./push.ts";
import type { Runtime } from "./runtime.ts";
import { pendingChanges, type InstructionChange } from "./served.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS } from "../core/roles.ts";
import { isNeverAttachedCrew, RECONCILE_BUDGET_MS, reconcileCrew } from "./spawn.ts";
import { settleStarts } from "./starts.ts";
import { crewTag } from "../contract/rpc.ts";
import { age, eligibleStall } from "./status.ts";
import { NOTICE, type Fallback } from "./store.ts";
import { liveStatusFromThread, type CrewRow } from "./issues.ts";
import { pushReportUndeliverable, retryReports } from "./reports.ts";

/**
 * The background check: one pass a minute while any Captain has live crew, or
 * an answer or report wake still being retried, otherwise idle until a Captain gains a child.
 * A pass wakes a Captain once per stall, retries undelivered answers, tells
 * live Captain and crew threads about edits to their instruction files, and
 * sends the once-only pushes. Every once-only effect is claimed in `notices`
 * before it is sent, so a reload or two overlapping passes send it at most once.
 *
 * Per Captain a pass costs one `threads.list` of its children, plus one crew
 * read (`issues.ts`) over only the idle children and those with no role row; no
 * interactions or PR reads. Unseen active links get
 * bounded thread lookups. A failed crew thread adds the reads `fallback.ts` needs to judge and restart it, once per failure.
 *
 * The loop is one fiber the service owns, so a reload ends a pass at once
 * instead of after its slowest read, and nothing is written after the
 * plugin's database has closed.
 */

export const CHECK_INTERVAL_MS = 60_000;
/** With no crew and no answer to retry, a pass runs on a thread event, or this often as a safety net. */
export const IDLE_INTERVAL_MS = 15 * 60_000;
/** How long a stall lasts, from the pass that first saw it, before the Captain is woken. */
export const STALL_WAKE_AFTER_MS = 15 * 60_000;
/** Pokes within this window share one pass, so a burst of thread events runs one pass, not one each. */
export const POKE_DEBOUNCE_MS = 2_000;
/**
 * An instruction notice bb refuses with HTTP 409 (provider disabled, environment
 * unavailable) is retried after 1, 2, 4, ... minutes, at most this many times,
 * until the thread next turns active or `configure` runs for it.
 */
export const REFUSED_MAX_ATTEMPTS = 6;
const REFUSED_BASE_MS = CHECK_INTERVAL_MS;
const REFUSED_MAX_DELAY_MS = 60 * 60_000;
/** One Captain's reads and sends; a slower Captain is skipped this pass, not waited for. */
export const CAPTAIN_DEADLINE_MS = 20_000;
const CAPTAIN_CONCURRENCY = 4;
/** One answer retry's send, so a hung send cannot hold the pass. */
const SEND_DEADLINE_MS = 20_000;

export type CheckDeps = Pick<
  CommandDeps,
  | "bb"
  | "fork"
  | "store"
  | "registry"
  | "tasks"
  | "issues"
  | "files"
  | "now"
  | "ship"
  | "drive"
  | "taskGuard"
  | "wakeCheck"
  | "spawnDeadlineMs"
>;

export type PassResult = {
  /** The next pass runs in a minute; otherwise only on a thread event or the idle interval. */
  busy: boolean;
  /** Captains whose pass was skipped because a read failed or ran past its deadline. */
  skipped: string[];
};

/** Per thread: refused instruction sends so far, and when the next may go. In memory: a reload re-arms. */
type Refusals = Map<string, { attempts: number; nextAt: number }>;

export type Check = ReturnType<typeof createCheck>;

export type CheckOptions = {
  obligationOverdueMs?: number;
  pokeDebounceMs?: number;
  /** Override one Captain's pass deadline; tests shorten it. */
  captainDeadlineMs?: number;
  /** Override fallback check deadlines/budget; tests shorten them. */
  fallback?: FallbackOptions;
};

export function createCheck(deps: CheckDeps, options: CheckOptions = {}) {
  const pokeDebounceMs = options.pokeDebounceMs ?? POKE_DEBOUNCE_MS;
  const captainDeadlineMs = options.captainDeadlineMs ?? CAPTAIN_DEADLINE_MS;
  /** Open once somebody asks for a pass, which ends the loop's wait. */
  const wanted = Latch.makeUnsafe();
  let gathering = false;
  let running: Work<PassResult> | null = null;
  let disposed = false;
  const refusals: Refusals = new Map();
  const watches = new Map<string, AbortController>();

  const releaseWatch = (captainId: string) => {
    watches.get(captainId)?.abort();
    watches.delete(captainId);
  };
  const releaseAllWatches = () => {
    for (const id of watches.keys()) releaseWatch(id);
  };
  const syncWatch = (captainId: string, needed: boolean) => {
    if (!needed) {
      releaseWatch(captainId);
      return;
    }
    if (disposed || watches.has(captainId) || !deps.tasks.watchBinding) return;
    const controller = new AbortController();
    watches.set(captainId, controller);
    deps.tasks.watchBinding(captainId, controller.signal, () => {});
  };

  /** Run a pass soon, sharing it with every other poke in the debounce window. Never waits for it. */
  const poke = () => {
    if (disposed || gathering) return;
    gathering = true;
    deps.fork(
      Effect.sleep(pokeDebounceMs).pipe(
        Effect.andThen(
          Effect.sync(() => {
            gathering = false;
            wanted.openUnsafe();
          }),
        ),
      ),
    );
  };

  /** Let a thread's refused instruction notice be tried again on the next pass. */
  const rearm = (threadId: string) => void refusals.delete(threadId);

  const captainPass = (
    captain: Captain,
    seenLiveThreadIds: Set<string>,
    reconcileBudgetMs: number,
  ) =>
    checkCaptain(
      deps,
      captain,
      seenLiveThreadIds,
      refusals,
      syncWatch,
      options.fallback,
      reconcileBudgetMs,
      options.obligationOverdueMs,
    ).pipe(
      leased(() => deps.store.beginActivity(captain.threadId)),
      within(captainDeadlineMs),
      orFail,
    );

  const runPass = Effect.gen(function* () {
    // Retry the wakes of `bb captain report` reports a send missed. A report
    // that turns undeliverable pushes from its settle, whatever its crew is doing.
    const recovery =
      deps.store.pendingIntents().length > 0
        ? yield* call(deps.tasks.recoverWrites).pipe(
            within(10_000),
            supervised((error) =>
              deps.bb.log.warn("write recovery paused: " + errorMessage(error)),
            ),
            Effect.forkChild({ startImmediately: true }),
          )
        : null;
    yield* retryReports(deps);
    const captains = deps.store.liveCaptains();
    const skipped: string[] = [];
    const reconcileBudgetMs = Math.min(
      RECONCILE_BUDGET_MS,
      Math.max(100, Math.floor(captainDeadlineMs / 3)),
    );
    const seenLiveThreadIds = new Set<string>();
    const activeCaptains = new Set(
      captains.filter((c) => !deps.store.isMoving(c.threadId)).map((c) => c.threadId),
    );
    for (const id of watches.keys()) if (!activeCaptains.has(id)) releaseWatch(id);
    const outcomes = yield* Effect.forEach(
      captains,
      (captain) =>
        Effect.suspend(() =>
          deps.store.isMoving(captain.threadId)
            ? Effect.succeed({ crew: 0 })
            : captainPass(captain, seenLiveThreadIds, reconcileBudgetMs),
        ).pipe(
          Effect.catch((error) =>
            Effect.sync(() => {
              deps.bb.log.warn(`check skipped ${captain.threadId}: ${errorMessage(error)}`);
              skipped.push(captain.threadId);
              return { crew: 0 };
            }),
          ),
        ),
      { concurrency: CAPTAIN_CONCURRENCY },
    );
    yield* reconcileIssueThreads(deps, seenLiveThreadIds);
    yield* retryAnswers(deps);
    yield* retryHeldComments(deps);
    if (recovery) {
      yield* Fiber.join(recovery);
      // Deliver reports recovered during this pass without delaying previously due wakes.
      yield* retryReports(deps);
    }
    const busy =
      deps.store.pendingIntents().length > 0 ||
      deps.store.crewStarts().length > 0 ||
      deps.store.heldComments().some((c) => c.attempts < ANSWER_MAX_ATTEMPTS) ||
      skipped.length > 0 ||
      outcomes.some((outcome) => outcome.crew > 0) ||
      deps.store.undeliveredAnswers(ANSWER_MAX_ATTEMPTS).length > 0 ||
      deps.store.owesReports();
    return { busy, skipped };
  });

  /**
   * One pass; a call while one runs shares it, so passes never overlap within this
   * instance. It ends early once everybody waiting for it is gone.
   */
  const pass: Work<PassResult> = Effect.suspend(() => {
    if (deps.store.maintenance().enabled) {
      releaseAllWatches();
      return Effect.succeed({ busy: false, skipped: [] });
    }
    return (running ??= readOnce(
      runPass.pipe(
        leased(() => deps.store.admit("freeze")),
        Effect.ensuring(Effect.sync(() => (running = null))),
      ),
    ));
  });

  /** The background service: pass after pass, each a while after the last or once one is wanted. */
  const loop = Effect.gen(function* () {
    for (;;) {
      wanted.closeUnsafe();
      const busy = yield* pass.pipe(
        orFail,
        Effect.map((result) => result.busy),
        Effect.catch((error) =>
          Effect.sync(() => {
            deps.bb.log.warn(`check pass failed: ${errorMessage(error)}`);
            return true;
          }),
        ),
      );
      yield* wanted.await.pipe(Effect.timeoutOption(busy ? CHECK_INTERVAL_MS : IDLE_INTERVAL_MS));
    }
  });

  return {
    pass,
    poke,
    rearm,
    /** Register the service loop and the events that end an idle wait. */
    register(
      bb: Pick<BbPluginApi, "background" | "events" | "onDispose">,
      service: Runtime["service"],
    ): void {
      bb.onDispose(() => {
        disposed = true;
        releaseAllWatches();
      });
      const nudge = ({ thread }: { thread: { parentThreadId: string | null } }) => {
        if (deps.registry.get(thread.parentThreadId) !== null) poke();
      };
      bb.events.on("thread.created", nudge);
      // A crew thread that fails on a rate limit is restarted on the next rung.
      bb.events.on("thread.failed", nudge);
      bb.events.on("experimental_thread.parentChanged", nudge);
      // A thread that runs again can take the notice bb refused it.
      bb.events.on("thread.active", ({ thread }) => {
        rearm(thread.id);
        // A thread a fallback held as failed is running again.
        deps.store.releaseFallbackHold(thread.id);
      });
      bb.background.service("check", { start: service(loop) });
    },
  };
}

/** Read Captain metadata for all children; a read error logs and degrades instead of skipping the pass. */
const readCaptainMetadata = (
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
): Effect.Effect<Map<string, CrewMetadata>> => {
  if (threads.length === 0) return Effect.succeed(new Map());
  const ids = threads.map((thread) => thread.id);
  return listCrewMetadata(deps.bb, captain.threadId, ids).pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        deps.bb.log.warn(
          `crew metadata read for ${captain.threadId} skipped: ${errorMessage(error)}`,
        );
        return new Map<string, CrewMetadata>();
      }),
    ),
  );
};

/** Read the crew rows at most once for the pass; fails only when stall or backfill needs them. */
const readPassSnapshot = (
  deps: CheckDeps,
  captainId: string,
  snapshotIds: readonly string[],
  requiredForStalls: boolean,
): Work<CrewRow[] | null> => {
  if (snapshotIds.length === 0) return Effect.succeed([]);
  const read = deps.issues.read(snapshotIds, captainId);
  if (requiredForStalls) return read;
  return read.pipe(
    Effect.catch((error) =>
      Effect.sync(() => {
        deps.bb.log.warn(`crew snapshot for ${captainId} skipped: ${errorMessage(error)}`);
        return null;
      }),
    ),
  );
};

/** Per-read cap and concurrency of the hold checks. */
export const HOLD_READ_DEADLINE_MS = 3_000;
const HOLD_READ_CONCURRENCY = 4;
/** Cap on all of a pass's hold checks, well inside `CAPTAIN_DEADLINE_MS`; the rest wait a pass. */
export const HOLD_READS_BUDGET_MS = 5_000;

/**
 * Keep fallback holds in step with what each held thread did. One that runs
 * again, seen running or with a `turn/started` after the held turn, is
 * released and reads as crew again. A released blocked row closes once a
 * later `turn/completed` exists and its Blocked wake was sent. A mark-read,
 * pin or rename moves `updatedAt` but starts no turn, so nothing changes;
 * events are read only after `updatedAt` moved since the last check. A row
 * whose later `turn/completed` was read while its Blocked wake was unsent is
 * not marked checked, so the first pass after the wake reads it again and
 * closes it, and the next quota turn is judged. A read
 * that fails, runs out its deadline, or falls outside the pass's budget
 * leaves that row as it was until the next pass, and never costs the rest.
 */
const releaseFallbackHolds = Effect.fnUntraced(function* (
  deps: CheckDeps,
  threads: readonly ListedThread[],
  options?: FallbackOptions,
) {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const toRead: { thread: ListedThread; fallback: Fallback; heldSeq: number }[] = [];
  for (const fallback of deps.store.heldFallbacks([...byId.keys()])) {
    const thread = byId.get(fallback.failedThreadId);
    if (thread === undefined || fallback.heldSeq === null) continue;
    if (thread.status !== "idle") {
      deps.store.releaseFallbackHold(thread.id);
      continue;
    }
    // A released row needs a read only to close, and it closes only once its wake was sent.
    if (fallback.holdReleased && fallback.wokeAt === null) continue;
    if (fallback.heldCheckedAt === thread.updatedAt) continue;
    toRead.push({ thread, fallback, heldSeq: fallback.heldSeq });
  }
  if (toRead.length === 0) return;
  yield* Effect.forEach(
    toRead,
    ({ thread, fallback, heldSeq }) =>
      Effect.gen(function* () {
        const events = yield* call((sig) =>
          deps.bb.sdk.threads.events.list({
            threadId: thread.id,
            types: ["turn/started", "turn/completed"],
            order: "desc",
            limit: "2",
            signal: sig,
          }),
        ).pipe(within(options?.holdReadDeadlineMs ?? HOLD_READ_DEADLINE_MS));

        const later = events.filter((event) => event.seq > heldSeq);
        if (later.length > 0) deps.store.releaseFallbackHold(thread.id);
        if (!later.some((event) => event.type === "turn/completed")) {
          deps.store.setFallbackHoldChecked(thread.id, thread.updatedAt);
        } else if (fallback.wokeAt !== null) {
          // Close a released blocked fallback whose wake was sent: its row and wake
          // notice go, and the turns it answered are never judged again, so only a
          // later quota turn opens a fallback and wakes afresh.
          const closedSeq = deps.store.closeReleasedFallback(thread.id);
          if (closedSeq !== null) {
            deps.store.forgetNotice(NOTICE.fallbackWake(thread.id));
            deps.store.setAgyFloorSeq(thread.id, closedSeq);
          }
        }
      }).pipe(
        supervised((error) =>
          deps.bb.log.warn(
            `fallback hold on ${thread.id} not checked, next pass retries: ${errorMessage(error)}`,
          ),
        ),
      ),
    { concurrency: HOLD_READ_CONCURRENCY, discard: true },
  ).pipe(Effect.timeoutOption(options?.holdReadsBudgetMs ?? HOLD_READS_BUDGET_MS));
});

function collectStalls(
  deps: CheckDeps,
  threads: readonly ListedThread[],
  rows: readonly CrewRow[],
  metaByThread: ReadonlyMap<string, CrewMetadata>,
  now: number,
): { key: string; line: string; thread: string }[] {
  const stalls: { key: string; line: string; thread: string }[] = [];
  const cleared: string[] = [];
  for (const member of joinCrew(deps, threads, rows, metaByThread)) {
    const due = member.crewRole?.reportDueSince ?? null;
    if (due === null) continue;
    // Unread, not moving: neither a wake nor a fresh clock.
    if (member.thread.stopped === undefined) continue;
    const key = NOTICE.stall(member.thread.id, due);
    if (!eligibleStall(deps.store, member, now)) {
      // Seen moving again before its wake: the next stall starts a fresh clock.
      cleared.push(key);
      continue;
    }
    const first = deps.store.noticeFirstSeen(key, now);
    if (now - first < STALL_WAKE_AFTER_MS || deps.store.noticeSentAt(key) !== null) continue;
    const label = member.role === null ? "-" : ROLE_SPECS[member.role].label;
    const task = member.rows[0]?.task.key ?? "-";
    stalls.push({
      key,
      thread: member.thread.id,
      line: `${task} ${member.thread.id} ${label} ${age(now, first)}`,
    });
  }
  deps.store.clearUnsentNotices(cleared);
  return stalls;
}

const reconcileIssueThreads = Effect.fnUntraced(function* (deps: CheckDeps, seen: Set<string>) {
  const { store, bb } = deps;
  const staleIds = store.activeIssueThreadIds().filter((id) => !seen.has(id));
  if (!staleIds.length) return;
  yield* Effect.forEach(
    staleIds,
    Effect.fnUntraced(function* (threadId) {
      const version = deps.issues.lifecycleVersion(threadId);
      const read = yield* call((signal) => bb.sdk.threads.get({ threadId, signal })).pipe(
        within(10_000),
        Effect.map(liveStatusFromThread),
        Effect.catchIf(isNotFound, () => Effect.succeed("completed")),
        Effect.result,
      );
      if (Result.isFailure(read))
        bb.log.warn(`check skipped thread ${threadId}: ${errorMessage(read.failure)}`);
      else if (deps.issues.lifecycleVersion(threadId) === version)
        store.setIssueThreadLiveStatus(threadId, read.success, deps.now());
    }),
    { concurrency: 4, discard: true },
  );
});

/** One Captain's part of a pass. Any failed read throws, so nothing is written from a partial view. */
const surfaceOverdue = Effect.fnUntraced(function* (
  deps: CheckDeps,
  captain: Captain,
  now: number,
  overdueMs: number,
) {
  const overdue = deps.store.unsurfacedObligations(captain.threadId, now - overdueMs);
  if (overdue.length) {
    // A Captain whose thread is gone has no banner to surface them on.
    const own = yield* call((signal) =>
      deps.bb.sdk.threads.get({ threadId: captain.threadId, signal }),
    ).pipe(Effect.catchIf(isNotFound, () => Effect.succeed(null)));

    if (
      own?.status === "idle" &&
      !(yield* readInteractions(deps, [captain.threadId])).get(captain.threadId)?.length
    ) {
      for (const r of overdue) deps.store.claimNotice(r.key, now);
      deps.bb.rpc.experimental_invalidate([crewTag(captain.threadId)]);
    }
  }
});

const checkCaptain = Effect.fnUntraced(function* (
  deps: CheckDeps,
  captain: Captain,
  seenLiveThreadIds: Set<string>,
  refusals: Refusals,
  syncWatch: (captainId: string, needed: boolean) => void,
  fallbackOptions?: FallbackOptions,
  reconcileBudgetMs = RECONCILE_BUDGET_MS,
  overdueMs = OBLIGATION_OVERDUE_MS,
) {
  const now = deps.now();
  yield* surfaceOverdue(deps, captain, now, overdueMs);
  // Read before the crew, which then lists the thread of each start that ended by now.
  const starts = deps.store.crewStarts(captain.threadId);
  const threads = yield* listCrew(deps.bb, captain.threadId);

  for (const thread of threads) seenLiveThreadIds.add(thread.id);
  // Before any Tasks read, so a Tasks outage does not hold back the notice.
  yield* sendInstructionChanges(deps, captain, threads, now, refusals);

  yield* releaseFallbackHolds(deps, threads, fallbackOptions);

  const metaByThread = yield* readCaptainMetadata(deps, captain, threads);

  yield* settleStarts(deps, starts, threads);

  const threadIds = threads.map((thread) => thread.id);
  // Only an idle thread can stall, and only a thread with no role row needs one backfilled.
  const roles = deps.store.crewRolesFor(threadIds);
  const needRows = threads.filter(
    (thread) =>
      (thread.status === "idle" && !thread.hasPendingInteraction) || !roles.has(thread.id),
  );
  const neverAttached = threads.filter(
    (thread) =>
      roles.get(thread.id)?.attachedAt == null &&
      isNeverAttachedCrew(deps, captain.threadId, thread, metaByThread.get(thread.id) ?? null),
  );
  const needsFallback = hasFallbackCandidates(deps, captain, threads, metaByThread);
  const snapshotIds = needsFallback ? threadIds : needRows.map((thread) => thread.id);
  // At most one crew read per pass, shared across fallbacks, stalls and backfill.
  syncWatch(captain.threadId, snapshotIds.length > 0);
  const sharedRows = yield* readPassSnapshot(
    deps,
    captain.threadId,
    snapshotIds,
    needRows.length > 0,
  );

  // A failed fallback read must not cost this pass its stall wakes; the next pass retries it.
  if (needsFallback && sharedRows !== null)
    yield* runFallbacks(
      deps,
      captain,
      threads,
      now,
      metaByThread,
      fallbackOptions,
      sharedRows,
    ).pipe(
      supervised((error) =>
        deps.bb.log.warn(`fallback for ${captain.threadId} skipped: ${errorMessage(error)}`),
      ),
    );

  const rows = sharedRows ?? [];
  recordCommandWaits(deps, threads, now);
  yield* wakeForStalls(deps, captain, collectStalls(deps, threads, rows, metaByThread, now), now);

  yield* pushUndeliverable(deps, captain, rows, now);

  if (neverAttached.length > 0)
    yield* reconcileCrew(deps, captain, joinCrew(deps, neverAttached, [], metaByThread), {
      budgetMs: reconcileBudgetMs,
    });
  return { crew: threads.length };
});

/**
 * One message per live thread whose instruction files changed since it was
 * served: queued behind a running turn, or starting one on an idle thread.
 * The new text is claimed as served before the send and given back if the
 * send fails, so each change is sent once and a failed send is retried. A
 * thread bb no longer has loses its served record, so it is not retried.
 */
const sendInstructionChanges = Effect.fnUntraced(function* (
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  now: number,
  refusals: Refusals,
) {
  yield* Effect.gen(function* () {
    // A notice would start a turn: stopped crew gets the change once the user continues it.
    const told = threads.filter((thread) => thread.stopped === false);
    const served = deps.store.servedOf([captain.threadId, ...told.map((thread) => thread.id)]);
    const changes = pendingChanges(deps.files, served);
    // Plain bb archival leaves the Captain row live, so ask bb, and only when there is news for it.
    const own = changes.findIndex((change) => change.threadId === captain.threadId);
    if (own !== -1) {
      const gone = yield* call((signal) =>
        deps.bb.sdk.threads.get({ threadId: captain.threadId, signal }),
      ).pipe(
        Effect.map((thread) => thread.archivedAt !== null),
        Effect.catchIf(isNotFound, () =>
          Effect.sync(() => {
            forgetMissing(deps, captain.threadId);
            return true;
          }),
        ),
      );
      if (gone) changes.splice(own, 1);
    }
    for (const change of changes) {
      yield* sendChange(deps, change, now, refusals);
    }
  }).pipe(
    // A bad file or row must not cost this pass its stall wakes.
    supervised((error) =>
      deps.bb.log.warn(
        `instruction notices for ${captain.threadId} skipped: ${errorMessage(error)}`,
      ),
    ),
  );
});

const sendChange = Effect.fnUntraced(function* (
  deps: CheckDeps,
  change: InstructionChange,
  now: number,
  refusals: Refusals,
) {
  const refusal = refusals.get(change.threadId);
  if (refusal && (refusal.attempts >= REFUSED_MAX_ATTEMPTS || now < refusal.nextAt)) return;
  // Rendered before the claim, so a broken template leaves the change unclaimed for the next pass.
  const text = deps.files.read("instructions-changed", {
    form: change.form === "diff" ? "diff from your original text to the new" : "full new text",
    change: change.change,
  });
  const swap = (from: string, to: InstructionChange["to"]) =>
    deps.store.swapServed(change.threadId, from, { ...to, servedAt: now });
  const send = call(() =>
    deps.bb.sdk.threads.send({
      threadId: change.threadId,
      input: [{ type: "text", text, mentions: [] }],
      mode: "queue-if-active",
    }),
  ).pipe(
    within(SEND_DEADLINE_MS),
    // The thread is gone: nothing will ever take this notice.
    Effect.catchIf(isNotFound, () => Effect.sync(() => forgetMissing(deps, change.threadId))),
    Effect.andThen(Effect.sync(() => refusals.delete(change.threadId))),
  );
  // A send past its deadline may still land; then the next pass repeats it, which is harmless.
  const failed = yield* claiming(
    () => swap(change.from.fingerprint, change.to) || null,
    () => send,
    () => swap(change.to.fingerprint, change.from),
  ).pipe(
    Effect.as(null),
    Effect.catch((error) => Effect.succeed(error)),
  );
  if (failed) logRefusal(deps, change, failed, now, refusals);
});

/** Say why a notice was not sent, and wait longer each time bb refuses a thread's. */
function logRefusal(
  deps: CheckDeps,
  change: InstructionChange,
  error: Error,
  now: number,
  refusals: Refusals,
): void {
  if (!isRefused(error)) {
    deps.bb.log.warn(`instruction change for ${change.threadId} not sent: ${errorMessage(error)}`);
    return;
  }
  const attempts = (refusals.get(change.threadId)?.attempts ?? 0) + 1;
  const delay = Math.min(REFUSED_BASE_MS * 2 ** (attempts - 1), REFUSED_MAX_DELAY_MS);
  refusals.set(change.threadId, { attempts, nextAt: now + delay });
  const next =
    attempts >= REFUSED_MAX_ATTEMPTS
      ? "held until the thread runs again"
      : `retried in ${Math.round(delay / 60_000)}m`;
  deps.bb.log.warn(
    `instruction change for ${change.threadId} refused (${attempts}/${REFUSED_MAX_ATTEMPTS}), ${next}: ${errorMessage(error)}`,
  );
}

/** A thread bb answered 404 for: drop its served record, so no pass tells it about changes again. */
function forgetMissing(deps: CheckDeps, threadId: string): void {
  if (deps.store.forgetServed(threadId))
    deps.bb.log.info(`instruction notices for ${threadId} stopped: bb no longer has the thread`);
}

/** bb's HTTP 409: the thread cannot take a message now for a reason a quick retry does not fix. */
export const isRefused = (error: unknown): boolean => httpStatus(error) === 409;

/** Start the background-command allowance when a pass first sees it; forget it once the thread moves. */
function recordCommandWaits(deps: CheckDeps, threads: readonly ListedThread[], now: number): void {
  const roles = deps.store.crewRolesFor(threads.map((thread) => thread.id));
  const cleared: string[] = [];
  for (const thread of threads) {
    const due = roles.get(thread.id)?.reportDueSince ?? null;
    if (due === null) continue;
    const key = NOTICE.command(thread.id, due);
    const {
      activeBackgroundAgentCount: bg,
      activeWorkflowCount: wf,
      activeBackgroundCommandCount: cmd,
    } = thread.activity;
    if (thread.status === "idle" && !thread.hasPendingInteraction && bg + wf === 0 && cmd > 0)
      deps.store.noticeFirstSeen(key, now);
    else cleared.push(key);
  }
  deps.store.clearUnsentNotices(cleared);
}

/** One wake line for every stall that came due this pass; a failed send is retried next pass. */
const wakeForStalls = Effect.fnUntraced(function* (
  deps: CheckDeps,
  captain: Captain,
  stalls: readonly { key: string; line: string; thread: string }[],
  now: number,
) {
  const claimed = stalls.filter((stall) => deps.store.claimNotice(stall.key, now));
  if (claimed.length === 0) return;
  const send = Effect.suspend(() =>
    steer(
      deps.bb,
      captain.threadId,
      deps.files.read("stall", {
        threads: claimed.map((s) => s.thread).join(" "),
        stalls: claimed.map((s) => s.line).join("; "),
      }),
      null,
    ),
  );
  yield* toItsEnd(
    send.pipe(
      supervised((error) => {
        for (const stall of claimed) deps.store.releaseNotice(stall.key, now);
        deps.bb.log.warn(`stall wake for ${captain.threadId} not sent: ${errorMessage(error)}`);
      }),
    ),
  );
});

/** One push per report Tasks gave up delivering. A failed push is not retried: the row still shows. */
const pushUndeliverable = Effect.fnUntraced(function* (
  deps: CheckDeps,
  captain: Captain,
  rows: readonly CrewRow[],
  now: number,
) {
  for (const row of rows) {
    const comment = row.lastNotifyingComment;
    if (comment?.delivery.state !== "undeliverable") continue;
    yield* pushReportUndeliverable(
      { ...deps, now: () => now },
      {
        commentId: comment.id,
        taskKey: row.task.key,
        threadId: row.threadId,
        captainId: captain.threadId,
      },
      comment.delivery.reason ?? "unknown",
    );
  }
});

/** Retry each due answer once; the send that reaches the cap pushes once. */
const retryAnswers = Effect.fnUntraced(function* (deps: CheckDeps) {
  // The check owns retries, so a failed send here does not wake it again.
  const sendDeps = { ...deps, wakeCheck: () => {} };
  for (const ask of deps.store.undeliveredAnswers(ANSWER_MAX_ATTEMPTS)) {
    if (ask.answer === null || (ask.nextDeliveryAt !== null && ask.nextDeliveryAt > deps.now()))
      continue;
    // A send past its deadline counts as failed here; it may still land, and then marks delivery.
    const warning = yield* deliverAnswer(sendDeps, { ...ask, answer: ask.answer }).pipe(
      within(SEND_DEADLINE_MS),
      Effect.catch((error) => Effect.succeed(`answer send timed out: ${errorMessage(error)}`)),
    );
    if (warning === null) continue;
    const after = deps.store.ask(ask.id);
    if (!after || after.deliveryAttempts < ANSWER_MAX_ATTEMPTS) continue;
    if (!deps.store.claimNotice(NOTICE.answerPush(ask.id), deps.now())) continue;
    const pushWarning = yield* call(() =>
      sendPush(deps.bb, {
        title: `Answer not delivered: ${ask.text}`,
        body: `${deps.registry.get(ask.captainId)?.name ?? "A"} Captain · ${ask.id} · retry with bb captain ask resolve`,
        threadId: ask.captainId,
      }),
    );
    if (pushWarning !== null) deps.bb.log.warn(pushWarning);
  }
});

// A cold answer still needs issue discovery after the warning threshold.
// Once reserved, the journal alone retries it, including after a restart.
const retryHeldComments = Effect.fnUntraced(function* (deps: CheckDeps) {
  for (const { id, attempts } of deps.store.heldComments()) {
    if (deps.store.ownsAnswer(id)) {
      deps.store.finishComment(id);
      continue;
    }

    const ask = deps.store.ask(id);
    const captain = ask?.answer ? deps.registry.get(ask.captainId) : null;
    if (
      !ask?.answer ||
      (captain && !(yield* postAnsweredComment(deps, captain, ask, ask.answer, ask.feedback))) ||
      deps.store.ownsAnswer(id)
    )
      deps.store.finishComment(id);
    else if (deps.store.holdsComment(id) && attempts < ANSWER_MAX_ATTEMPTS)
      deps.store.failComment(id);
  }
});
