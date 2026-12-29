/**
 * What happens while a surface watches a thread: the host keeps the checkout
 * watched under a lease, its change signals bring a new read, and the pull
 * request is read again on the forge schedule. Nothing is read for a thread
 * nobody watches.
 */
import { Effect, Schedule } from "effect";
import type { Placement } from "../core/change.ts";
import type { ChangeKey } from "../core/ids.ts";
import { boundedCache } from "./bounded-cache.ts";
import { hostCall, type HostCalls } from "./host-calls.ts";
import { FORGE_ACTIVE_MS, type ForgeReads } from "./forge-read.ts";
import type { LocalReads } from "./local-read.ts";
import { checkoutId, type Placements } from "./placement.ts";
import type { Store } from "./store.ts";

/** How often a watched thread is looked at; most looks make no call. */
export const WATCH_TICK_MS = FORGE_ACTIVE_MS;
/** How often bb is asked again about an environment it is still setting up. No host is asked. */
export const PREPARING_TICK_MS = 2_000;
/** How long after a read or renewal the host's watch lease is renewed (it lasts 150 s). */
export const LEASE_RENEW_MS = 60_000;
const RENEWED_MAX = 1_024;

export function createWatch(deps: {
  store: Store;
  host: HostCalls;
  placements: Placements;
  local: LocalReads;
  forge: ForgeReads;
  refresh: (threadId: string) => Effect.Effect<void>;
  keyOf: (threadId: string) => ChangeKey | null;
  /** The thread's first watched read ended without reading its checkout. */
  settledUnread: (threadId: string) => void;
  /** Whether the branch out in the thread's own checkout is not recorded as the thread's. */
  unrecorded: (threadId: string) => boolean;
  /** Whether the Review page is currently watching `hostId`'s list. */
  isHostWatched?: (hostId: string) => boolean;
  now: () => number;
  deadlineMs: number;
}) {
  const { store, placements, local, forge } = deps;
  const watchers = new Map<string, number>();
  /** When each checkout's lease renewal was last tried, by `checkoutId`. */
  const renewed = boundedCache<string, number>(RENEWED_MAX);
  const watched = (threadId: string) => watchers.has(threadId);
  /** Watched threads whose first read has ended, well or not. */
  const settled = new Set<string>();
  const settle = (threadId: string, startedAt: number) => {
    settled.add(threadId);
    const where = store.placement(threadId);
    if (where?.state === "checkout" && (local.readAt(where.placement) ?? 0) < startedAt)
      deps.settledUnread(threadId);
    // A read that failed before it could record the branch leaves that, and its pull request, to this.
    return where?.state === "checkout" && deps.unrecorded(threadId)
      ? settleWatched([threadId], where.placement).pipe(Effect.ignore)
      : Effect.void;
  };
  const tickMs = (threadId: string) => {
    const where = store.placement(threadId);
    return where?.state === "none" && where.preparing ? PREPARING_TICK_MS : WATCH_TICK_MS;
  };

  /** Keep the host's watch on the checkout: a read renews it too. */
  const renewLease = (placement: Placement) =>
    Effect.suspend(() => {
      const id = checkoutId(placement);
      const readAt = store.local(placement.hostId, placement.path).read?.at ?? 0;
      const attempted = deps.now();
      const age = attempted - Math.max(readAt, renewed.get(id) ?? 0);
      if (age >= 0 && age < LEASE_RENEW_MS) return Effect.void;
      // Counted from the attempt, so watchers share one however it ends.
      renewed.set(id, attempted);
      return hostCall(deps.deadlineMs, (options) =>
        deps.host.renewWatch(placement.hostId, placement.path, options),
      ).pipe(Effect.ignore);
    });

  /** Renew the lease and read GitHub when due, at once: a renewal that hangs holds up no pull request read. */
  const keepAndRead = (threadId: string, placement: Placement) =>
    Effect.all([renewLease(placement), forge.readIfDue(threadId, placement)], {
      concurrency: "unbounded",
      discard: true,
    });

  /** Changes of the checkout's branch: the forge again when a thread's Change moved. */
  const settleWatched = (threadIds: readonly string[], placement: Placement) =>
    Effect.forEach(
      threadIds,
      (threadId) =>
        Effect.gen(function* () {
          const before = deps.keyOf(threadId);
          yield* local.settleBranch(threadId, placement);
          const after = deps.keyOf(threadId);
          if (after && after !== before) yield* forge.readForge(threadId, placement);
        }),
      { concurrency: "unbounded", discard: true },
    );

  /** One look at a watched thread: renew the lease, read GitHub when due, catch up after a reconnect. */
  const tick = Effect.fnUntraced(function* (threadId: string) {
    const where = store.placement(threadId);
    if (where?.state !== "checkout") return yield* deps.refresh(threadId);
    const { placement } = where;
    const facet = store.local(placement.hostId, placement.path);
    if (!(yield* placements.connected(placement.hostId))) {
      if (facet.problem?.kind !== "host-offline") yield* local.readCheckout(placement);
      yield* settleWatched([threadId], placement);
      yield* forge.readIfDue(threadId, placement);
      return;
    }
    // Back from offline, or not read since bb started: the lease lapsed with it, so read
    // once. One last found without a branch is read until it has one. A checkout that
    // stays slow is read again on its back-off, not every tick.
    if (!facet.read || facet.problem || local.seen(placement) !== "read") {
      if (facet.problem?.kind !== "host-slow" || local.due(placement))
        return yield* deps.refresh(threadId);
      // The lease keeps the host's change signals coming, and a signal reads at once.
    }
    // Another thread, or a retry, may have read the checkout on a new branch since the last tick.
    yield* settleWatched([threadId], placement);
    yield* keepAndRead(threadId, placement);
  });

  return {
    watched,
    /** Whether the thread is watched and its first read has ended. */
    settled: (threadId: string) => settled.has(threadId),
    /** While a surface watches a thread: read it now, then look at it every tick until interrupted. */
    watch: (threadId: string) =>
      Effect.acquireUseRelease(
        Effect.sync(() => {
          watchers.set(threadId, (watchers.get(threadId) ?? 0) + 1);
          return deps.now();
        }),
        (startedAt) =>
          deps
            .refresh(threadId)
            .pipe(
              Effect.andThen(Effect.suspend(() => settle(threadId, startedAt))),
              Effect.andThen(
                Effect.suspend(() => Effect.delay(tick(threadId), tickMs(threadId))).pipe(
                  Effect.ignore,
                  Effect.repeat(Schedule.forever),
                ),
              ),
            ),
        () =>
          Effect.sync(() => {
            const left = (watchers.get(threadId) ?? 1) - 1;
            if (left > 0) watchers.set(threadId, left);
            else {
              watchers.delete(threadId);
              settled.delete(threadId);
            }
          }),
      ),
    /** The host saw a checkout change: read it again for watched threads or a watched host list. */
    checkoutChanged: Effect.fnUntraced(function* (hostId: string, path: string) {
      const threads = store.threadsAt(hostId, path);
      const watching = threads.filter(watched);
      const hostWatched = deps.isHostWatched?.(hostId) === true;
      const targetThread = watching[0] ?? (hostWatched ? threads[0] : undefined);
      const where = targetThread ? store.placement(targetThread) : null;
      if (where?.state !== "checkout") return;
      yield* local.withCheckoutPermit(local.readCheckout(where.placement));
      if (watching.length > 0) yield* settleWatched(watching, where.placement);
    }),
    settleNow: deps.refresh,
  };
}
