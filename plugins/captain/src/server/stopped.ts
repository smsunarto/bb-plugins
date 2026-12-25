import type {
  BbPluginApi,
  MessageDispatchHookContext,
  MessageDispatchHookDecision,
} from "@get-bb/plugin-sdk";
import type { CommandDeps } from "./commands/deps.ts";
import { mapLimit, withDeadline } from "./deadline.ts";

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

const READ_DEADLINE_MS = 3_000;
const LIST_WAIT_MS = 500;
const READS_AT_ONCE = 32;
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

type Read = { at: string; stopped: Promise<boolean | undefined> };
/** Reads made, per bb connection and thread, for the `updatedAt` every stop and turn moves. */
const known = new WeakMap<object, Map<string, Read>>();

/**
 * Mark each thread the user stopped. Reads that outlast `LIST_WAIT_MS` leave
 * their threads unknown for this list and land for the next one, so a slow
 * thread holds up neither the crew nor the background check.
 */
export async function withStopped(
  bb: Sdk,
  threads: readonly Row[],
  signal?: AbortSignal,
): Promise<ListedThread[]> {
  const cache = known.get(bb.sdk) ?? new Map<string, Read>();
  known.set(bb.sdk, cache);
  const wait = AbortSignal.timeout(LIST_WAIT_MS);
  const over = new Promise<undefined>((resolve) => {
    wait.addEventListener("abort", () => resolve(undefined), { once: true });
  });
  const stopped = await mapLimit(threads, READS_AT_ONCE, async (thread) => {
    if (!canBeStopped(thread.status)) return false;
    const at = `${thread.status}:${thread.updatedAt}`;
    let read = cache.get(thread.id);
    if (read?.at !== at) {
      if (wait.aborted || signal?.aborted) return undefined;
      const started: Read = {
        at,
        stopped: readStopped(bb, thread.id).catch(() => {
          if (cache.get(thread.id) === started) cache.delete(thread.id);
          return undefined;
        }),
      };
      cache.set(thread.id, (read = started));
    }
    return Promise.race([read.stopped, over]);
  });
  return threads.map((thread, index) => Object.assign({}, thread, { stopped: stopped[index] }));
}

export const STOPPED_REASON = "the user stopped it, and only they can continue it";
export const continueFix = (threadId: string) =>
  `leave it; when the user asked for it to go on: bb captain tell ${threadId} --continue`;

/**
 * Hold every message that would start a turn on a stopped crew thread, unless
 * the user sent it or it continues the thread (`continuing`). An agent's or a
 * plugin's message is refused with the reason; bb's own notices and rows
 * already queued wait. An unread thread waits too, and is asked about again.
 */
export async function holdStopped(
  deps: Pick<CommandDeps, "registry" | "continuing" | "now"> & { bb: Sdk },
  message: MessageDispatchHookContext,
): Promise<MessageDispatchHookDecision> {
  const { thread, initiator } = message;
  const fromUser = initiator === "mixed" || (initiator === "user" && message.origin !== "plugin");
  if (
    fromUser ||
    message.attempt !== "start-turn" ||
    !canBeStopped(thread.status) ||
    thread.parentThreadId === null ||
    deps.registry.get(thread.parentThreadId) === null ||
    deps.continuing.has(thread.id)
  )
    return { action: "proceed" };
  const wait = (reason: string) =>
    ({ action: "wait", reason, recheckAt: deps.now() + RECHECK_MS }) as const;
  try {
    if (!(await readStopped(deps.bb, thread.id))) return { action: "proceed" };
  } catch {
    return wait("Checking whether the user stopped this thread");
  }
  return initiator === "system" || message.queuedMessages.length > 0
    ? wait("Stopped by the user")
    : {
        action: "reject",
        message: `${thread.id} was not told: ${STOPPED_REASON}. ${continueFix(thread.id)}`,
      };
}
