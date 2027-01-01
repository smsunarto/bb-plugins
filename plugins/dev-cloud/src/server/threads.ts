import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { Effect, Schema } from "effect";
import type { View } from "../shared/contract.ts";

const TIMEOUT_MS = 10_000;
const PAGE = 500;
/**
 * A thread in any other status is running: a turn that waits for an approval or
 * an answer is `active`. A status that bb adds later counts as running too.
 * `pending` has not begun: its first message is scheduled or held back.
 */
const AT_REST: ReadonlySet<string> = new Set(["pending", "idle", "error"]);

export class BbFailed extends Schema.TaggedError<BbFailed>()("BbFailed", {
  message: Schema.String,
}) {}

/** One call to bb, which fails rather than hangs. */
export const ask = <A>(call: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      new BbFailed({ message: cause instanceof Error ? cause.message : String(cause) }),
  }).pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT_MS,
      orElse: () =>
        Effect.fail(new BbFailed({ message: `bb didn’t answer in ${TIMEOUT_MS / 1000} seconds` })),
    }),
  );

export interface ThreadUse {
  readonly use: Exclude<View["use"], "unread" | null>;
  /** When a thread that is still listed last came to rest. */
  readonly restedAt: number;
}

/** What bb's threads do on one machine, hidden ones included. */
export const readThreads = Effect.fnUntraced(function* (
  { threads }: Pick<BbPluginApi["sdk"], "threads">,
  hostId: string,
): Effect.fn.Return<ThreadUse, BbFailed> {
  let isRunning = false;
  let hasBackground = false;
  let restedAt = 0;
  for (let offset = 0; ; offset += PAGE) {
    const page = yield* ask((signal) =>
      threads.list({ hostId, archived: false, includeHidden: true, limit: PAGE, offset, signal }),
    );
    for (const { status, statusChangedAt, hasPendingInteraction, activity } of page) {
      isRunning ||= !AT_REST.has(status) || hasPendingInteraction;
      hasBackground ||=
        activity.activeBackgroundCommandCount +
          activity.activeBackgroundAgentCount +
          activity.activeWorkflowCount >
        0;
      restedAt = Math.max(restedAt, statusChangedAt);
    }
    if (page.length < PAGE) break;
  }
  // A thread that starts has no environment yet, so only this list has it. It comes
  // last, to also have one that started while the pages above were read. One without
  // a machine may be about to get this one.
  const running = yield* ask((signal) => threads.listRunning({ signal }));
  isRunning ||= running.some((thread) => (thread.hostId ?? hostId) === hostId);
  return { use: isRunning ? "threads" : hasBackground ? "background" : "idle", restedAt };
});
