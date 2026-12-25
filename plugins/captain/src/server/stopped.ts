import type {
  BbPluginApi,
  MessageDispatchHookContext,
  MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import type { CommandDeps } from "./commands/deps.ts";
import { mapLimit, withDeadline } from "./deadline.ts";
import type { Blocker } from "./output.ts";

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
const LIST_WAIT_MS = 500;
/** bb asks this hook about one message at a time, for every thread it has. */
const HOOK_WAIT_MS = 3_000;
const READS_AT_ONCE = 8;
const RECHECK_MS = 30_000;

/** Statuses a stopped thread can have; bb records the stop before the turn has ended. */
const canBeStopped = (status: string) => status === "idle" || status === "stopping";

/** Whether the user stopped the thread and nothing has asked it for a turn since. Throws when unread. */
export function readStopped(bb: Sdk, threadId: string): Promise<boolean> {
  return withDeadline(async (signal) => {
    const [newest] = await bb.sdk.threads.events.list({
      threadId,
      types: ["client/turn/requested", "turn/started", "system/thread/interrupted"],
      order: "desc",
      limit: "1",
      signal,
    });
    return (
      newest?.type === "system/thread/interrupted" &&
      (newest.data as { reason?: unknown }).reason === "manual-stop"
    );
  }, READ_DEADLINE_MS);
}

type Read = { at: string; stopped?: boolean; done: Promise<boolean | undefined> };
/** Reads made, per bb connection and Captain, for the `updatedAt` every stop and turn moves. */
const known = new WeakMap<object, Map<string | null, Map<string, Read>>>();

function readsOf(bb: Sdk, captainId: string | null): Map<string, Read> {
  const captains = known.get(bb.sdk) ?? new Map<string | null, Map<string, Read>>();
  known.set(bb.sdk, captains);
  const reads = captains.get(captainId) ?? new Map<string, Read>();
  captains.set(captainId, reads);
  return reads;
}

/** `readStopped`, made once until the thread moves; a failed read is `undefined` and made again. */
export async function isStopped(bb: Sdk, thread: Stoppable): Promise<boolean | undefined> {
  if (!canBeStopped(thread.status)) return false;
  const reads = readsOf(bb, thread.parentThreadId);
  const at = `${thread.status}:${thread.updatedAt}`;
  const last = reads.get(thread.id);
  if (last?.at === at) return last.done;
  const read: Read = {
    at,
    done: readStopped(bb, thread.id).then(
      (stopped) => (read.stopped = stopped),
      () => {
        if (reads.get(thread.id) === read) reads.delete(thread.id);
        return undefined;
      },
    ),
  };
  reads.set(thread.id, read);
  return read.done;
}

/**
 * Mark each of a Captain's live threads the user stopped. Reads that outlast
 * `LIST_WAIT_MS` leave their threads unknown for this list and land for the
 * next one, so a slow thread holds up neither the crew nor the background check.
 */
export async function withStopped(
  bb: Sdk,
  captainId: string,
  threads: readonly Row[],
  signal?: AbortSignal,
): Promise<ListedThread[]> {
  const reads = readsOf(bb, captainId);
  const live = new Set(threads.map((thread) => thread.id));
  for (const id of reads.keys()) if (!live.has(id)) reads.delete(id);
  const answer = ({ id, status, updatedAt }: Row) => {
    if (!canBeStopped(status)) return false;
    const read = reads.get(id);
    return read?.at === `${status}:${updatedAt}` ? read.stopped : undefined;
  };
  const unread = threads.filter((thread) => answer(thread) === undefined);
  if (unread.length > 0)
    await withDeadline(
      () => mapLimit(unread, READS_AT_ONCE, (thread) => isStopped(bb, thread), signal),
      LIST_WAIT_MS,
      signal,
    ).catch(() => signal?.throwIfAborted());
  return threads.map((thread) => Object.assign({}, thread, { stopped: answer(thread) }));
}

const STOPPED_REASON = "the user stopped it, and only they can continue it";
const continueFix = (threadId: string) =>
  `leave it; when the user asked for it to go on: bb captain tell ${threadId} --continue`;

/** Why nothing may start a turn on this thread now, or null. Waits out a read the list did not. */
export async function stopBlocker(bb: Sdk, thread: ListedThread): Promise<Blocker | null> {
  const stopped = thread.stopped ?? (await isStopped(bb, thread));
  if (stopped === false) return null;
  return stopped
    ? { reason: STOPPED_REASON, fix: continueFix(thread.id) }
    : { reason: "could not read whether the user stopped it", fix: "run the command again" };
}

/** Opens every Continue message, which is how one is known: inline, queued or after a restart. */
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
  originPluginId === "captain" && text.includes(CONTINUE_TOKEN);

/** Whether this queued message is a Continue that will still be tried. */
export const isQueuedContinue = (row: QueuedMessage) =>
  row.state !== "failed_exhausted" &&
  row.content.some((block) => block.type === "text" && isContinue(row.originPluginId, block.text));

/**
 * Hold every message that would start a turn on a stopped crew thread, unless
 * one in it is the user's own or a Continue. An agent's message is refused with
 * the reason; everything else waits for the user, and so does any message
 * while the thread's events are unread.
 */
export async function holdStopped(
  deps: Pick<CommandDeps, "registry" | "now"> & { bb: Sdk },
  message: MessageDispatchHookContext,
): Promise<MessageDispatchHookDecision> {
  const { thread, queuedMessages: rows } = message;
  const continues =
    rows.length > 0
      ? rows.some((row) => fromUser(row) || isQueuedContinue(row))
      : fromUser(message) || isContinue(message.originPluginId, message.input.text);
  if (
    continues ||
    message.attempt !== "start-turn" ||
    deps.registry.get(thread.parentThreadId ?? "") === null
  )
    return { action: "proceed" };
  const stopped = await withDeadline(() => isStopped(deps.bb, thread), HOOK_WAIT_MS).catch(
    () => undefined,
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
}
