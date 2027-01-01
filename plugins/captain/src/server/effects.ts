/**
 * How the server's Effect code talks to the promise-based world around it: a
 * call to bb or another plugin, the deadline it is held to, and what a failure
 * is. Failures keep the original error object, since callers read its status,
 * code or class to decide what it means.
 */
import { Cause, Clock, Context, Effect, Exit, Fiber, Schema } from "effect";

/** What the server's effects are: an answer, or an error whose class or status says what went wrong. */
export type Work<A, E = Error> = Effect.Effect<A, E>;

/** A call did not answer in the time it was given. */
export class NoAnswer extends Schema.TaggedError<NoAnswer>()("NoAnswer", {
  message: Schema.String,
}) {}

/**
 * Calls under way that an interruption cannot take back, such as a write bb
 * already has. A lock keeps its key until they have settled (`locks.ts`).
 */
export type InFlight = { add(settled: Promise<unknown>): void };
export const InFlight = Context.Reference<InFlight | null>("captain/server/InFlight", {
  defaultValue: () => null,
});

/**
 * One call to bb, a plugin or the forge. Interrupting it aborts the signal and
 * stops the wait at once, whether or not the call honours the signal.
 */
export const call = <A>(work: (signal: AbortSignal) => PromiseLike<A>): Effect.Effect<A, Error> =>
  Effect.flatMap(InFlight, (inFlight) =>
    Effect.tryPromise({
      try: (signal) => {
        const answer = work(signal);
        inFlight?.add(Promise.resolve(answer).catch(() => undefined));
        return answer;
      },
      catch: (error) => error as Error,
    }),
  );

/** Synchronous code whose throw is an expected outcome, such as a refusal, rather than a defect. */
export const attempt = <A>(work: () => A): Effect.Effect<A, Error> =>
  Effect.try({ try: work, catch: (error) => error as Error });

/** Hold `self` to `ms`; past it, interrupt it and fail with `NoAnswer`. */
export const within =
  (ms: number, message = `no answer in ${ms / 1000}s`) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | NoAnswer, R> =>
    Effect.timeoutOrElse(self, {
      duration: ms,
      orElse: () => Effect.fail(new NoAnswer({ message })),
    });

/** Holds each step given to it to what is left of one shared deadline. */
export type Deadline = <A, E, R>(self: Effect.Effect<A, E, R>) => Effect.Effect<A, E | NoAnswer, R>;

/** One deadline, `ms` from now, for several steps: each gets what the ones before it left. */
export const deadlineIn = (ms: number): Effect.Effect<Deadline> =>
  Effect.map(
    Clock.currentTimeMillis,
    (start): Deadline =>
      (self) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          within(Math.max(0, start + ms - now), `no answer in ${ms / 1000}s`)(self),
        ),
  );

/**
 * Supervise one piece of background work: a failure or a defect goes to
 * `report` and the work around it goes on. Interruption still passes through,
 * so unloading stops the caller too.
 */
export const supervised =
  (report: (error: Error) => void) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | undefined, never, R> =>
    Effect.catchCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.sync((): undefined => {
            report(Cause.squash(cause) as Error);
            return undefined;
          }),
    );

/**
 * For a step whose caller must go on however it ends: a throw from the code
 * inside it fails like any call, so the caller's own handling sees it.
 */
export const orFail = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E | Error, R> =>
  Effect.catchDefect(self, (defect) => Effect.fail(defect as Error));

/**
 * Once `self` has begun it runs to its end, in a fiber of its own: whoever asked
 * for it may stop waiting, and unloading does not cut it off. For a send or a
 * write whose outcome must be recorded, or it would be sent twice.
 */
export const toItsEnd = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkDetach(self, { startImmediately: true });
      const inFlight = yield* InFlight;
      inFlight?.add(new Promise((resolve) => fiber.addObserver(resolve)));
      return yield* restore(Fiber.join(fiber));
    }),
  );

/**
 * Claim something that may happen once, such as a notice, then do the work it is
 * claimed for. Work that fails or is cut off gives the claim back, for the next
 * try. Null, and no work, when `claim` finds it taken.
 */
export const claiming = <C, A, E, R>(
  claim: () => C | null,
  work: (claimed: C) => Effect.Effect<A, E, R>,
  giveBack: (claimed: C) => void,
): Effect.Effect<A | null, E, R> =>
  Effect.acquireUseRelease(
    Effect.sync(claim),
    (claimed): Effect.Effect<A | null, E, R> =>
      claimed === null ? Effect.succeed(null) : work(claimed),
    (claimed, exit) =>
      Effect.sync(() => {
        if (claimed !== null && Exit.isFailure(exit)) giveBack(claimed);
      }),
  );

/** A read that runs when it is first asked for, and answers everyone after that with the same result. */
export const readOnce = <A, E>(read: Effect.Effect<A, E>): Effect.Effect<A, E> =>
  Effect.runSync(Effect.cached(read));
