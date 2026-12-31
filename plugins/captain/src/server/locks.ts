/**
 * One caller at a time per key, across plugin reloads where that matters.
 *
 * bb starts the next plugin instance before it disposes the previous one, and
 * each instance bundles its own Effect. So a lock that must span a reload keeps
 * nothing but promises in a map both instances can reach: a key's entry settles
 * once everyone in line for it has left.
 */
import { Cause, Effect, Exit } from "effect";
import { attempt, InFlight } from "./effects.ts";

/** The end of the line for each key that is held. */
export type Lines = Map<string, Promise<unknown>>;

export type KeyedLock = <A, E, R>(
  key: string,
  /** `waited` says another caller held the key first, so what was read before may be stale. */
  work: (waited: boolean) => Effect.Effect<A, E, R>,
) => Effect.Effect<A, E, R>;

/** The longest an interrupted holder keeps the key for a call bb never answers. */
const ABANDONED_CALL_MS = 60_000;

/**
 * Interrupting the holder stops its work, and unloading does that too. The key
 * is free only once the calls it had under way have settled, so the next caller
 * never writes beside a write that is still on its way. A caller interrupted
 * while it waits keeps its place until those before it have left, so nobody
 * behind it overtakes them.
 */
export function keyedLock(lines: Lines = new Map()): KeyedLock {
  const join = (key: string) => {
    // Reading the line and joining it is one synchronous step: nobody slips in between.
    const previous = lines.get(key);
    const { promise: left, resolve } = Promise.withResolvers<void>();
    const place = previous === undefined ? left : previous.then(() => left);
    lines.set(key, place);
    const forget = () => {
      if (lines.get(key) === place) lines.delete(key);
    };
    return {
      previous,
      /** Out of the line after its turn: the next request finds the key free at once. */
      leave: () => {
        forget();
        resolve();
      },
      /** Out of the line once `last` has settled and those before have left. */
      leaveAfter: (last: Promise<unknown>) => {
        void last.then(() => resolve());
        void place.then(forget);
      },
    };
  };
  return (key, work) =>
    whileUnderWay(
      Effect.sync(() => join(key)),
      ({ previous }) =>
        Effect.gen(function* () {
          if (previous !== undefined) yield* Effect.promise(() => previous);
          return yield* work(previous !== undefined);
        }),
      ({ leave, leaveAfter }, abandoned) => (abandoned ? leaveAfter(abandoned) : leave()),
    );
}

/**
 * Hold a lease, such as "a write is under way", from before `work` starts until
 * it has ended, and like a key for as long as an interrupted call may still land.
 * `take` returns what gives the lease back; it may refuse by throwing.
 */
export const leased =
  (take: () => () => void) =>
  <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A, E | Error, R> =>
    whileUnderWay(
      attempt(take),
      () => work,
      (giveBack, abandoned) => (abandoned ? void abandoned.then(giveBack) : giveBack()),
    );

/**
 * Use what `take` gives, and know at the end which calls are still under way:
 * `free` gets their end when the work was interrupted, and nothing otherwise.
 */
const whileUnderWay = <T, A, E, R, E2>(
  take: Effect.Effect<T, E2>,
  use: (taken: T) => Effect.Effect<A, E, R>,
  free: (taken: T, abandoned: Promise<unknown> | null) => void,
): Effect.Effect<A, E | E2, R> =>
  Effect.acquireUseRelease(
    Effect.map(take, (taken) => ({ taken, underWay: new Set<Promise<unknown>>() })),
    ({ taken, underWay }) =>
      Effect.flatMap(InFlight, (outer) =>
        Effect.provideService(use(taken), InFlight, {
          add: (settled) => {
            underWay.add(settled);
            void settled.then(() => underWay.delete(settled));
            outer?.add(settled);
          },
        }),
      ),
    ({ taken, underWay }, exit) =>
      Effect.sync(() => {
        const interrupted = Exit.isFailure(exit) && Cause.hasInterrupts(exit.cause);
        free(taken, interrupted ? settledWithin(underWay, ABANDONED_CALL_MS) : null);
      }),
  );

function settledWithin(calls: ReadonlySet<Promise<unknown>>, ms: number): Promise<unknown> {
  if (calls.size === 0) return Promise.resolve();
  let timer: ReturnType<typeof setTimeout>;
  const patience = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
  return Promise.race([Promise.all(calls), patience]).finally(() => clearTimeout(timer));
}

const shared = globalThis as typeof globalThis & { captainWriteLocks?: Lines };

/** Serializes writes to one Captain's repos and records, across plugin reloads. */
export const withCaptainLock = keyedLock((shared.captainWriteLocks ??= new Map()));
