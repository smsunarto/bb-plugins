/**
 * The local facet: each checkout read from its own host, once for every
 * thread on it, and which of the checkout's branches is each thread's. Knows
 * the host's workspace read; nothing about
 * GitHub.
 */
import { Effect, Semaphore } from "effect";
import type { HostWorkspace } from "../contract/host.ts";
import {
  EMPTY_FACET,
  failed,
  isInternalBranch,
  succeeded,
  type Facet,
  type Placement,
  type Problem,
  type WorkspaceValue,
} from "../core/change.ts";
import { boundedCache } from "./bounded-cache.ts";
import {
  callOnHost,
  failureProblem,
  offline,
  type CallFailure,
  type CallOptions,
  type HostCalls,
} from "./host-calls.ts";
import { checkoutId, type Placements } from "./placement.ts";
import { NOTHING_OWN, shownOf, type OwnWork } from "./own-work.ts";
import type { Share } from "./shared.ts";
import type { CheckoutGone, Store } from "./store.ts";

/**
 * What this server lifetime's last read of a checkout found. A stored read
 * from an earlier lifetime is not a check: the checkout may have gone since.
 */
export type CheckoutSeen = "read" | CheckoutGone;

/** Why a checkout whose last read found no repository, or no branch a thread could work on, shows nothing; null otherwise. */
export function goneReason(found: CheckoutSeen | null, placement: Placement): string | null {
  const where = `${placement.path} on ${placement.hostName}`;
  if (found === "not-git") return `No git repository bb can read at ${where}.`;
  if (found === "detached") return `${where} has no branch checked out.`;
  if (found === "gitbutler") return `${where} is on an old GitButler branch.`;
  return null;
}

/** The same for a thread working there. */
const THREAD_GONE_REASON: Record<CheckoutGone, string> = {
  "not-git": "This thread's checkout is not a git repository.",
  detached: "This thread's checkout has no branch checked out.",
  gitbutler: "This checkout is on an old GitButler branch.",
};

type ThreadCheckout =
  | { ok: true; placement: Placement }
  | { ok: false; problem: Problem & { detail: string } };

/** The checkout a thread is in, or why it has none to read: bb gave it none, or that has no branch to show. */
export function threadCheckout(
  store: Pick<Store, "placement" | "gone">,
  threadId: string,
): ThreadCheckout {
  const where = store.placement(threadId);
  if (where?.state !== "checkout")
    return { ok: false, problem: { kind: "moved", detail: "This thread has no checkout." } };
  const gone = store.gone(where.placement.hostId, where.placement.path);
  if (gone)
    return { ok: false, problem: { kind: "unavailable", detail: THREAD_GONE_REASON[gone] } };
  return { ok: true, placement: where.placement };
}

/**
 * The checkout a thread's own work is on, for everything that reads or
 * writes that work. A checkout other threads share is refused unless what
 * is there now is known to be this thread's.
 */
export function workingCheckout(
  store: Parameters<typeof shownOf>[0] & Pick<Store, "gone">,
  threadId: string,
): ThreadCheckout {
  const at = threadCheckout(store, threadId);
  if (!at.ok || shownOf(store, threadId) === "work") return at;
  return { ok: false, problem: { kind: "unavailable", detail: NOTHING_OWN } };
}

/** Why a host's answer has no branch to show, or null: a leftover GitButler branch is nobody's work. */
function goneIn(answer: HostWorkspace): CheckoutGone | null {
  if (answer.state !== "workspace") return answer.state;
  return isInternalBranch(answer.value.checkedOut) ? "gitbutler" : null;
}

/**
 * A read that moved what bb's lists say of the checkout itself: it took it
 * off them or put it back, or was the first to say which repository it is.
 * `left` has the branches it had until then, whose readers are told they went.
 */
export type Relisted = { left: WorkspaceValue | null };

/** Checkouts whose last finding is kept; the oldest is read again past it. */
const SEEN_MAX = 1024;
/** Shared concurrency ceiling for checkout reads across watches, retries, and host signals. */
export const CHECKOUT_CONCURRENCY = 3;
/** A retry issued within this window of a normal read starting joins it instead of spawning a second Git status. */
const RECENT_READ_MS = 50;
/** After a checkout's read turns slow, background reads wait this long before trying again… */
export const SLOW_RETRY_MS = 60_000;
/** …doubling while it stays slow, up to this. A change signal or a Retry reads at once. */
export const SLOW_RETRY_MAX_MS = 10 * 60_000;

export function createLocalReads(deps: {
  store: Store;
  host: HostCalls;
  placements: Placements;
  ownWork: OwnWork;
  share: Share;
  announce: (threadIds: Iterable<string>) => void;
  /**
   * A read found the checkout changed: its value, its problem, or whether
   * it is a repository with a branch checked out. Every reader of it is told.
   */
  checkoutRead?: (hostId: string, path: string, relisted?: Relisted) => void;
  now: () => number;
  deadlineMs: number;
}) {
  const { store, placements, announce } = deps;
  const checkoutPermits = Semaphore.makeUnsafe(CHECKOUT_CONCURRENCY);
  /** In-flight reads by checkout id, to avoid overlapping normal and retry reads. */
  const normalStarted = new Map<string, number>();
  const retryActive = new Set<string>();
  /** Monotonic order stamped on each `callHost` failure so `unreachable` cannot clobber newer reads. */
  const failureOrder = new WeakMap<CallFailure, number>();
  /** When each checkout was last read this lifetime, by `checkoutId`, oldest first. */
  const readAt = boundedCache<string, number>(SEEN_MAX);
  /**
   * Each checkout's reads in the order they started, and the latest of them
   * that has landed: any read, and an answer (a workspace, or no repository or
   * branch). A read ending after a later one landed, such as a slow read a Retry
   * overtook, is dropped rather than put over newer news; a failure never drops
   * an answer, so a Retry that fails at once leaves a slower good read to land.
   */
  let started = 0;
  const landed = boundedCache<string, { read: number; answer: number }>(SEEN_MAX);
  /** Whether the `order`th read, an answer or not, is still news; if so it is recorded as landed. */
  const land = (id: string, order: number, answered: boolean): boolean => {
    const last = landed.get(id) ?? { read: 0, answer: 0 };
    if ((answered ? last.answer : last.read) > order) return false;
    landed.set(id, {
      read: Math.max(last.read, order),
      answer: answered ? Math.max(last.answer, order) : last.answer,
    });
    return true;
  };
  /** When each slow checkout was last tried, and how long background reads wait after that. */
  const slowRetry = boundedCache<string, { at: number; wait: number }>(SEEN_MAX);
  /**
   * Backs off a checkout whose read was slow again; forgets the back-off once
   * it is not. A Retry that is still slow starts a back-off but never lengthens one.
   */
  const trackSlow = (id: string, problem: Problem | null, retry: boolean) => {
    if (problem?.kind !== "host-slow") {
      slowRetry.delete(id);
      return;
    }
    const was = slowRetry.get(id);
    if (was && retry) return;
    const wait = was ? Math.min(was.wait * 2, SLOW_RETRY_MAX_MS) : SLOW_RETRY_MS;
    slowRetry.set(id, { at: deps.now(), wait });
  };
  /** Whether a background read of the checkout is due: always, unless it is slow and backing off. */
  const due = (placement: Placement): boolean => {
    const retry = slowRetry.get(checkoutId(placement));
    return !retry || deps.now() - retry.at >= retry.wait;
  };

  /** A call to the checkout's host, held to `deadlineMs`, failing with its problem and run time. */
  const callHost = <T>(
    placement: Placement,
    deadlineMs: number,
    call: (options: CallOptions) => Promise<T>,
  ) =>
    Effect.suspend(() => {
      const order = ++started;
      return callOnHost(
        placement,
        deadlineMs,
        (hostId) => placements.connected(hostId, { fresh: true }),
        call,
        deps.now,
      ).pipe(
        Effect.tapError((failure) =>
          Effect.sync(() => {
            failureOrder.set(failure, order);
          }),
        ),
      );
    });

  /** Logs a checkout turning slow, once: not again on each re-read while it stays slow. */
  const noteSlow = (
    placement: Placement,
    previous: Facet<WorkspaceValue>,
    failure: CallFailure,
    what: string,
  ) =>
    failure.problem.kind === "host-slow" && previous.problem?.kind !== "host-slow"
      ? Effect.logWarning(
          `${what} ${placement.path} on ${placement.hostName} took ${failure.elapsedMs} ms, ` +
            `past its ${failure.deadlineMs} ms deadline, with the host connected: ` +
            `keeping the checkout's last read.`,
        )
      : Effect.void;

  /**
   * Read one checkout for every thread on it, unless its host is known to be
   * away. A read that moves anything tells the checkout's readers.
   * A `retry` joins a read that just started (within `RECENT_READ_MS`) or an
   * active retry, and a normal read joins an active retry so competing Git status
   * calls do not pile up.
   * An `unwatched` read does not start the host's change signals. A watched
   * read never joins one, as it would go without them; the host itself runs
   * git once for both.
   */
  const readCheckout = (
    placement: Placement,
    options: { retry?: boolean; unwatched?: boolean } = {},
  ) => {
    const retry = options.retry === true;
    const id = checkoutId(placement);
    return Effect.suspend(() => {
      const runningNormalAt = normalStarted.get(id);
      const joinNormal =
        retry && runningNormalAt !== undefined && deps.now() - runningNormalAt < RECENT_READ_MS;
      const joinRetry = !retry && retryActive.has(id);
      const useRetryKey = (retry && !joinNormal) || joinRetry;
      const unwatched = options.unwatched === true && !useRetryKey && runningNormalAt === undefined;
      const kind = useRetryKey ? "checkout-retry" : unwatched ? "checkout-unwatched" : "checkout";
      const how = {
        ...(useRetryKey && { fresh: crypto.randomUUID() }),
        ...(unwatched && { unwatched }),
      };
      return deps.share(
        `${kind}:${id}`,
        Effect.gen(function* () {
          if (useRetryKey) retryActive.add(id);
          else if (!unwatched) normalStarted.set(id, deps.now());
          const { hostId, path } = placement;
          const order = ++started;
          let next: Facet<WorkspaceValue>;
          const answer = (yield* placements.connected(hostId))
            ? yield* callHost(placement, deps.deadlineMs, (callOptions) =>
                deps.host.workspace(hostId, { path, ...how }, callOptions),
              ).pipe(Effect.result)
            : null;
          if (!land(id, order, answer?._tag === "Success" && answer.success.ok)) return;
          // Listed once the host has answered: a thread can arrive, and join this read, while it runs.
          const threads = store.threadsAt(hostId, path);
          const previous = store.local(hostId, path);
          // A read that fails says nothing new about what is there: what an older read found meanwhile stands.
          const before = store.gone(hostId, path);
          let gone = before;
          if (answer === null) {
            next = failed(previous, offline(placement));
          } else if (answer._tag === "Failure") {
            yield* noteSlow(placement, previous, answer.failure, "Reading");
            next = failed(previous, answer.failure.problem);
          } else if (!answer.success.ok) {
            next = failed(previous, failureProblem(placement, answer.success.error));
          } else {
            const value = answer.success.value;
            gone = goneIn(value);
            // What a gone checkout had is dropped: it says nothing about the checkout any more.
            next =
              value.state === "workspace" && gone === null
                ? succeeded(value.value, deps.now())
                : EMPTY_FACET;
          }
          trackSlow(id, next.problem, useRetryKey);
          const first = !readAt.has(id);
          readAt.set(id, deps.now());
          const changed = store.setLocal(hostId, path, next, gone);
          if (changed) {
            for (const threadId of threads) deps.ownWork.keepOwn(threadId);
            announce(threads);
          }
          if (changed || first)
            deps.checkoutRead?.(
              hostId,
              path,
              (before === null) !== (gone === null) || (!previous.read && next.read)
                ? { left: previous.read?.value ?? null }
                : undefined,
            );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (useRetryKey) retryActive.delete(id);
              else if (!unwatched) normalStarted.delete(id);
            }),
          ),
        ),
      );
    });
  };

  /** Why a thread on this checkout has no Change, when its last answer had no branch to show; null otherwise. */
  const gone = ({ hostId, path }: Placement): string | null => {
    const found = store.gone(hostId, path);
    return found && THREAD_GONE_REASON[found];
  };

  /**
   * Brings what the thread shows up to the checkout's last read. A checkout
   * bb made for it has its branch recorded as the thread's; in a shared one
   * the thread's log says what is its own. Asks bb first where the thread is
   * when it is not known whether its checkout is shared.
   */
  const settleBranch = Effect.fnUntraced(
    function* (threadId: string, placement: Placement) {
      let where = store.placement(threadId);
      if (where?.state === "checkout" && where.shared === undefined) {
        where = (yield* placements.settle(threadId)).where;
        announce([threadId]);
      }
      if (gone(placement) !== null) return;
      if (where?.state !== "checkout" || checkoutId(where.placement) !== checkoutId(placement))
        return;
      if (where.shared) {
        const before = shownOf(store, threadId);
        // What part of a long log said stays when the rest fails.
        return yield* deps.ownWork.catchUp(threadId).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (shownOf(store, threadId) !== before) announce([threadId]);
            }),
          ),
        );
      }
      const workspace = store.local(placement.hostId, placement.path).read?.value;
      if (workspace && store.setBranch(threadId, workspace.checkedOut)) announce([threadId]);
    },
    Effect.catch((error) => Effect.logWarning("Could not read whose work a checkout holds", error)),
  );

  /**
   * Another read of the checkout's host found it gone or too slow: the
   * checkout is marked so at once, keeping its last read, so the review page
   * moves to the forge's copy without waiting for the next checkout read.
   */
  const unreachable = (placement: Placement, failure: CallFailure) =>
    Effect.gen(function* () {
      const id = checkoutId(placement);
      const order = failureOrder.get(failure) ?? ++started;
      if (!land(id, order, false)) return;
      const { hostId, path } = placement;
      const previous = store.local(hostId, path);
      // Only the checkout's own workspace read backs off its reads: a slow range or
      // diff read says nothing about how long Git status takes.
      yield* noteSlow(placement, previous, failure, "A range read of");
      const next = failed(previous, failure.problem);
      if (!store.setLocal(hostId, path, next, store.gone(hostId, path))) return;
      announce(store.threadsAt(hostId, path));
      deps.checkoutRead?.(hostId, path);
    });

  return {
    readCheckout,
    /** Runs a background checkout read under the shared concurrency permits. */
    withCheckoutPermit: <A, E>(work: Effect.Effect<A, E>) => checkoutPermits.withPermit(work),
    /** Whether bb has the host connected now. */
    connected: placements.connected,
    invalidateHost: placements.invalidateHost,
    due,
    /** A background read: the checkout's read, unless it is slow and backing off. */
    readWhenDue: (placement: Placement, options?: { unwatched?: boolean }) =>
      Effect.suspend(() => (due(placement) ? readCheckout(placement, options) : Effect.void)),
    callHost,
    /** What this lifetime's last read of the checkout found; null before its first read. */
    seen: (placement: Placement): CheckoutSeen | null =>
      readAt.has(checkoutId(placement))
        ? (store.gone(placement.hostId, placement.path) ?? "read")
        : null,
    /** When this lifetime last read the checkout, whatever it found; null before its first read. */
    readAt: (placement: Placement): number | null => readAt.get(checkoutId(placement)) ?? null,
    gone,
    settleBranch,
    unreachable,
  };
}

export type LocalReads = ReturnType<typeof createLocalReads>;
