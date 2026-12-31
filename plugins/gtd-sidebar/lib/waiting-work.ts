/**
 * The work bb's own thread rows leave out: hidden workers, and turns bb's
 * concurrency limit holds in line. The sidebar and the server both read it here.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";

type Threads = BbPluginApi["sdk"]["threads"];
/** What the reads use, which the server's SDK and the browser's both have. */
export interface WaitingWorkSdk {
  threads: Pick<Threads, "list"> & { queue: Pick<Threads["queue"], "list"> };
}
type Workers = Awaited<ReturnType<Threads["list"]>>;
type QueueRows = Awaited<ReturnType<Threads["queue"]["list"]>>;

/** A "pending" thread never ran: whether it will is for its first message to say. */
const RUNNING = new Set(["starting", "active", "stopping"]);
/** Plugins whose workers run hidden under the thread that launched them. */
const WORKER_PLUGINS = ["review", "scott-engineering", "scott-advisor"];
const LIMIT_PLUGIN = "concurrency-limit";

/** bb's largest `threads.list` page; a short page ends the read. */
export const WORKER_PAGE_SIZE = 500;

/** Every hidden, unarchived thread one worker plugin started, read a page at a time. */
async function listWorkers(
  sdk: WaitingWorkSdk,
  originPluginId: string,
  signal: AbortSignal,
): Promise<Workers> {
  const workers: Workers[number][] = [];
  for (let offset = 0; ; offset += WORKER_PAGE_SIZE) {
    const page = await sdk.threads.list({
      originPluginId,
      includeHidden: true,
      archived: false,
      limit: WORKER_PAGE_SIZE,
      offset,
      signal,
    });
    signal.throwIfAborted();
    workers.push(...page.filter(({ visibility }) => visibility === "hidden"));
    if (page.length < WORKER_PAGE_SIZE) return workers;
  }
}

/** Every hidden worker in bb. */
export async function readWorkers(sdk: WaitingWorkSdk, signal: AbortSignal): Promise<Workers> {
  const lists = WORKER_PLUGINS.map((originPluginId) => listWorkers(sdk, originPluginId, signal));
  return (await Promise.all(lists)).flat();
}

/** A queued message that keeps a thread waiting. */
interface QueuedTurn {
  id: string;
  threadId: string;
  /** bb's reason, when its limit holds the message. */
  held?: string;
  /** The threads whose finished work it brings. */
  reports: readonly string[];
}

type QueueRow = QueueRows[number];

/** How the threads whose finished work a message brings ended. */
function outcomesOf({ systemNotice }: QueueRow) {
  const subject = systemNotice?.subject;
  return subject && "outcomes" in subject ? (subject.outcomes ?? []) : [];
}

/** The queued messages that keep a thread waiting: those the limit holds, and finished work on its way. */
export function queuedTurns(queue: QueueRows): QueuedTurn[] {
  return queue.flatMap((row) => {
    const { id, threadId, state, waitingOn, failureReason } = row;
    // A message that failed to go out keeps its wait, but bb no longer holds it.
    if (failureReason !== null) return [];
    if (waitingOn?.kind === "plugin")
      // One for later has the limit's reason from when it was made, and isn't in line yet.
      return waitingOn.pluginId === LIMIT_PLUGIN && state !== "scheduled"
        ? [{ id, threadId, held: waitingOn.reason, reports: [] }]
        : [];
    // bb gathers finished work for two seconds before it sends the news.
    if (waitingOn !== null && waitingOn.kind !== "time") return [];
    const reports = outcomesOf(row).flatMap((child) =>
      child.status === "completed" ? [child.threadId] : [],
    );
    return reports.length > 0 ? [{ id, threadId, reports }] : [];
  });
}

/** How long a message missing from bb's queue counts as still there. */
export const CLAIM_MS = 1_500;

/**
 * `queuedTurns`, over the moments bb's queue doesn't show one:
 *
 * - bb takes a message out while it starts the turn, and each time it asks the
 *   limit again, which is whenever any thread stops. A message that stays away
 *   was deleted, and one whose thread `started` a turn went with it.
 * - bb ends the turn of a worker that reports to its parent a moment before it
 *   queues the news.
 */
export function createTurnMemory() {
  /**
   * `goneAt` is when the message went missing, or -Infinity once a turn began:
   * the next read that misses it drops it. `isTaken` is one that turn took.
   */
  const known = new Map<string, { turn: QueuedTurn; goneAt?: number; isTaken?: boolean }>();
  let ran: ReadonlySet<string> = new Set();
  const newsOf = (worker: string) => `news:${worker}`;

  /**
   * The thread's turn began. It took what is missing, and the rest when it
   * `tookAll`; otherwise that waits behind the turn. Says whether anything waited.
   */
  const started = (threadId: string, tookAll = false): boolean => {
    const its = [...known.values()].filter(({ turn }) => turn.threadId === threadId);
    for (const entry of its) {
      entry.isTaken = tookAll || entry.goneAt !== undefined;
      entry.goneAt = -Infinity;
    }
    return its.length > 0;
  };

  const sawWorkers = (workers: Workers, now: number): void => {
    const running = workers.filter(({ status }) => RUNNING.has(status));
    for (const { id } of running) started(id);
    for (const { id, status, parentThreadId, parentNotifications } of workers) {
      const isDone = ran.has(id) && status === "idle";
      if (!isDone || !parentThreadId || parentNotifications !== "auto") continue;
      const turn = { id: newsOf(id), threadId: parentThreadId, reports: [id] };
      known.set(turn.id, { turn, goneAt: now });
    }
    ran = new Set(running.map(({ id }) => id));
  };

  /** True asks for another read of the queue, to settle whether what is missing still comes. */
  const sawQueue = (queue: QueueRows, now: number): boolean => {
    for (const row of queue) {
      known.delete(row.id);
      for (const { threadId } of outcomesOf(row)) known.delete(newsOf(threadId));
    }
    for (const [id, entry] of known) {
      entry.goneAt ??= now;
      if (now - entry.goneAt >= CLAIM_MS) known.delete(id);
    }
    const isUnsure = known.size > 0;
    for (const turn of queuedTurns(queue)) known.set(turn.id, { turn });
    return isUnsure;
  };

  const turns = (): QueuedTurn[] =>
    [...known.values()].flatMap(({ turn, isTaken }) => (isTaken ? [] : [turn]));
  return { sawWorkers, sawQueue, started, turns };
}

/** What a thread waits for that bb's own row doesn't show. */
export interface WaitingWork {
  /** Hidden workers at work for it, or whose finished work is on its way to it. */
  workers: number;
  /** bb's reason, when its limit holds the thread's next turn or that of a worker. */
  held?: string;
}

const byId = (a: { id: string }, b: { id: string }) => (a.id < b.id ? -1 : 1);

/**
 * The waiting work of each thread that has some, in one order whatever order bb
 * answers in. Reviewers and advisors are children of the thread they work for,
 * while Arena workers only follow its lifecycle.
 */
export function waitingWork(
  workers: Workers,
  turns: readonly QueuedTurn[],
): Map<string, WaitingWork> {
  const heldBy = new Map<string, string>();
  const reporting = new Set<string>();
  for (const { threadId, held, reports } of [...turns].sort(byId)) {
    if (held !== undefined && !heldBy.has(threadId)) heldBy.set(threadId, held);
    for (const worker of reports) reporting.add(worker);
  }
  const hidden = new Map(workers.map((worker) => [worker.id, worker]));
  const work = new Map<string, WaitingWork>();
  const add = (threadId: string, workers: number, held: string | undefined) => {
    const its = work.get(threadId);
    const reason = its?.held ?? held;
    work.set(threadId, {
      workers: (its?.workers ?? 0) + workers,
      ...(reason === undefined ? {} : { held: reason }),
    });
  };
  for (const [threadId, held] of heldBy) if (!hidden.has(threadId)) add(threadId, 0, held);
  for (const worker of [...hidden.values()].sort(byId)) {
    const owner = worker.parentThreadId ?? worker.lifecycleOwnerThreadId;
    if (!owner) continue;
    const held = heldBy.get(worker.id);
    if (RUNNING.has(worker.status) || reporting.has(worker.id)) add(owner, 1, undefined);
    else if (held !== undefined) add(owner, 0, held);
  }
  return new Map([...work].sort(([a], [b]) => (a < b ? -1 : 1)));
}
