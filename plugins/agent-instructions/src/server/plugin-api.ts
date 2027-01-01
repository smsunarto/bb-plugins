/** bb's plugin API as a service, and how its promises become effects and back. */
import { experimental_PluginRpcRefusal as Refusal, type BbPluginApi } from "@get-bb/plugin-sdk";
import { Context, Duration, Effect, Schema } from "effect";

export class PluginApi extends Context.Service<PluginApi, BbPluginApi>()(
  "agent-instructions/server/PluginApi",
) {}

/** A promise from bb or the disk rejected. `cause` is what it threw, untouched. */
export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", {
  cause: Schema.Defect(),
}) {}

/** Something took longer than its caller waits. */
export class TimedOut extends Schema.TaggedError<TimedOut>()("TimedOut", {
  message: Schema.String,
}) {}

/** Something this plugin turns down. `message` says why, to whoever asked. */
export class Refused extends Schema.TaggedError<Refused>()("Refused", {
  message: Schema.String,
}) {}

/** Turns down a request that no longer fits what is there, in the form bb hands to the page. */
export const conflict = (message: string): Effect.Effect<never, Refusal> =>
  Effect.fail(new Refusal({ code: "conflict", message }));

/** Runs a promise. Interrupting aborts `signal` and stops waiting for the answer. */
export const attempt = <A>(
  call: (signal: AbortSignal) => PromiseLike<A>,
): Effect.Effect<A, CallFailed> =>
  Effect.tryPromise({ try: call, catch: (cause) => new CallFailed({ cause }) });

/** Holds `effect` to `duration`; `what` starts the message, such as "Publishing". */
export const within =
  (duration: Duration.Input, what: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TimedOut, R> =>
    Effect.timeoutOrElse(effect, {
      duration,
      orElse: () =>
        Effect.fail(
          new TimedOut({ message: `${what} took longer than ${Duration.toSeconds(duration)} s` }),
        ),
    });

const thrown = (error: unknown): unknown => (error instanceof CallFailed ? error.cause : error);

/** The message a person reads for a failure. */
export function messageOf(error: unknown): string {
  const cause = thrown(error);
  return cause instanceof Error ? cause.message : String(cause);
}

/** Fails with what was originally thrown, so bb and its callers see that class and message. */
export const surfaced = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, unknown, R> =>
  Effect.mapError(effect, thrown);
