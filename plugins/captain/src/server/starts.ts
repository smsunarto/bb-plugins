import type { CommandDeps } from "./commands/deps.ts";
import {
  listChildren,
  listCrewMetadata,
  recordDispatched,
  steer,
  type CrewMetadata,
  type CrewThread,
  type ListedThread,
} from "./crew.ts";
import { errorMessage, httpStatus, withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import type { Captain } from "./registry.ts";
import { ROLE_SPECS, type Role } from "./roles.ts";
import { attachReviewer } from "./rounds.ts";
import { servedCrewContract } from "./served.ts";
import { NOTICE } from "./store.ts";
import type { CrewStart } from "./store/starts.ts";
import type { Round } from "./store/rounds.ts";
import type { TasksTask } from "./tasks-client.ts";

/**
 * From asking bb for a crew thread to Captain's record of it. bb takes no
 * request id and does not stop when the caller leaves, so a thread can appear
 * after Captain gave up on the answer. Each request is therefore a `crew_starts`
 * row first, and the thread carries the row's id. The row goes when the thread
 * is recorded, when bb says no, or `START_EXPIRY_MS` after the request. Until
 * then dispatch starts no other thread for that task and role.
 */

const SPAWN_THREAD_DEADLINE_MS = 30_000;
/** Far past bb's own 75 s wait for an answer, and what its server may still do after that. */
export const START_EXPIRY_MS = 10 * 60_000;
const WAKE_DEADLINE_MS = 10_000;

type StartDeps = Pick<
  CommandDeps,
  "bb" | "store" | "issues" | "now" | "taskGuard" | "wakeCheck" | "spawnDeadlineMs"
>;
type Spawned = Pick<CrewThread["thread"], "id" | "projectId" | "createdAt">;
/** The stamp of a thread Captain asks for itself, naming its start. */
type OwnMetadata = CrewMetadata & { start: string };

/** bb was asked for a crew thread and has not said whether there is one. */
export class StartPendingError extends Error {
  constructor(reason: string) {
    super(`bb has not confirmed the thread (${reason})`);
    this.name = "StartPendingError";
  }
}

const isOpen = (start: CrewStart, now: number) =>
  start.failure === null && now - start.startedAt < START_EXPIRY_MS;

const startsFor = (
  store: Pick<StartDeps["store"], "crewStarts">,
  captainId: string,
  taskId: string,
  role: Role,
) => store.crewStarts(captainId).filter((s) => s.taskId === taskId && s.role === role);

/** Throw while bb may still create a thread that was asked for on this task and role. */
export function checkNoOpenStart(
  deps: Pick<StartDeps, "store" | "now">,
  captainId: string,
  taskId: string,
  role: Role,
): void {
  const now = deps.now();
  const open = startsFor(deps.store, captainId, taskId, role).find((s) => isOpen(s, now));
  if (open) throw new StartPendingError(`asked ${Math.round((now - open.startedAt) / 1000)}s ago`);
}

/**
 * Whether bb answered the request, so nothing more comes of it. Every other
 * fault (a timeout, a cut connection, an unreadable reply) leaves that open.
 */
const isAnswer = (error: unknown) => httpStatus(error) !== null;

/** The thread a start made, among the Captain's live or archived children. */
async function findStarted(
  bb: StartDeps["bb"],
  captainId: string,
  startId: string,
  archived: boolean,
  signal?: AbortSignal,
): Promise<{ thread: Spawned; meta: CrewMetadata } | null> {
  const threads = await listChildren(bb, captainId, archived, signal);
  const ids = threads.map((thread) => thread.id);
  const metadata = await listCrewMetadata(bb, captainId, ids, signal);
  for (const thread of threads) {
    const meta = metadata.get(thread.id);
    if (meta?.start === startId) return { thread, meta };
  }
  return null;
}

/**
 * Ask bb for a crew thread and record it. Throws bb's refusal, or
 * `StartPendingError` when bb gave no answer and no thread is there yet: the
 * answer, should it still come, and the background check then finish the start.
 */
export async function startThread(
  deps: StartDeps,
  meta: OwnMetadata,
  { ruleId, round }: { ruleId: number; round: Round | null },
  signal: AbortSignal | undefined,
  request: () => Promise<Spawned>,
): Promise<Spawned> {
  const { store } = deps;
  const { start: id, captainId, taskId, taskKey, role, restarts = null } = meta;
  const startedAt = deps.now();
  signal?.throwIfAborted();
  store.transaction(() => {
    for (const old of startsFor(store, captainId, taskId, role))
      if (!isOpen(old, startedAt)) store.settleStart(old.id);
    store.openStart({ id, captainId, taskId, taskKey, role, startedAt, ruleId, round, restarts });
  });
  // bb's own answer, told apart from Captain giving up on it.
  let refusal: unknown;
  const asked = (async () => {
    try {
      return await request();
    } catch (error) {
      if (isAnswer(error)) refusal = error;
      throw error;
    }
  })();
  let thread: Spawned;
  let answered = true;
  try {
    thread = await withDeadline(
      () => asked,
      deps.spawnDeadlineMs ?? SPAWN_THREAD_DEADLINE_MS,
      signal,
    );
  } catch (error) {
    // An aborted caller writes nothing more: the next pass finds the thread by its open start.
    signal?.throwIfAborted();
    if (refusal === undefined || refusal !== error) void settleLate(deps, meta, asked);
    thread = await lookForStarted(deps, meta, error, refusal === error, signal);
    answered = false;
  }
  signal?.throwIfAborted();
  recordCrew(deps, thread, meta, answered);
  return thread;
}

/** After a spawn that threw: the thread, when bb made it all the same, else why there is none. */
async function lookForStarted(
  deps: StartDeps,
  meta: OwnMetadata,
  error: unknown,
  refused: boolean,
  signal?: AbortSignal,
): Promise<Spawned> {
  // An answer of 500 and up does not say how far the server got.
  const settled = refused && (httpStatus(error) ?? 0) < 500;
  const made = settled
    ? null
    : await findStarted(deps.bb, meta.captainId, meta.start, false, signal).catch(() => undefined);
  if (made) return made.thread;
  if (refused && made === null) {
    deps.store.settleStart(meta.start);
    throw error;
  }
  deps.wakeCheck();
  throw new StartPendingError(errorMessage(error));
}

/** Take in bb's answer to a start Captain no longer waits for, once no dispatch is on the task. */
async function settleLate(
  deps: StartDeps,
  meta: OwnMetadata,
  asked: Promise<Spawned>,
): Promise<void> {
  try {
    const settle = await asked.then(
      (thread) => () => void recordCrew(deps, thread, meta, true),
      (error: unknown) =>
        isAnswer(error) ? () => deps.store.failStart(meta.start, errorMessage(error)) : null,
    );
    if (settle === null) return;
    await deps.taskGuard(meta.taskId, async () => settle());
    deps.wakeCheck();
  } catch {
    // The plugin reloaded meanwhile and its database is closed: the next background check settles it.
  }
}

const presetOf = (role: Role, rung: number | null) =>
  rung === null ? ROLE_SPECS[role].label : rungPresetName(role, rung);

/** Record one thread's binding to its task in Captain's `issue_threads`. */
export function bindCrewIssue(
  deps: Pick<StartDeps, "issues" | "now">,
  input: {
    bbProjectId?: string;
    captainId: string;
    role: Role;
    rung: number | null;
    threadId: string;
    task: Pick<TasksTask, "id" | "key">;
  },
): number {
  const now = deps.now();
  const { task, ...binding } = input;
  deps.issues.bind({
    ...binding,
    taskId: task.id,
    taskKey: task.key,
    presetName: presetOf(input.role, input.rung),
    liveStatus: null,
    source: "dispatch",
    attachedAt: now,
    updatedAt: now,
  });
  return now;
}

/** Whether Captain itself asked bb for this thread: by its role row, else by an open start. */
export function isOwnStart(
  store: Pick<StartDeps["store"], "crewRole" | "crewStarts">,
  threadId: string,
  meta: CrewMetadata,
): boolean {
  const recorded = store.crewRole(threadId);
  if (recorded !== null) return recorded.captainId === meta.captainId;
  return startsFor(store, meta.captainId, meta.taskId, meta.role).some((s) => s.id === meta.start);
}

/**
 * Record a crew thread that runs: its role and rung, its binding to the task,
 * the task's owner and its review round, and settle its start. Makes no call,
 * so it holds whatever Linear answers next. Safe to repeat: what is recorded
 * stays, so a task released since stays released. True on the first.
 * `answered` is bb's own word that the thread's session is built with its role
 * contract. Otherwise only a served one counts, or its first tell carries it.
 */
export function recordCrew(
  deps: Pick<StartDeps, "store" | "issues" | "now">,
  thread: Spawned,
  meta: CrewMetadata,
  answered = false,
): boolean {
  const { store } = deps;
  const { captainId, role } = meta;
  return store.transaction(() => {
    const start = store.crewStarts(captainId).find((s) => s.id === meta.start);
    const ruleId = start?.ruleId ?? store.latestRuleId(captainId);
    const isNew = store.backfillCrewRole({
      threadId: thread.id,
      captainId,
      role,
      reportDueSince: thread.createdAt,
      contractSent: answered || servedCrewContract(store, thread.id, captainId, role),
      rung: meta.rung,
      baseBranch: meta.baseBranch,
      attachedAt: null,
    });
    if (isNew) store.markRulesSeen(thread.id, ruleId);
    const task = { id: meta.taskId, key: meta.taskKey };
    if (!store.issueThreadsOf([thread.id]).some((bound) => bound.taskId === task.id)) {
      const rung = store.crewRole(thread.id)?.rung ?? meta.rung;
      const { projectId: bbProjectId, id: threadId } = thread;
      bindCrewIssue(deps, { bbProjectId, captainId, role, rung, threadId, task });
      recordDispatched(deps, { threadId: captainId }, task);
    }
    if (start) {
      // A round that moved on while bb was slow has another reviewer.
      const version = store.reviewRound(captainId, task.id)?.version ?? 0;
      if (start.round?.version === version) attachReviewer(deps, start.round, thread.id);
      store.settleStart(start.id);
    }
    return isNew;
  });
}

/**
 * The background check's part. Records each thread an open start made, and
 * wakes the Captain once for a start that made none. Reads bb only, so a
 * Linear outage does not hold it back.
 */
export async function settleStarts(
  deps: StartDeps & Pick<CommandDeps, "files">,
  captain: Captain,
  threads: readonly ListedThread[],
  metaByThread: ReadonlyMap<string, CrewMetadata>,
  signal: AbortSignal,
): Promise<void> {
  const { store, bb } = deps;
  const { threadId: captainId } = captain;
  for (const start of store.crewStarts(captainId)) {
    signal.throwIfAborted();
    if (deps.taskGuard.busy(start.taskId)) continue;
    const thread = threads.find(({ id }) => metaByThread.get(id)?.start === start.id);
    const meta = thread && metaByThread.get(thread.id);
    if (!meta && isOpen(start, deps.now())) continue;
    await deps
      .taskGuard(start.taskId, async () => {
        // This pass's list may be older than the thread, or its metadata unread.
        const live =
          thread && meta
            ? { thread, meta }
            : await findStarted(bb, captainId, start.id, false, signal);
        if (live) return void recordCrew(deps, live.thread, live.meta);
        const archived = await findStarted(bb, captainId, start.id, true, signal);
        // A fallback starts its thread again itself.
        if (!archived && start.restarts === null) await wakeForLostStart(deps, start, signal);
        store.settleStart(start.id);
      })
      .catch((error: unknown) => {
        signal.throwIfAborted();
        bb.log.warn(
          `start ${start.id} (${start.taskKey}) not settled, next pass retries: ${errorMessage(error)}`,
        );
      });
  }
}

async function wakeForLostStart(
  deps: StartDeps & Pick<CommandDeps, "files">,
  start: CrewStart,
  signal: AbortSignal,
): Promise<void> {
  const key = NOTICE.startLost(start.id);
  // Claimed first, as every wake is: a pass cut off after the send must not send it twice.
  if (!deps.store.claimNotice(key, deps.now())) return;
  const text = deps.files.read("start-lost", {
    role: ROLE_SPECS[start.role].label,
    task: start.taskKey,
    reason: start.failure ?? `bb had not created it ${START_EXPIRY_MS / 60_000} minutes later`,
  });
  try {
    await withDeadline(() => steer(deps.bb, start.captainId, text, null), WAKE_DEADLINE_MS, signal);
  } catch (error) {
    deps.store.releaseNotice(key, deps.now());
    throw error;
  }
}
