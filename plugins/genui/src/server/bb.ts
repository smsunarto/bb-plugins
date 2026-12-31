// The plugin API as an Effect service, and its calls as effects that fail with
// bb's own message.
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Context, Effect, Schema, type Duration } from "effect";

export class Bb extends Context.Service<Bb, BbPluginApi>()("genui/server/Bb") {}

/** A cause in one line, as bb or the runtime words it. */
export const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** A call into bb, the file system or a library that didn't work out. */
export class CallFailed extends Schema.TaggedError<CallFailed>()("CallFailed", {
  message: Schema.String,
  /** The HTTP status bb answered with, or a system error's code. */
  code: Schema.NullOr(Schema.Union([Schema.String, Schema.Number])),
  cause: Schema.Defect(),
}) {
  static from(cause: unknown): CallFailed {
    const code =
      typeof cause !== "object" || cause === null
        ? null
        : "status" in cause
          ? cause.status
          : "code" in cause
            ? cause.code
            : null;
    return new CallFailed({
      message: messageOf(cause),
      code: typeof code === "string" || typeof code === "number" ? code : null,
      cause,
    });
  }
}

/** One call. Interrupting it aborts `signal` and drops whatever the call still answers. */
export const attempt = <A>(call: (signal: AbortSignal) => PromiseLike<A>) =>
  Effect.tryPromise({ try: call, catch: CallFailed.from });

/** Gives up on bb after `duration`, as a failed call. */
export const answerWithin =
  (duration: Duration.Input) =>
  <A, E, R>(call: Effect.Effect<A, E, R>) =>
    Effect.timeoutOrElse(call, {
      duration,
      orElse: () => Effect.fail(CallFailed.from(new Error("BB took too long to answer"))),
    });
