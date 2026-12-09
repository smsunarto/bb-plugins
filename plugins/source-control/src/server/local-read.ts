/**
 * The local facet: each checkout read from its own host, once for every
 * thread on it, and which of the checkout's branches is each thread's. Knows
 * the host's workspace read and GitButler's branch naming; nothing about
 * GitHub.
 */
import { Effect, Semaphore } from "effect";
import {
  branchesOf,
  failed,
  findBranch,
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
import type { Share } from "./shared.ts";
import type { Store } from "./store.ts";

/** Which branch of a shared GitButler checkout a thread works on. */
export type ThreadBranchLookup = {
  branchOf(
    threadId: string,
    place: { environmentId: string; path: string },
  ): Promise<string | null>;
  /** After a turn: reads the thread's new commands; returns every thread whose answer may have moved. */
  turnEnded(threadId: string, place: { environmentId: string; path: string }): Promise<string[]>;
  /** A rename made from the tab: the thread's branch follows it. */
  renamed(
    threadId: string,
    place: { environmentId: string; path: string },
    from: string,
    to: string,
  ): Promise<void>;
};

/**
 * What this server lifetime's last read of a checkout found. A stored read
 * from an earlier lifetime is not a check: the checkout may have gone since.
 */
export type CheckoutSeen = "read" | "not-git" | "detached";

/** Why a checkout whose last read found no repository, or no branch checked out, shows nothing; null otherwise. */
export function goneReason(found: CheckoutSeen | null, placement: Placement): string | null {
  const where = `${placement.path} on ${placement.hostName}`;
  if (found === "not-git") return `No git repository bb can read at ${where}.`;
  if (found === "detached") return `${where} has no branch checked out.`;
  return null;
}

/** Checkouts whose last finding is kept; the oldest is read again past it. */
const SEEN_MAX = 1024;
/** Shared concurrency ceiling for checkout reads across watches, retries, and host signals. */
export const CHECKOUT_CONCURRENCY = 3;
/** A retry issued within this window of a normal read starting joins it instead of spawning a second `but status`. */
const RECENT_READ_MS = 50;
/** After a checkout's read turns slow, background reads wait this long before trying again… */
export const SLOW_RETRY_MS = 60_000;
/** …doubling while it stays slow, up to this. A change signal or a Retry reads at once. */
export const SLOW_RETRY_MAX_MS = 10 * 60_000;

export function createLocalReads(deps: {
  store: Store;
  host: HostCalls;
  placements: Placements;
  branches: ThreadBranchLookup;
  share: Share;
  announce: (threadIds: Iterable<string>) => void;
  /**
   * A read found the checkout changed: its value, its problem, or whether
   * it is a repository with a branch checked out. Every reader of it is told.
   */
  checkoutRead?: (hostId: string, path: string) => void;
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
  /** What the last read of each checkout found this lifetime, by `checkoutId`, oldest first. */
  const seen = boundedCache<string, CheckoutSeen>(SEEN_MAX);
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

  /** Records what a read found; whether that differs from the last read's finding. */
  const see = (id: string, found: CheckoutSeen): boolean => {
    const was = seen.get(id);
    seen.set(id, found);
    return was !== found;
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
   * active retry, and a normal read joins an active retry so competing `but status`
   * calls do not pile up.
   */
  const readCheckout = (placement: Placement, options: { retry?: boolean } = {}) => {
    const retry = options.retry === true;
    const id = checkoutId(placement);
    return Effect.suspend(() => {
      const runningNormalAt = normalStarted.get(id);
      const joinNormal =
        retry && runningNormalAt !== undefined && deps.now() - runningNormalAt < RECENT_READ_MS;
      const joinRetry = !retry && retryActive.has(id);
      const useRetryKey = (retry && !joinNormal) || joinRetry;
      const shareKey = useRetryKey ? `checkout-retry:${id}` : `checkout:${id}`;
      return deps.share(
        shareKey,
        Effect.gen(function* () {
          if (useRetryKey) retryActive.add(id);
          else normalStarted.set(id, deps.now());
          const { hostId, path } = placement;
          const order = ++started;
          const fresh = useRetryKey ? crypto.randomUUID() : undefined;
          const threads = store.threadsAt(hostId, path);
          let next: Facet<WorkspaceValue>;
          // A read that fails says nothing new about what is there.
          let found: CheckoutSeen = seen.get(id) ?? "read";
          const answer = (yield* placements.connected(hostId))
            ? yield* callHost(placement, deps.deadlineMs, (callOptions) =>
                deps.host.workspace(
                  hostId,
                  { path, readAs: store.readAs(hostId, path), ...(fresh ? { fresh } : {}) },
                  callOptions,
                ),
              ).pipe(Effect.result)
            : null;
          if (!land(id, order, answer?._tag === "Success" && answer.success.ok)) return;
          const previous = store.local(hostId, path);
          if (answer === null) {
            next = failed(previous, offline(placement));
          } else if (answer._tag === "Failure") {
            yield* noteSlow(placement, previous, answer.failure, "Reading");
            next = failed(previous, answer.failure.problem);
          } else if (!answer.success.ok) {
            next = failed(previous, failureProblem(placement, answer.success.error));
          } else if (answer.success.value.state === "workspace") {
            next = succeeded(answer.success.value.value, deps.now());
            found = "read";
          } else {
            const notGit = answer.success.value.state === "not-git";
            const reason = notGit
              ? "This thread's checkout is not a git repository."
              : "This thread's checkout has no branch checked out.";
            announce(placements.clear(threads, reason));
            if (see(id, notGit ? "not-git" : "detached")) deps.checkoutRead?.(hostId, path);
            return;
          }
          trackSlow(id, next.problem, useRetryKey);
          const foundMoved = see(id, found);
          const changed = store.setLocal(hostId, path, next);
          if (changed) announce(threads);
          if (changed || foundMoved) deps.checkoutRead?.(hostId, path);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (useRetryKey) retryActive.delete(id);
              else normalStarted.delete(id);
            }),
          ),
        ),
      );
    });
  };

  /** The thread's branch as last read: the checked-out one, or the one a GitButler thread named. */
  const settleBranch = Effect.fnUntraced(function* (threadId: string, placement: Placement) {
    const workspace = store.local(placement.hostId, placement.path).read?.value;
    if (!workspace) return;
    let branch: string | null = workspace.checkedOut;
    if (workspace.provider === "gitbutler") {
      const named = yield* Effect.tryPromise(() =>
        deps.branches.branchOf(threadId, {
          environmentId: placement.environmentId,
          path: placement.path,
        }),
      ).pipe(Effect.orElseSucceed(() => null));
      const all = branchesOf(workspace);
      branch =
        named && findBranch(workspace, named)
          ? named
          : all.length === 1
            ? all[0]!.branch.name
            : null;
    }
    if (store.setBranch(threadId, branch)) announce([threadId]);
  });

  /** A turn ended: the threads whose GitButler branch it may have moved. */
  const turnEnded = (threadId: string, placement: Placement) =>
    Effect.tryPromise(() =>
      deps.branches.turnEnded(threadId, {
        environmentId: placement.environmentId,
        path: placement.path,
      }),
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
      // diff read says nothing about how long `but status` takes.
      yield* noteSlow(placement, previous, failure, "A range read of");
      if (!store.setLocal(hostId, path, failed(previous, failure.problem))) return;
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
    readWhenDue: (placement: Placement) =>
      Effect.suspend(() => (due(placement) ? readCheckout(placement) : Effect.void)),
    callHost,
    /** What this lifetime's last read of the checkout found; null before its first read. */
    seen: (placement: Placement): CheckoutSeen | null => seen.get(checkoutId(placement)) ?? null,
    settleBranch,
    turnEnded,
    unreachable,
  };
}

export type LocalReads = ReturnType<typeof createLocalReads>;
