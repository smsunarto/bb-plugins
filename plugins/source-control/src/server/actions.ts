/**
 * Writes to a thread's checkout and the reads a write leans on: each write
 * goes to the checkout the reader saw, at the revision the reader saw, and is
 * never retried. Knows which placement a write may use; the host decides
 * whether the revision still holds.
 */
import { Effect } from "effect";
import type {
  Patches,
  PatchSource,
  Placement,
  Problem,
  Revision,
  VcsAction,
  VcsResult,
} from "../core/change.ts";
import type { HostFailure } from "../contract/host.ts";
import type { BaseHistory } from "../core/history.ts";
import {
  callOnHost,
  failureProblem,
  message,
  named,
  offline,
  type CallOptions,
  type HostCalls,
} from "./host-calls.ts";

type Read<T> = { ok: true; value: T } | { ok: false; problem: Problem };
import { workingCheckout } from "./local-read.ts";
import { checkoutId, type Placements } from "./placement.ts";
import type { Store } from "./store.ts";

export function createActions(deps: {
  store: Store;
  host: HostCalls;
  placements: Placements;
  /** Read the thread again without waiting for it. */
  startRefresh: (threadId: string) => Effect.Effect<void>;
  actionDeadlineMs: number;
  hostDeadlineMs: number;
}) {
  const { store, placements } = deps;

  /**
   * The only way from here to a thread's host: its checkout, with a branch
   * to show and its machine connected, or why there is nothing to call.
   */
  const reach = Effect.fnUntraced(function* (threadId: string) {
    const at = workingCheckout(store, threadId);
    if (!at.ok || (yield* placements.connected(at.placement.hostId))) return at;
    return { ok: false, problem: offline(at.placement) } as const;
  });

  const act = Effect.fn("vcsAction")(function* (
    threadId: string,
    action: VcsAction,
    expected: Revision,
  ) {
    // `track` is the server's own step before an agent publishes; no reader sends it.
    if (action.kind === "track")
      return {
        status: "failed",
        problem: { kind: "unavailable", detail: "Source Control runs this step itself." },
      } satisfies VcsResult;
    // The checkout the reader saw, taken before bb is asked where the thread is now.
    const at = yield* reach(threadId);
    if (!at.ok) return { status: "failed", problem: at.problem } satisfies VcsResult;
    const { placement } = at;
    const current = yield* placements.resolve(threadId);
    if (current.state !== "checkout" || checkoutId(placement) !== checkoutId(current.placement))
      return {
        status: "failed",
        problem: { kind: "moved", detail: "Look at it again before writing to it." },
      } satisfies VcsResult;
    const result: VcsResult = yield* Effect.tryPromise({
      try: (signal) =>
        deps.host.vcsAction(
          placement.hostId,
          { path: placement.path, action, expected },
          { signal, timeoutMs: deps.actionDeadlineMs },
        ),
      catch: (error) => error,
    }).pipe(
      Effect.timeoutOrElse({
        duration: deps.actionDeadlineMs,
        orElse: () =>
          Effect.fail(
            new Error(
              `Timed out after ${Math.max(1, Math.round(deps.actionDeadlineMs / 1000))} s.`,
            ),
          ),
      }),
      Effect.map((answer) =>
        answer.status === "failed"
          ? { ...answer, problem: named(answer.problem, placement) }
          : answer,
      ),
      Effect.catch((error) =>
        Effect.succeed<VcsResult>({
          status: "failed",
          problem: {
            kind: "failed",
            site: placement.hostName,
            detail: `bb lost track of the write, so whether it ran is unknown: ${message(error)}`,
          },
        }),
      ),
    );
    // The checkout moved or was written: read it again either way.
    yield* deps.startRefresh(threadId);
    return result;
  });

  /** One read on the thread's checkout host, as `{ ok, value }` or the problem naming the host. */
  const hostRead = <T>(
    threadId: string,
    call: (
      placement: Placement,
      options: CallOptions,
    ) => Promise<{ ok: true; value: T } | { ok: false; error: HostFailure }>,
  ) =>
    Effect.gen(function* () {
      const at = yield* reach(threadId);
      if (!at.ok) return at as Read<T>;
      const { placement } = at;
      const answer = yield* callOnHost(
        placement,
        deps.hostDeadlineMs,
        placements.connected,
        (options) => call(placement, options),
      ).pipe(Effect.result);
      if (answer._tag === "Failure")
        return { ok: false, problem: answer.failure.problem } as Read<T>;
      return (
        answer.success.ok
          ? { ok: true, value: answer.success.value }
          : { ok: false, problem: failureProblem(placement, answer.success.error) }
      ) as Read<T>;
    });

  const patches = Effect.fn("patches")(function* (threadId: string, source: PatchSource) {
    return yield* hostRead<Patches>(threadId, (placement, options) =>
      deps.host.patches(
        placement.hostId,
        {
          path: placement.path,
          source,
        },
        options,
      ),
    );
  });

  /** The target's history under the thread's common base: immutable per base, read on request. */
  const baseHistory = Effect.fn("baseHistory")(function* (
    threadId: string,
    from: string,
    limit: number,
  ) {
    return yield* hostRead<BaseHistory>(threadId, (placement, options) =>
      deps.host.baseHistory(placement.hostId, { path: placement.path, from, limit }, options),
    );
  });

  return { act, patches, baseHistory };
}
