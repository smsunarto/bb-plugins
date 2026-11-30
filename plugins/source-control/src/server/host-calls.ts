/**
 * How the server talks to a checkout's host: the calls it makes, the deadline
 * it holds them to, and what a failed call means as a problem naming the host.
 */
import { Effect, Schema } from "effect";
import type {
  Patches,
  PatchSource,
  Placement,
  Problem,
  Revision,
  VcsAction,
  VcsResult,
} from "../core/change.ts";
import type { Oplog } from "../core/oplog.ts";
import type { BaseHistory } from "../core/history.ts";
import type {
  CheckoutFiles,
  CheckoutPatches,
  CheckoutPatchFile,
  CheckoutStatus,
  CheckoutTarget,
} from "../core/checkout-reads.ts";
import type {
  HostFailure,
  HostWorkspace,
  RangeAnswer,
  RangeRead,
  ReadAs,
} from "../contract/host.ts";

export const HOST_DEADLINE_MS = 10_000;
/**
 * A checkout's workspace read. `but status` on a large GitButler checkout
 * (rampage-client, about 14,500 files) took 2 s warm and 7 s cold, and 13.7 s
 * when the SDK's mid-timeout resend restarted it: past `HOST_DEADLINE_MS`. A
 * read the server gives up on is abandoned, so the next starts from nothing.
 */
export const WORKSPACE_DEADLINE_MS = 30_000;

type Outcome<T> = { ok: true; value: T } | { ok: false; error: HostFailure };
export type CallOptions = { signal: AbortSignal; timeoutMs: number };

/** The host calls the server makes, bound to a host by id. */
export type HostCalls = {
  workspace(
    hostId: string,
    input: { path: string; readAs: ReadAs; fresh?: string },
    options: CallOptions,
  ): Promise<Outcome<HostWorkspace>>;
  renewWatch(hostId: string, path: string, options: CallOptions): Promise<unknown>;
  vcsAction(
    hostId: string,
    input: { path: string; readAs: ReadAs; action: VcsAction; expected: Revision },
    options: CallOptions,
  ): Promise<VcsResult>;
  patches(
    hostId: string,
    input: { path: string; readAs: ReadAs; source: PatchSource },
    options: CallOptions,
  ): Promise<Outcome<Patches>>;
  range(
    hostId: string,
    input: { path: string; base: string; head: string; read: RangeRead },
    options: CallOptions,
  ): Promise<Outcome<RangeAnswer>>;
  oplog(hostId: string, input: { path: string }, options: CallOptions): Promise<Outcome<Oplog>>;
  baseHistory(
    hostId: string,
    input: { path: string; from: string; limit: number },
    options: CallOptions,
  ): Promise<Outcome<BaseHistory>>;
  checkoutStatus(
    hostId: string,
    input: { path: string; base: string | null },
    options: CallOptions,
  ): Promise<Outcome<CheckoutStatus>>;
  checkoutFiles(
    hostId: string,
    input: { path: string; target: CheckoutTarget },
    options: CallOptions,
  ): Promise<Outcome<CheckoutFiles>>;
  checkoutPatches(
    hostId: string,
    input: { path: string; target: CheckoutTarget; files: CheckoutPatchFile[] },
    options: CallOptions,
  ): Promise<Outcome<CheckoutPatches>>;
};

/** The host did not answer before the server's deadline. */
export class HostDeadline extends Schema.TaggedError<HostDeadline>()("HostDeadline", {}) {}

/** The host call rejected: the host went away, or the SDK gave up on it. */
export class HostCallFailed extends Schema.TaggedError<HostCallFailed>()("HostCallFailed", {
  cause: Schema.Defect(),
}) {}

/**
 * One host call held to `deadlineMs`. The SDK resends a retryable read
 * halfway through its own timeout and its promise ignores an abort, so the
 * deadline is kept here: when it passes, the call's signal aborts and its
 * answer is no longer awaited.
 */
export function hostCall<T>(
  deadlineMs: number,
  call: (options: CallOptions) => Promise<T>,
): Effect.Effect<T, HostDeadline | HostCallFailed> {
  return Effect.tryPromise({
    try: (signal) => call({ signal, timeoutMs: deadlineMs }),
    catch: (cause) => new HostCallFailed({ cause }),
  }).pipe(
    Effect.timeoutOrElse({ duration: deadlineMs, orElse: () => Effect.fail(new HostDeadline()) }),
  );
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const offline = (placement: Placement): Problem => ({
  kind: "host-offline",
  host: placement.hostName,
});

/** A connected host that did not answer a read of the checkout within `deadlineMs`. */
const slow = (placement: Placement, deadlineMs: number): Problem => ({
  kind: "host-slow",
  host: placement.hostName,
  path: placement.path,
  seconds: Math.max(1, Math.round(deadlineMs / 1000)),
});

/**
 * Whether the call ran out of time: the server's deadline, the SDK's own, or
 * the host daemon's, which rejects with `host plugin call <id> exceeded its
 * deadline` and no code.
 */
function timedOut(error: HostDeadline | HostCallFailed): boolean {
  if (error._tag === "HostDeadline") return true;
  const cause = error.cause;
  if (cause instanceof Error && cause.name === "TimeoutError") return true;
  // Matched on the text the failure carries, whatever shape the SDK hands it over in.
  return /timed? ?out|exceeded its deadline/i.test(message(cause));
}

/**
 * A call that rejected, as a problem. Offline only when bb no longer has the
 * host connected: a connected host that ran out of time is slow, and the
 * problem stays on the checkout it was reading.
 */
export function callProblem(
  placement: Placement,
  error: HostDeadline | HostCallFailed,
  stillConnected: boolean,
  deadlineMs: number,
): Problem {
  if (!stillConnected) return offline(placement);
  if (timedOut(error)) return slow(placement, deadlineMs);
  return { kind: "failed", site: placement.hostName, detail: message(error.cause) };
}

/** A host call that did not answer: why, how long it ran, and the deadline it had. */
export type CallFailure = { problem: Problem; elapsedMs: number; deadlineMs: number };

/**
 * One call to the checkout's host held to `deadlineMs`, its failure as a
 * problem: bb is asked whether the host is still connected only once the call
 * has failed, so a slow host is told apart from a gone one.
 */
export function callOnHost<T>(
  placement: Placement,
  deadlineMs: number,
  connected: (hostId: string) => Effect.Effect<boolean>,
  call: (options: CallOptions) => Promise<T>,
  now: () => number = Date.now,
): Effect.Effect<T, CallFailure> {
  return Effect.suspend(() => {
    const started = now();
    return hostCall(deadlineMs, call).pipe(
      Effect.catch((error) =>
        connected(placement.hostId).pipe(
          Effect.flatMap((still) =>
            Effect.fail<CallFailure>({
              problem: callProblem(placement, error, still, deadlineMs),
              elapsedMs: now() - started,
              deadlineMs,
            }),
          ),
        ),
      ),
    );
  });
}

/** A failure the host reported, as a problem naming the host. */
export function failureProblem(placement: Placement, failure: HostFailure): Problem {
  if (failure.code === "git-missing" || failure.code === "but-missing")
    return {
      kind: "tool-missing",
      tool: failure.code === "git-missing" ? "git" : "but",
      host: placement.hostName,
      detail: failure.message,
    };
  return { kind: "failed", site: placement.hostName, detail: failure.message };
}

/** A host names itself "host" in problems; the server knows its name. */
export function named(problem: Problem, placement: Placement): Problem {
  if (problem.kind === "failed" && problem.site === "host")
    return { ...problem, site: placement.hostName };
  if (problem.kind === "tool-missing" && problem.host === "host")
    return { ...problem, host: placement.hostName };
  return problem;
}
