import { call, within, type Work } from "./effects.ts";
import { Effect, Fiber, Option } from "effect";
import type {
  BbPluginApi,
  MessageDispatchHookContext,
  MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import type { CommandDeps } from "./commands/deps.ts";

/**
 * Crew the user stopped stays stopped until the user continues it. bb's event
 * log says so: a thread's newest turn event is its interruption by hand. No
 * other reason counts, so a restarted server or a crashed provider reads as
 * it always did. Nothing is stored here, so there is nothing to drift.
 */

type Sdk = Pick<BbPluginApi, "sdk">;
type Row = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];
/**
 * A listed thread, and whether the user stopped it. `undefined` is not known:
 * its events were not read, so nothing may start a turn on it.
 */
export type ListedThread = Row & { stopped?: boolean };
type Stoppable = Pick<Row, "id" | "status" | "updatedAt" | "parentThreadId">;

const READ_DEADLINE_MS = 10_000;
/** What a crew list and bb's hook, which it asks one message at a time, wait for their reads. */
const WAIT_MS = 500;
const RECHECK_MS = 30_000;

/** Whether the user stopped the thread and nothing has asked it for a turn since. Fails when unread. */
export const readStopped = (bb: Sdk, threadId: string): Work<boolean> =>
  call((signal) =>
    bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested", "turn/started", "system/thread/interrupted"],
      order: "desc",
      limit: "1",
      signal,
    }),
  ).pipe(
    within(READ_DEADLINE_MS),
    Effect.map(
      ([newest]) =>
        newest?.type === "system/thread/interrupted" &&
        (newest.data as { reason?: unknown }).reason === "manual-stop",
    ),
  );

type Read = {
  captainId: string | null;
  at: string;
  stopped?: boolean;
  /** Absent when there is nothing to read. */
  fiber?: Fiber.Fiber<boolean | undefined>;
};
/** Reads made, per bb connection and thread, for the `updatedAt` every stop and turn moves. */
const known = new WeakMap<object, Map<string, Read>>();

function readsOf(bb: Sdk): Map<string, Read> {
  const reads = known.get(bb.sdk) ?? new Map<string, Read>();
  known.set(bb.sdk, reads);
  return reads;
}

/**
 * The thread's read, started unless one was since it last moved. It runs in a
 * fiber of its own, so a list that stops waiting leaves it to land for the next.
 */
const readOf = Effect.fnUntraced(function* (bb: Sdk, thread: Stoppable) {
  const captainId = thread.parentThreadId;
  const at = `${thread.status}:${thread.updatedAt}`;
  // bb records a stop before the turn has ended; no other status can be a stopped thread's.
  if (thread.status !== "idle" && thread.status !== "stopping")
    return { captainId, at, stopped: false } satisfies Read;
  const reads = readsOf(bb);
  const last = reads.get(thread.id);
  if (last?.at === at) return last;
  const read: Read = { captainId, at };
  reads.set(thread.id, read);
  read.fiber = yield* Effect.forkDetach(
    readStopped(bb, thread.id).pipe(
      Effect.match({
        onSuccess: (stopped) => (read.stopped = stopped),
        onFailure: () => {
          if (reads.get(thread.id) === read) reads.delete(thread.id);
          return undefined;
        },
      }),
    ),
    { startImmediately: true },
  );
  return read;
});

const landed = (read: Read): Effect.Effect<boolean | undefined> =>
  read.fiber ? Fiber.join(read.fiber) : Effect.succeed(read.stopped);

/** `readStopped`, made once until the thread moves; a failed read is `undefined` and made again. */
export const isStopped = (bb: Sdk, thread: Stoppable): Effect.Effect<boolean | undefined> =>
  Effect.flatMap(readOf(bb, thread), landed);

/**
 * Mark each of a Captain's live threads the user stopped. Reads that outlast
 * `WAIT_MS` leave their threads unknown for this list and land for the next
 * one, so a slow thread holds up neither the crew nor the background check.
 */
export const withStopped = Effect.fnUntraced(function* (
  bb: Sdk,
  captainId: string,
  threads: readonly Row[],
) {
  const reads = readsOf(bb);
  const live = new Set(threads.map((thread) => thread.id));
  for (const [id, read] of reads)
    if (read.captainId === captainId && !live.has(id)) reads.delete(id);
  const crew = yield* Effect.forEach(threads, (thread) =>
    Effect.map(readOf(bb, thread), (read) => ({ thread, read })),
  );
  yield* Effect.forEach(crew, ({ read }) => landed(read), { concurrency: "unbounded" }).pipe(
    Effect.timeoutOption(WAIT_MS),
  );
  return crew.map(({ thread, read }): ListedThread =>
    Object.assign({}, thread, { stopped: read.stopped }),
  );
});

const STOPPED_REASON = "the user stopped it, and only they can continue it";
const continueFix = (threadId: string) =>
  `leave it; when the user asked for it to go on: bb captain tell ${threadId} --continue`;

/** Why nothing may start a turn on this thread now, or null. Waits out a read the list did not. */
export const stopBlocker = Effect.fnUntraced(function* (bb: Sdk, thread: ListedThread) {
  const stopped = thread.stopped ?? (yield* isStopped(bb, thread));
  if (stopped === false) return null;
  return stopped
    ? { reason: STOPPED_REASON, fix: continueFix(thread.id) }
    : { reason: "could not read whether the user stopped it", fix: "run the command again" };
});

/** Opens every Continue, which is how one is known: inline, queued or after a restart. */
export const CONTINUE_TOKEN = "[captain] continue ·";

type QueuedMessage = MessageDispatchHookContext["queuedMessages"][number];
type Author = Pick<
  MessageDispatchHookContext,
  "initiator" | "senderThreadId" | "origin" | "originPluginId"
> & { payload?: QueuedMessage["payload"] };

/** A message a person typed, in bb or its CLI: no thread, plugin, script or automatic retry sent it. */
const fromUser = (message: Author) =>
  message.initiator === "user" &&
  message.senderThreadId === null &&
  message.originPluginId === null &&
  (message.origin === null || message.origin === "app" || message.origin === "cli") &&
  message.payload?.kind !== "retry";

const isContinue = (originPluginId: string | null, text: string) =>
  originPluginId === "captain" && text.startsWith(CONTINUE_TOKEN);

/** Whether this queued message is a Continue that will still be tried, and no automatic retry. */
export const isQueuedContinue = ({ state, payload, originPluginId, content }: QueuedMessage) =>
  state !== "failed_exhausted" &&
  payload.kind !== "retry" &&
  content[0]?.type === "text" &&
  isContinue(originPluginId, content[0].text);

/**
 * Hold every message that would start a turn on a stopped crew thread, unless
 * one in it is the user's own or a Continue. An agent's message is refused with
 * the reason; everything else waits for the user, and so does any message
 * while the thread's events are unread.
 */
export const holdStopped = Effect.fnUntraced(function* (
  deps: Pick<CommandDeps, "registry" | "now"> & { bb: Sdk },
  message: MessageDispatchHookContext,
): Effect.fn.Return<MessageDispatchHookDecision> {
  const { thread, queuedMessages: rows } = message;
  const continues =
    rows.length > 0
      ? rows.some((row) => fromUser(row) || isQueuedContinue(row))
      : fromUser(message) || isContinue(message.originPluginId, message.input.text);
  if (
    continues ||
    message.attempt !== "start-turn" ||
    deps.registry.get(thread.parentThreadId) === null
  )
    return { action: "proceed" };
  const stopped = Option.getOrUndefined(
    yield* isStopped(deps.bb, thread).pipe(Effect.timeoutOption(WAIT_MS)),
  );
  if (stopped === false) return { action: "proceed" };
  if (stopped && rows.length === 0 && message.initiator === "agent")
    return {
      action: "reject",
      message: `${thread.id} was not told: ${STOPPED_REASON}. ${continueFix(thread.id)}`,
    };
  return {
    action: "wait",
    reason: stopped ? "Stopped by the user" : "Checking whether the user stopped this thread",
    recheckAt: deps.now() + RECHECK_MS,
  };
});
