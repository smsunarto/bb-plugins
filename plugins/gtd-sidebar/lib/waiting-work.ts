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

const RUNNING = new Set(["pending", "starting", "active", "stopping"]);
/** Plugins whose workers run hidden under the thread that launched them. */
const WORKER_PLUGINS = ["review", "scott-engineering", "scott-advisor"];
const LIMIT_PLUGIN = "concurrency-limit";

/** bb's largest `threads.list` page; a short page ends the read. */
export const WORKER_PAGE_SIZE = 500;

/** Every unarchived thread one worker plugin started, read a page at a time. */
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
    workers.push(...page);
    if (page.length < WORKER_PAGE_SIZE || signal.aborted) return workers;
  }
}

/**
 * Every worker, and then every queued message in bb. bb ends a worker's turn
 * before it queues the news, so this order misses the least between the two.
 */
export async function readWork(sdk: WaitingWorkSdk, signal: AbortSignal) {
  const workers = await Promise.all(
    WORKER_PLUGINS.map((originPluginId) => listWorkers(sdk, originPluginId, signal)),
  );
  return { workers: workers.flat(), queue: await sdk.threads.queue.list({ signal }) };
}
type Work = Awaited<ReturnType<typeof readWork>>;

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
    const { id, threadId, waitingOn, failureReason } = row;
    // A message that failed to go out keeps its wait, but bb no longer holds it.
    if (failureReason !== null) return [];
    if (waitingOn?.kind === "plugin")
      return waitingOn.pluginId === LIMIT_PLUGIN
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
  /** `goneAt` is when the message went missing, or -Infinity once its turn began. */
  const known = new Map<string, { turn: QueuedTurn; goneAt?: number }>();
  const ran = new Set<string>();
  const newsOf = (worker: string) => `news:${worker}`;

  /** The thread's turn began, and takes what waited for it. Says whether anything did. */
  const started = (threadId: string): boolean => {
    const its = [...known.values()].filter(({ turn }) => turn.threadId === threadId);
    for (const entry of its) entry.goneAt = -Infinity;
    return its.length > 0;
  };
  const turns = (): QueuedTurn[] =>
    [...known.values()].flatMap(({ turn, goneAt }) => (goneAt === -Infinity ? [] : [turn]));

  const readWorkers = (workers: Workers, now: number) => {
    for (const { id, status, parentThreadId, parentNotifications } of workers) {
      if (RUNNING.has(status)) {
        ran.add(id);
        if (status !== "pending") started(id);
        continue;
      }
      const isDone = ran.delete(id) && status === "idle";
      if (isDone && parentThreadId && parentNotifications === "auto") {
        const turn = { id: newsOf(id), threadId: parentThreadId, reports: [id] };
        known.set(turn.id, { turn, goneAt: now });
      }
    }
  };

  /** `unsure` asks for another read, to settle whether what is missing still comes. */
  const read = ({ workers, queue }: Work, now: number) => {
    readWorkers(workers, now);
    for (const row of queue) {
      known.delete(row.id);
      for (const { threadId } of outcomesOf(row)) known.delete(newsOf(threadId));
    }
    for (const [id, entry] of known) {
      entry.goneAt ??= now;
      if (now - entry.goneAt >= CLAIM_MS) known.delete(id);
    }
    const unsure = known.size > 0;
    for (const turn of queuedTurns(queue)) known.set(turn.id, { turn });
    return { turns: turns(), unsure };
  };
  return { read, started, turns };
}

/** What a thread waits for that bb's own row doesn't show. */
export interface WaitingWork {
  /** Hidden workers at work for it, or whose finished work is on its way to it. */
  workers: number;
  /** bb's reason, when its limit holds the thread's next turn or that of a worker. */
  held?: string;
}

/**
 * The waiting work of each thread that has some. Reviewers and advisors are
 * children of the thread they work for, while Arena workers only follow its lifecycle.
 */
export function waitingWork(
  workers: Workers,
  turns: readonly QueuedTurn[],
): Map<string, WaitingWork> {
  const work = new Map<string, WaitingWork>();
  const reporting = new Set<string>();
  for (const { threadId, held, reports } of turns) {
    if (held !== undefined && !work.has(threadId)) work.set(threadId, { workers: 0, held });
    for (const worker of reports) reporting.add(worker);
  }
  const heldTurns = new Map(work);
  for (const worker of new Map(workers.map((worker) => [worker.id, worker])).values()) {
    const owner = worker.parentThreadId ?? worker.lifecycleOwnerThreadId;
    if (!owner || worker.visibility !== "hidden") continue;
    const held = heldTurns.get(worker.id)?.held;
    // A worker whose first turn is held is "pending", as one about to start is.
    const isRunning =
      RUNNING.has(worker.status) && (worker.status !== "pending" || held === undefined);
    const its = work.get(owner) ?? { workers: 0 };
    if (isRunning || reporting.has(worker.id))
      work.set(owner, { ...its, workers: its.workers + 1 });
    else if (held !== undefined) work.set(owner, { held, ...its });
  }
  return work;
}
