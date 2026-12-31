/**
 * One caller at a time per key, across plugin reloads where that matters.
 *
 * bb starts the next plugin instance before it disposes the previous one, and
 * each instance bundles its own Effect. So a lock that must span a reload keeps
 * nothing but promises in a map both instances can reach: a key's entry settles
 * once everyone in line for it has left.
 */
import { Cause, Effect, Exit } from "effect";
import { InFlight } from "./effects.ts";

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
    Effect.acquireUseRelease(
      Effect.sync(() => ({ ...join(key), underWay: new Set<Promise<unknown>>() })),
      ({ previous, underWay }) =>
        Effect.gen(function* () {
          if (previous !== undefined) yield* Effect.promise(() => previous);
          const outer = yield* InFlight;
          return yield* work(previous !== undefined).pipe(
            Effect.provideService(InFlight, {
              add: (settled) => {
                underWay.add(settled);
                void settled.then(() => underWay.delete(settled));
                outer?.add(settled);
              },
            }),
          );
        }),
      ({ leave, leaveAfter, underWay }, exit) =>
        Effect.sync(() => {
          if (Exit.isSuccess(exit) || !Cause.hasInterrupts(exit.cause)) return leave();
          leaveAfter(settledWithin(underWay, ABANDONED_CALL_MS));
        }),
    );
}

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
