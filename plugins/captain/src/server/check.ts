import { OBLIGATION_OVERDUE_MS } from "./store/outcomes.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { ANSWER_MAX_ATTEMPTS, deliverAnswer, postAnsweredComment } from "./asks.ts";
import { isNotFound } from "./audience.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  joinCrew,
  listChildren,
  listCrewMetadata,
  steer,
  type CrewMetadata,
  type ListedThread,
  recordCrewTasks,
  readInteractions,
} from "./crew.ts";
import { errorMessage, httpStatus, mapLimit, sleep, withDeadline } from "./deadline.ts";
import { hasFallbackCandidates, runFallbacks, type FallbackOptions } from "./fallback.ts";
import type { Fallback } from "./store.ts";
import { sendPush } from "./push.ts";
import { pendingChanges, type InstructionChange } from "./served.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, roleOfPreset } from "./roles.ts";
import { isNeverAttachedCrew, RECONCILE_BUDGET_MS, reconcileCrew } from "./spawn.ts";
import { crewTag } from "../contract/rpc.ts";
import { age, eligibleStall } from "./status.ts";
import { NOTICE } from "./store.ts";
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
 * interactions or PR reads. Unseen active links get one batched Tasks read
 * in v1, then bounded thread lookups for any still active in either mode. A failed crew thread adds the
 * reads `fallback.ts` needs to judge and restart it, once per failure.
 *
 * The service's signal reaches every read and deadline, so a reload ends a
 * pass at once instead of after its slowest read, and nothing is written
 * after the plugin's database has closed.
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
  | "store"
  | "registry"
  | "tasks"
  | "issues"
  | "files"
  | "now"
  | "ship"
  | "drive"
  | "taskGuard"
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
  let poked = false;
  let wakeSleep: (() => void) | null = null;
  let running: Promise<PassResult> | null = null;
  let pokeTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const refusals: Refusals = new Map();
  const watches = new Map<string, AbortController>();

  const releaseWatch = (captainId: string) => {
    const controller = watches.get(captainId);
    if (!controller) return;
    watches.delete(captainId);
    controller.abort();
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
    if (disposed || pokeTimer !== null) return;
    pokeTimer = setTimeout(() => {
      pokeTimer = null;
      poked = true;
      wakeSleep?.();
    }, pokeDebounceMs);
  };

  /** Let a thread's refused instruction notice be tried again on the next pass. */
  const rearm = (threadId: string) => void refusals.delete(threadId);

  /** One pass; a call while one runs shares it, so passes never overlap within this instance. */
  const pass = (signal?: AbortSignal): Promise<PassResult> => {
    if (deps.store.maintenance().enabled) {
      releaseAllWatches();
      return Promise.resolve({ busy: false, skipped: [] });
    }
    return (running ??= deps.store
      .guarded("freeze", () => runPass(signal))
      .finally(() => {
        running = null;
      }));
  };

  async function runPass(signal: AbortSignal | undefined): Promise<PassResult> {
    signal?.throwIfAborted();
    // Retry the wakes of `bb captain report` reports a send missed. A report
    // that turns undeliverable pushes from its settle, whatever its crew is doing.
    const recovery =
      deps.tasks.recoverWrites && deps.store.pendingIntents().length
        ? withDeadline(deps.tasks.recoverWrites, 10_000, signal).catch((error: unknown) => {
            if (!signal?.aborted) deps.bb.log.warn("write recovery paused: " + errorMessage(error));
          })
        : null;
    await retryReports(deps, signal);
    signal?.throwIfAborted();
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
    const outcomes = await mapLimit(captains, CAPTAIN_CONCURRENCY, async (captain) => {
      if (signal?.aborted || deps.store.isMoving(captain.threadId)) return { crew: 0 };
      try {
        return await withDeadline(
          (scoped) =>
            deps.store.withActivity(captain.threadId, () =>
              checkCaptain(
                deps,
                captain,
                seenLiveThreadIds,
                refusals,
                scoped,
                syncWatch,
                options.fallback,
                reconcileBudgetMs,
                options.obligationOverdueMs,
              ),
            ),
          captainDeadlineMs,
          signal,
        );
      } catch (error) {
        if (!signal?.aborted) {
          deps.bb.log.warn(`check skipped ${captain.threadId}: ${errorMessage(error)}`);
          skipped.push(captain.threadId);
        }
        return { crew: 0 };
      }
    });
    signal?.throwIfAborted();
    await reconcileIssueThreads(deps, seenLiveThreadIds, signal);
    signal?.throwIfAborted();
    await retryAnswers(deps, signal);
    await retryHeldComments(deps, signal);
    signal?.throwIfAborted();
    if (recovery) {
      await recovery;
      signal?.throwIfAborted();
      // Deliver reports recovered during this pass without delaying previously due wakes.
      await retryReports(deps, signal);
    }
    const busy =
      (deps.store.native && deps.store.pendingIntents().length > 0) ||
      deps.store.heldComments().some((c) => c.attempts < ANSWER_MAX_ATTEMPTS) ||
      skipped.length > 0 ||
      outcomes.some((outcome) => outcome.crew > 0) ||
      deps.store.undeliveredAnswers(ANSWER_MAX_ATTEMPTS).length > 0 ||
      deps.store.owesReports();
    return { busy, skipped };
  }

  return {
    pass,
    poke,
    rearm,
    /** Register the service loop and the events that end an idle wait. */
    register(bb: Pick<BbPluginApi, "background" | "events" | "log" | "onDispose">): void {
      bb.onDispose(() => {
        disposed = true;
        releaseAllWatches();
        if (pokeTimer !== null) clearTimeout(pokeTimer);
        pokeTimer = null;
        wakeSleep?.();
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
      bb.background.service("check", {
        async start(signal) {
          while (!signal.aborted) {
            if (disposed) break;
            poked = false;
            let busy = true;
            try {
              busy = (await pass(signal)).busy;
            } catch (error) {
              if (signal.aborted || disposed) return;
              bb.log.warn(`check pass failed: ${errorMessage(error)}`);
            }
            if (poked) continue;
            const wake = new AbortController();
            wakeSleep = () => wake.abort();
            await sleep(
              busy ? CHECK_INTERVAL_MS : IDLE_INTERVAL_MS,
              AbortSignal.any([signal, wake.signal]),
            );
            wakeSleep = null;
          }
        },
      });
    },
  };
}

/** Read Captain metadata for all children; a read error logs and degrades instead of skipping the pass. */
const readCaptainMetadata = (
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  signal: AbortSignal,
): Promise<Map<string, CrewMetadata>> =>
  threads.length === 0
    ? Promise.resolve(new Map())
    : listCrewMetadata(
        deps.bb,
        captain.threadId,
        threads.map((thread) => thread.id),
        signal,
      ).catch((error: unknown) => {
        if (signal.aborted) throw error;
        deps.bb.log.warn(
          `crew metadata read for ${captain.threadId} skipped: ${errorMessage(error)}`,
        );
        return new Map();
      });

/** Read the crew rows at most once for the pass; throws only when stall/backfill needs them or signal aborts. */
const readPassSnapshot = (
  deps: CheckDeps,
  captainId: string,
  snapshotIds: readonly string[],
  requiredForStalls: boolean,
  signal: AbortSignal,
): Promise<CrewRow[] | null> =>
  snapshotIds.length === 0
    ? Promise.resolve([])
    : deps.issues.read(snapshotIds, undefined, signal, captainId).catch((error: unknown) => {
        if (signal.aborted || requiredForStalls) throw error;
        deps.bb.log.warn(`crew snapshot for ${captainId} skipped: ${errorMessage(error)}`);
        return null;
      });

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
async function releaseFallbackHolds(
  deps: CheckDeps,
  threads: readonly ListedThread[],
  signal: AbortSignal,
  options?: FallbackOptions,
): Promise<void> {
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
  const budget = AbortSignal.any([
    signal,
    AbortSignal.timeout(options?.holdReadsBudgetMs ?? HOLD_READS_BUDGET_MS),
  ]);
  await mapLimit(
    toRead,
    HOLD_READ_CONCURRENCY,
    async ({ thread, fallback, heldSeq }) => {
      try {
        const events = await withDeadline(
          (sig) =>
            deps.bb.sdk.threads.events.list({
              threadId: thread.id,
              types: ["turn/started", "turn/completed"],
              order: "desc",
              limit: "2",
              signal: sig,
            }),
          options?.holdReadDeadlineMs ?? HOLD_READ_DEADLINE_MS,
          budget,
        );
        signal.throwIfAborted();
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
      } catch (error) {
        if (signal.aborted) throw error;
        deps.bb.log.warn(
          `fallback hold on ${thread.id} not checked, next pass retries: ${errorMessage(error)}`,
        );
      }
    },
    budget,
  );
}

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

async function reconcileIssueThreads(deps: CheckDeps, seen: Set<string>, signal?: AbortSignal) {
  const { store, bb } = deps;
  const staleIds = store.activeIssueThreadIds().filter((id) => !seen.has(id));
  if (!staleIds.length) return;
  if (!store.native)
    await withDeadline((s) => deps.issues.carryCrew(staleIds, undefined, s), 10_000, signal).catch(
      (error: unknown) => {
        signal?.throwIfAborted();
        bb.log.warn("crew snapshot reconciliation failed: " + errorMessage(error));
      },
    );
  signal?.throwIfAborted();
  const active = new Set(store.activeIssueThreadIds());
  await mapLimit(
    staleIds.filter((id) => active.has(id)),
    4,
    async (threadId) => {
      const version = deps.issues.lifecycleVersion(threadId);
      let status;
      try {
        const thread = await withDeadline(
          (s) => bb.sdk.threads.get({ threadId, signal: s }),
          10_000,
          signal,
        );
        status = liveStatusFromThread(thread);
      } catch (error) {
        if (signal?.aborted) return;
        if (!isNotFound(error)) {
          bb.log.warn(`check skipped thread ${threadId}: ${errorMessage(error)}`);
          return;
        }
        status = "completed";
      }
      if (!signal?.aborted && deps.issues.lifecycleVersion(threadId) === version)
        store.setIssueThreadLiveStatus(threadId, status, deps.now());
    },
    signal,
  );
}

/** One Captain's part of a pass. Any failed read throws, so nothing is written from a partial view. */
async function surfaceOverdue(
  deps: CheckDeps,
  captain: Captain,
  signal: AbortSignal,
  now: number,
  overdueMs: number,
) {
  const overdue = deps.store.unsurfacedObligations(captain.threadId, now - overdueMs);
  if (overdue.length) {
    const own = await deps.bb.sdk.threads.get({ threadId: captain.threadId, signal });
    signal.throwIfAborted();
    if (
      own.status === "idle" &&
      !(await readInteractions(deps, [captain.threadId], signal)).get(captain.threadId)?.length
    ) {
      signal.throwIfAborted();
      for (const r of overdue) deps.store.claimNotice(r.key, now);
      deps.bb.rpc.experimental_invalidate([crewTag(captain.threadId)]);
    }
  }
}

async function checkCaptain(
  deps: CheckDeps,
  captain: Captain,
  seenLiveThreadIds: Set<string>,
  refusals: Refusals,
  signal: AbortSignal,
  syncWatch: (captainId: string, needed: boolean) => void,
  fallbackOptions?: FallbackOptions,
  reconcileBudgetMs = RECONCILE_BUDGET_MS,
  overdueMs = OBLIGATION_OVERDUE_MS,
): Promise<{ crew: number }> {
  const now = deps.now();
  await surfaceOverdue(deps, captain, signal, now, overdueMs);
  const threads = await listChildren(deps.bb, captain.threadId, false, signal);
  signal.throwIfAborted();
  for (const thread of threads) seenLiveThreadIds.add(thread.id);
  // Before any Tasks read, so a Tasks outage does not hold back the notice.
  await sendInstructionChanges(deps, captain, threads, now, refusals, signal);
  signal.throwIfAborted();
  await releaseFallbackHolds(deps, threads, signal, fallbackOptions);
  signal.throwIfAborted();
  const metaByThread = await readCaptainMetadata(deps, captain, threads, signal);
  signal.throwIfAborted();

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
      isNeverAttachedCrew(deps, captain.threadId, thread.id, metaByThread.get(thread.id) ?? null),
  );
  const needsFallback = hasFallbackCandidates(deps, captain, threads, metaByThread);
  const snapshotIds = needsFallback
    ? threadIds
    : [...new Set([...needRows, ...neverAttached].map((thread) => thread.id))];
  // At most one crew read per pass, shared across fallbacks, stalls, backfill, and reconcile.
  syncWatch(captain.threadId, snapshotIds.length > 0);
  const sharedRows = await readPassSnapshot(
    deps,
    captain.threadId,
    snapshotIds,
    needRows.length > 0,
    signal,
  );
  signal.throwIfAborted();

  if (needsFallback && sharedRows !== null) {
    try {
      await runFallbacks(
        deps,
        captain,
        threads,
        now,
        metaByThread,
        signal,
        fallbackOptions,
        sharedRows,
      );
    } catch (error) {
      signal.throwIfAborted();
      // A failed fallback read must not cost this pass its stall wakes; the next pass retries it.
      deps.bb.log.warn(`fallback for ${captain.threadId} skipped: ${errorMessage(error)}`);
    }
  }
  signal.throwIfAborted();

  const rows = sharedRows ?? [];
  if (!deps.store.native && rows.length > 0 && needRows.length > 0)
    backfillRoles(deps, captain, needRows, rows);
  recordCommandWaits(deps, threads, now);
  await wakeForStalls(deps, captain, collectStalls(deps, threads, rows, metaByThread, now), now);
  signal.throwIfAborted();
  await pushUndeliverable(deps, captain, rows, now, signal);
  signal.throwIfAborted();
  if (neverAttached.length > 0 && sharedRows !== null)
    await reconcileCrew(deps, captain, joinCrew(deps, neverAttached, sharedRows, metaByThread), {
      signal,
      budgetMs: reconcileBudgetMs,
    });
  return { crew: threads.length };
}

/**
 * One message per live thread whose instruction files changed since it was
 * served: queued behind a running turn, or starting one on an idle thread.
 * The new text is claimed as served before the send and given back if the
 * send fails, so each change is sent once and a failed send is retried. A
 * thread bb no longer has loses its served record, so it is not retried.
 */
async function sendInstructionChanges(
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  now: number,
  refusals: Refusals,
  signal: AbortSignal,
): Promise<void> {
  try {
    // A notice would start a turn: stopped crew gets the change once the user continues it.
    const told = threads.filter((thread) => thread.stopped === false);
    const served = deps.store.servedOf([captain.threadId, ...told.map((thread) => thread.id)]);
    const changes = pendingChanges(deps.files, served);
    // Plain bb archival leaves the Captain row live, so ask bb, and only when there is news for it.
    const own = changes.findIndex((change) => change.threadId === captain.threadId);
    if (own !== -1) {
      const gone = await deps.bb.sdk.threads
        .get({ threadId: captain.threadId, signal })
        .then((thread) => thread.archivedAt !== null)
        .catch((error: unknown) => {
          if (!isNotFound(error)) throw error;
          forgetMissing(deps, captain.threadId);
          return true;
        });
      if (gone) changes.splice(own, 1);
    }
    for (const change of changes) {
      signal.throwIfAborted();
      await sendChange(deps, change, now, refusals, signal);
    }
  } catch (error) {
    if (signal.aborted) throw error;
    // A bad file or row must not cost this pass its stall wakes.
    deps.bb.log.warn(`instruction notices for ${captain.threadId} skipped: ${errorMessage(error)}`);
  }
}

async function sendChange(
  deps: CheckDeps,
  change: InstructionChange,
  now: number,
  refusals: Refusals,
  signal: AbortSignal,
): Promise<void> {
  const refusal = refusals.get(change.threadId);
  if (refusal && (refusal.attempts >= REFUSED_MAX_ATTEMPTS || now < refusal.nextAt)) return;
  // Rendered before the claim, so a broken template leaves the change unclaimed for the next pass.
  const text = deps.files.read("instructions-changed", {
    form: change.form === "diff" ? "diff from your original text to the new" : "full new text",
    change: change.change,
  });
  const swap = (from: string, to: InstructionChange["to"]) =>
    deps.store.swapServed(change.threadId, from, { ...to, servedAt: now });
  if (!swap(change.from.fingerprint, change.to)) return;
  try {
    await withDeadline(
      () =>
        deps.bb.sdk.threads.send({
          threadId: change.threadId,
          input: [{ type: "text", text, mentions: [] }],
          mode: "queue-if-active",
        }),
      SEND_DEADLINE_MS,
      signal,
    );
    refusals.delete(change.threadId);
  } catch (error) {
    if (isNotFound(error)) {
      // The thread is gone: nothing will ever take this notice.
      forgetMissing(deps, change.threadId);
      refusals.delete(change.threadId);
      return;
    }
    // A send past its deadline may still land; then the next pass repeats it, which is harmless.
    swap(change.to.fingerprint, change.from);
    if (signal.aborted) throw error;
    if (!isRefused(error)) {
      deps.bb.log.warn(
        `instruction change for ${change.threadId} not sent: ${errorMessage(error)}`,
      );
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
}

/** A thread bb answered 404 for: drop its served record, so no pass tells it about changes again. */
function forgetMissing(deps: CheckDeps, threadId: string): void {
  if (deps.store.forgetServed(threadId))
    deps.bb.log.info(`instruction notices for ${threadId} stopped: bb no longer has the thread`);
}

/** bb's HTTP 409: the thread cannot take a message now for a reason a quick retry does not fix. */
export const isRefused = (error: unknown): boolean => httpStatus(error) === 409;

/** A child with no role row gets one from its Tasks preset, owing a report since it was created. */
function backfillRoles(
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  rows: readonly CrewRow[],
): void {
  // Attachment and adoption can change roles while the Tasks snapshot is in flight.
  const roles = deps.store.crewRolesFor(threads.map((thread) => thread.id));
  for (const thread of threads) {
    // A row whose role was retired is kept as it is, not backfilled again.
    if (roles.has(thread.id)) continue;
    const own = rows
      .filter((row) => row.threadId === thread.id)
      .sort((a, b) => b.attachedAt.localeCompare(a.attachedAt));
    const role = own[0] ? roleOfPreset(own[0].presetName) : null;
    if (role === null) continue;
    const wrote = deps.store.backfillCrewRole({
      threadId: thread.id,
      captainId: captain.threadId,
      role,
      reportDueSince: thread.createdAt,
      contractSent: true,
      attachedAt: thread.createdAt,
    });
    // Crew attached outside dispatch: its tasks are this Captain's, as a dispatch's are.
    // A pending adoption records its task itself once the attach succeeds.
    if (wrote) recordCrewTasks(deps, captain.threadId, own);
  }
}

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
async function wakeForStalls(
  deps: CheckDeps,
  captain: Captain,
  stalls: readonly { key: string; line: string; thread: string }[],
  now: number,
): Promise<void> {
  const claimed = stalls.filter((stall) => deps.store.claimNotice(stall.key, now));
  if (claimed.length === 0) return;
  try {
    await steer(
      deps.bb,
      captain.threadId,
      deps.files.read("stall", {
        threads: claimed.map((s) => s.thread).join(" "),
        stalls: claimed.map((s) => s.line).join("; "),
      }),
      null,
    );
  } catch (error) {
    for (const stall of claimed) deps.store.releaseNotice(stall.key, now);
    deps.bb.log.warn(`stall wake for ${captain.threadId} not sent: ${errorMessage(error)}`);
  }
}

/** One push per report Tasks gave up delivering. A failed push is not retried: the row still shows. */
async function pushUndeliverable(
  deps: CheckDeps,
  captain: Captain,
  rows: readonly CrewRow[],
  now: number,
  signal: AbortSignal,
): Promise<void> {
  for (const row of rows) {
    signal.throwIfAborted();
    const comment = row.lastNotifyingComment;
    if (comment?.delivery.state !== "undeliverable") continue;
    await pushReportUndeliverable(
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
}

/** Retry each due answer once; the send that reaches the cap pushes once. */
async function retryAnswers(deps: CheckDeps, signal: AbortSignal | undefined): Promise<void> {
  // The check owns retries, so a failed send here does not wake it again.
  const sendDeps = { ...deps, wakeCheck: () => {} };
  for (const ask of deps.store.undeliveredAnswers(ANSWER_MAX_ATTEMPTS)) {
    signal?.throwIfAborted();
    if (ask.answer === null || (ask.nextDeliveryAt !== null && ask.nextDeliveryAt > deps.now()))
      continue;
    // A send past its deadline counts as failed here; it may still land, and then marks delivery.
    const warning = await withDeadline(
      () => deliverAnswer(sendDeps, { ...ask, answer: ask.answer! }),
      SEND_DEADLINE_MS,
      signal,
    ).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return `answer send timed out: ${errorMessage(error)}`;
    });
    if (warning === null) continue;
    const after = deps.store.ask(ask.id);
    if (!after || after.deliveryAttempts < ANSWER_MAX_ATTEMPTS) continue;
    if (!deps.store.claimNotice(NOTICE.answerPush(ask.id), deps.now())) continue;
    const pushWarning = await sendPush(deps.bb, {
      title: `Answer not delivered: ${ask.text}`,
      body: `${deps.registry.get(ask.captainId)?.name ?? "A"} Captain · ${ask.id} · retry with bb captain ask resolve`,
      threadId: ask.captainId,
    });
    if (pushWarning !== null) deps.bb.log.warn(pushWarning);
  }
}

export { withDeadline };

// A cold native answer still needs issue discovery after the warning threshold.
// Once reserved, the journal alone retries it, including after a restart.
async function retryHeldComments(deps: CheckDeps, signal?: AbortSignal) {
  for (const { id, attempts } of deps.store.heldComments()) {
    if (!deps.store.native && attempts >= ANSWER_MAX_ATTEMPTS) continue;
    if (deps.store.native && deps.store.ownsAnswer(id)) {
      deps.store.finishComment(id);
      continue;
    }
    signal?.throwIfAborted();
    const ask = deps.store.ask(id);
    const captain = ask?.answer ? deps.registry.get(ask.captainId) : null;
    if (
      !ask?.answer ||
      (captain &&
        !(await postAnsweredComment(deps, captain, ask, ask.answer, ask.feedback, true))) ||
      (deps.store.native && deps.store.ownsAnswer(id))
    )
      deps.store.finishComment(id);
    else if (deps.store.holdsComment(id) && attempts < ANSWER_MAX_ATTEMPTS)
      deps.store.failComment(id);
  }
}
