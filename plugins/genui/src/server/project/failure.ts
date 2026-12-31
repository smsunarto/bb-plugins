// Why a project component has nothing to show: a reason it can word, or a call
// into bb that failed. Reads fail with these and are answered as values.
import { Effect, Schema } from "effect";
import type { ProjectFailure } from "../../core/components/project/project";
import type { CallFailed } from "../bb";

export class ProjectFailed extends Schema.TaggedError<ProjectFailed>()("ProjectFailed", {
  reason: Schema.Literals([
    "no-thread",
    "not-found",
    "no-environment",
    "not-git",
    "pending",
    "unavailable",
    "invalid",
  ] satisfies ProjectFailure["reason"][]),
  message: Schema.String,
}) {}

export const failure = (reason: ProjectFailure["reason"], message: string): ProjectFailure => ({
  ok: false,
  reason,
  message,
});

export const failWith = ({ reason, message }: ProjectFailure) =>
  Effect.fail(new ProjectFailed({ reason, message }));

export const refused = (reason: ProjectFailure["reason"], message: string) =>
  Effect.fail(new ProjectFailed({ reason, message }));

/** The read's failure as its answer. A call bb failed is worded as `trouble`: what it couldn't do. */
export const orFailure =
  (trouble: string) =>
  <A, R>(
    read: Effect.Effect<A, ProjectFailed | CallFailed, R>,
  ): Effect.Effect<A | ProjectFailure, never, R> =>
    read.pipe(
      Effect.catch((cause) =>
        Effect.succeed(
          cause._tag === "ProjectFailed"
            ? failure(cause.reason, cause.message)
            : failure("unavailable", `${trouble}: ${cause.message}`),
        ),
      ),
    );
