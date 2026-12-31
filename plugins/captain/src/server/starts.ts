import type { CommandDeps } from "./commands/deps.ts";
import {
  listChildren,
  listCrewMetadata,
  memoOnce,
  recordDispatched,
  steer,
  type CrewMetadata,
  type ListedThread,
} from "./crew.ts";
import { errorMessage, httpStatus } from "../core/errors.ts";
import { withDeadline } from "./deadline.ts";
import { rungPresetName } from "./ladder.ts";
import { ROLE_SPECS, type Role } from "../core/roles.ts";
import { attachReviewer, type SaveDeps } from "./rounds.ts";
import { servedCrewContract } from "./served.ts";
import { NOTICE } from "./store.ts";
import { START_EXPIRY_MS, type CrewStart } from "./store/starts.ts";
import type { TasksTask } from "./tasks-client.ts";

/**
 * From asking bb for a crew thread to Captain's record of it. bb takes no
 * request id and does not stop when the caller leaves, so a thread can appear
 * after Captain gave up on the answer. Each request is therefore a `crew_starts`
 * row first, and the thread carries the row's id. While the row is there,
 * dispatch starts no other thread for that task and role. `settle` ends it.
 */

const SPAWN_THREAD_DEADLINE_MS = 30_000;
const WAKE_DEADLINE_MS = 10_000;

type StartDeps = SaveDeps & Pick<CommandDeps, "issues" | "files" | "taskGuard" | "spawnDeadlineMs">;
type Spawned = Pick<ListedThread, "id" | "projectId" | "createdAt">;
type Listing = () => Promise<ListedThread[]>;

/** bb was asked for a crew thread and has not said whether there is one. */
export class StartPendingError extends Error {
  constructor(reason: string) {
    super(`bb has not confirmed the thread (${reason})`);
    this.name = "StartPendingError";
  }
}

/** Why no thread may be started on this task and role now: bb may still create an earlier one. */
export function openStart(
  deps: Pick<StartDeps, "store" | "now">,
  captainId: string,
  taskId: string,
  role: Role,
): StartPendingError | null {
  const open = deps.store
    .crewStarts(captainId)
    .find((start) => start.taskId === taskId && start.role === role);
  if (!open) return null;
  return new StartPendingError(`asked ${Math.round((deps.now() - open.startedAt) / 1000)}s ago`);
}

/** The thread a start made, by the stamp it carries. A fork copies the stamp and is another thread. */
async function findMade(
  { bb }: StartDeps,
  { id, captainId, startedAt }: CrewStart,
  list: Listing,
  signal?: AbortSignal,
): Promise<ListedThread | undefined> {
  const young = (await list()).filter((t) => t.createdAt >= startedAt && t.originKind === null);
  const ids = young.map((thread) => thread.id);
  const metadata = await listCrewMetadata(bb, captainId, ids, signal);
  return young.find((thread) => metadata.get(thread.id)?.start === id);
}

/**
 * The one place that decides what became of a start: its thread runs and is
 * recorded, bb made none (null), or bb may still make it ("open"). Call it under
 * the task's lock. A start settled before is null too, and nothing is sent.
 *
 * `thread` or `error` is bb's own answer, when it came. Only an HTTP status is
 * one: a timeout, a cut connection or an unreadable reply leaves all open, and
 * 500 and up does not say how far the server got. `wake` tells the Captain that
 * no thread came; if that fails the start stays, for the next pass to settle.
 */
export async function settle(
  deps: StartDeps,
  id: string,
  options: {
    thread?: Spawned;
    error?: unknown;
    wake?: boolean;
    live?: Listing;
    archived?: Listing;
    signal?: AbortSignal;
  } = {},
): Promise<Spawned | "open" | null> {
  const { store, bb } = deps;
  const { thread, error, signal } = options;
  const status = httpStatus(error);
  if (status !== null) store.failStart(id, errorMessage(error));
  const start = store.crewStart(id);
  if (start === null) return null;
  const { captainId } = start;
  const list = (archived: boolean) => () => listChildren(bb, captainId, archived, signal);
  if (thread) return recordStart(deps, start, thread, true);
  if (status === null || status >= 500) {
    const made = await findMade(deps, start, options.live ?? list(false), signal);
    signal?.throwIfAborted();
    const expired = deps.now() - start.startedAt >= START_EXPIRY_MS;
    // bb lists a thread as pending before it knows it can start it, and deletes it when it cannot.
    if (made && (made.status !== "pending" || expired)) return recordStart(deps, start, made);
    if (!expired && (made || start.failure === null)) return "open";
  }
  // A fallback starts its thread again by itself, and the user knows a thread they archived.
  if (options.wake && start.restarts === null) {
    const archived = await findMade(deps, start, options.archived ?? list(true), signal);
    signal?.throwIfAborted();
    if (!archived && store.crewStart(id) !== null) await wakeForLostStart(deps, start, signal);
  }
  store.endStart(id);
  return null;
}

/** Settle what earlier dispatches left open on a task's roles. True when that ended one. */
export async function settleTask(
  deps: StartDeps,
  captainId: string,
  taskId: string,
  roles: readonly Role[],
): Promise<boolean> {
  const starts = deps.store
    .crewStarts(captainId)
    .filter((start) => start.taskId === taskId && roles.includes(start.role));
  // Unread, it stays open: `starting`, and nothing is started.
  const ends = starts.map(({ id }) => settle(deps, id).catch(() => "open"));
  return (await Promise.all(ends)).some((end) => end !== "open");
}

/**
 * The background check's part, for one Captain's `starts` as they stood before
 * its live children, `threads`, were listed. Reads bb only, so a Linear outage
 * does not hold it back.
 */
export async function settleStarts(
  deps: StartDeps,
  starts: readonly CrewStart[],
  threads: ListedThread[],
  signal: AbortSignal,
): Promise<void> {
  const live = async () => threads;
  const archived = memoOnce(() => listChildren(deps.bb, starts[0]!.captainId, true, signal));
  for (const { id, taskId, taskKey, failure } of starts) {
    if (deps.taskGuard.busy(taskId)) continue;
    try {
      await deps.taskGuard(taskId, async () => {
        // bb answered since, and `threads` may be older than what it did: left to the next pass.
        if (deps.store.crewStart(id)?.failure !== failure) return;
        await settle(deps, id, { wake: true, live, archived, signal });
      });
    } catch (error) {
      signal.throwIfAborted();
      deps.bb.log.warn(
        `start ${id} (${taskKey}) not settled, next pass retries: ${errorMessage(error)}`,
      );
    }
  }
}

/**
 * Ask bb for a crew thread and record it. Throws bb's refusal, or
 * `StartPendingError` when bb gave no answer and no thread is there yet: the
 * answer, should it still come, or the background check then settles the start.
 */
export async function startThread(
  deps: StartDeps,
  start: Omit<CrewStart, "startedAt" | "failure">,
  signal: AbortSignal | undefined,
  request: () => Promise<Spawned>,
): Promise<Spawned> {
  const { id, taskId } = start;
  signal?.throwIfAborted();
  deps.store.openStart({ ...start, startedAt: deps.now() });
  type Answer = { thread?: Spawned; error?: unknown };
  const answer: Promise<Answer> = request().then(
    (thread) => ({ thread }),
    (error: unknown) => ({ error }),
  );
  const got = await withDeadline(
    () => answer,
    deps.spawnDeadlineMs ?? SPAWN_THREAD_DEADLINE_MS,
    signal,
  ).catch((error: unknown): Answer => {
    // Captain gives up here, and bb does not. The late answer finds the database
    // closed when the plugin reloaded meanwhile: the next pass then settles it.
    // So it does for the thread of an aborted caller, who must record no more crew.
    const settleLate = async () => {
      const late = await answer;
      if (signal?.aborted && late.thread) return;
      await deps.taskGuard(taskId, () => settle(deps, id, { ...late, wake: true }));
      deps.wakeCheck();
    };
    settleLate().catch(() => undefined);
    return { error };
  });
  signal?.throwIfAborted();
  const end = await settle(deps, id, { ...got, signal }).catch((error: unknown) => {
    got.error ??= error;
    return "open" as const;
  });
  signal?.throwIfAborted();
  if (end === null) throw got.error ?? new Error("the Captain was archived meanwhile");
  if (end !== "open") return end;
  deps.wakeCheck();
  throw new StartPendingError(errorMessage(got.error));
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

/** The tasks Captain itself recorded for a thread of its crew, whatever the thread's metadata says. */
export function crewBindings(
  store: Pick<StartDeps["store"], "crewRole" | "issueThreadsOf">,
  captainId: string,
  threadId: string,
) {
  const crew = store.crewRole(threadId);
  if (crew?.captainId !== captainId) return [];
  const { role, rung, attachedAt } = crew;
  return store
    .issueThreadsOf([threadId])
    .filter((bound) => bound.captainId === captainId && bound.role === role)
    .map(({ taskId, taskKey }) => ({ role, rung, attachedAt, taskId, taskKey }));
}

/**
 * Record a crew thread that runs: its role and rung, its binding to the task and
 * the task's owner. Makes no call, so it holds whatever Linear answers next.
 * `contractSent` is false unless its session is known to be built with its role
 * contract; its first tell then carries it.
 */
export function recordCrew(
  deps: Pick<StartDeps, "store" | "issues" | "now">,
  thread: Spawned,
  crew: Pick<CrewMetadata, "captainId" | "taskId" | "taskKey" | "role" | "rung" | "baseBranch">,
  { contractSent = false, ruleId = deps.store.latestRuleId(crew.captainId) } = {},
): void {
  const { store } = deps;
  const { captainId, role, rung, baseBranch } = crew;
  const { id: threadId, projectId: bbProjectId } = thread;
  const isNew = store.backfillCrewRole({
    threadId,
    captainId,
    role,
    reportDueSince: thread.createdAt,
    contractSent: contractSent || servedCrewContract(store, threadId, captainId, role),
    rung,
    baseBranch,
    attachedAt: null,
  });
  if (isNew) store.markRulesSeen(threadId, ruleId);
  const task = { id: crew.taskId, key: crew.taskKey };
  bindCrewIssue(deps, { bbProjectId, captainId, role, rung, threadId, task });
  recordDispatched(deps, { threadId: captainId }, task);
}

function recordStart(
  deps: StartDeps,
  start: CrewStart,
  thread: Spawned,
  contractSent = false,
): Spawned | null {
  const { store } = deps;
  const { captainId, taskId, round, ruleId } = start;
  return store.transaction(() => {
    if (!store.endStart(start.id)) return null;
    recordCrew(deps, thread, start, { contractSent, ruleId });
    // A round that moved on while bb was slow has another reviewer.
    if (round && round.version === (store.reviewRound(captainId, taskId)?.version ?? 0))
      attachReviewer(deps, round, thread.id);
    return thread;
  });
}

async function wakeForLostStart(
  { bb, store, files, now }: StartDeps,
  start: CrewStart,
  signal?: AbortSignal,
): Promise<void> {
  const key = NOTICE.startLost(start.id);
  const at = now();
  // Claimed first, as every wake is: a pass cut off after the send must not send it twice.
  if (!store.claimNotice(key, at)) return;
  const text = files.read("start-lost", {
    role: ROLE_SPECS[start.role].label,
    task: start.taskKey,
    reason: start.failure ?? `bb had not created it ${START_EXPIRY_MS / 60_000} minutes later`,
  });
  try {
    await withDeadline(() => steer(bb, start.captainId, text, null), WAKE_DEADLINE_MS, signal);
  } catch (error) {
    store.releaseNotice(key, at);
    throw error;
  }
}
