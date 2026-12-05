/**
 * How a lane step's failure turns into the row's next deadline: shared by the
 * session lanes (sessions.ts) and the mirror (mirror.ts).
 */
import { Schema } from "effect";
import type { LinearCallError } from "./linear.ts";

/**
 * A step failed. `retry` says whether a later attempt may succeed;
 * `retryAfterMs` is set when Linear or the rate gate named a time, which does
 * not count as an attempt.
 */
export class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", {
  message: Schema.String,
  retry: Schema.Boolean,
  retryAfterMs: Schema.optional(Schema.Number),
}) {}

/** Whether a later attempt of a call that failed this way may succeed. */
export const isTransient = (error: LinearCallError): boolean => {
  switch (error._tag) {
    case "LinearNetworkError":
    case "LinearRateLimited":
      return true;
    case "LinearGraphqlError":
      return error.status >= 500;
    case "TokenUnavailable":
      return error.reason === "refresh-failing";
    default:
      return false;
  }
};

export const fromLinear = (error: LinearCallError, what: string) =>
  new StepFailed({
    message: `${what}: ${error._tag}: ${error.message}`,
    retry: isTransient(error),
    ...(error._tag === "LinearRateLimited" ? { retryAfterMs: error.retryAfterMs ?? 60_000 } : {}),
  });

/** The message of an error, or of the error an Effect wrapper (`UnknownError`) carries. */
export const errorText = (error: unknown): string => {
  const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  return cause instanceof Error ? cause.message : String(cause);
};

/** `base`, `base * 3`, `base * 9` … at most `max`. */
export const backoffMs = (attempts: number, base: number, max: number) =>
  Math.min(base * 3 ** attempts, max);
