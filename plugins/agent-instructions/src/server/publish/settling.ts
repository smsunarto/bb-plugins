import { Effect, Option } from "effect";
import { CallFailed } from "../plugin-api.ts";

const ignore = () => undefined;

/**
 * Runs disk work that stops at its own checkpoints. Interrupting aborts its
 * signal and waits for it to stop, so nothing else starts beside a rename that
 * is under way. Work still going after `graceMs` is let go, and `abandoned` runs.
 */
export const settling = <A>(
  work: (signal: AbortSignal) => Promise<A>,
  { graceMs, abandoned }: { graceMs: number; abandoned: Effect.Effect<void> },
): Effect.Effect<A, CallFailed> =>
  Effect.callback<A, CallFailed>((resume) => {
    const controller = new AbortController();
    const job = work(controller.signal);
    job.then(
      (value) => resume(Effect.succeed(value)),
      (cause: unknown) => resume(Effect.fail(new CallFailed({ cause }))),
    );
    return Effect.suspend(() => {
      controller.abort();
      return Effect.promise(() => job.then(ignore, ignore)).pipe(
        Effect.timeoutOption(graceMs),
        Effect.flatMap((settled) => (Option.isSome(settled) ? Effect.void : abandoned)),
      );
    });
  });
