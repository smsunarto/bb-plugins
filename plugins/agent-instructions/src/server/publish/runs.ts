import { Cause, Effect, Exit, Fiber, FiberSet } from "effect";
import { PublishStopped } from "./user-tier.ts";

/**
 * The publishes one plugin instance started. Each runs in a fiber the instance
 * owns, so a caller that stops waiting never cuts one short; only `stop` does.
 */
export const makeRuns = Effect.gen(function* () {
  const fibers = yield* FiberSet.make<unknown, unknown>();
  const fork = yield* FiberSet.runtime(fibers)<never>();
  let stopped = false;
  return {
    /** Starts `publish` and waits for it; fails with `PublishStopped` once `stop` runs. */
    start: <A, E>(publish: Effect.Effect<A, E>): Effect.Effect<A, E | PublishStopped> =>
      Effect.suspend(() =>
        stopped
          ? Effect.fail(new PublishStopped())
          : Fiber.await(fork(publish) as Fiber.Fiber<A, E>).pipe(
              Effect.flatMap((exit): Effect.Effect<A, E | PublishStopped> =>
                Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
                  ? Effect.fail(new PublishStopped())
                  : exit,
              ),
            ),
      ),
    /** Refuses new publishes, gives up the turns of those waiting, and ends the one running. */
    stop: Effect.suspend(() => {
      stopped = true;
      return FiberSet.clear(fibers);
    }),
  };
});
