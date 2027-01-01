import { Data, Effect, Fiber } from "effect";
import type { CommandDeps } from "./commands/deps.ts";
import {
  listChildren,
  listCrewMetadata,
  recordDispatched,
  steer,
  type CrewMetadata,
  type ListedThread,
} from "./crew.ts";
import { errorMessage, httpStatus } from "../core/errors.ts";
import { attempt, orFail, readOnce, supervised, toItsEnd, within, type Work } from "./effects.ts";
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
type Listing = Work<ListedThread[]>;

/** bb was asked for a crew thread and has not said whether there is one. */
export class StartPendingError extends Data.TaggedError("StartPendingError")<{
  readonly message: string;
}> {
  constructor(reason: string) {
    super({ message: `bb has not confirmed the thread (${reason})` });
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
const findMade = Effect.fnUntraced(function* (
  { bb }: StartDeps,
  { id, captainId, startedAt }: CrewStart,
  list: Listing,
) {
  const young = (yield* list).filter((t) => t.createdAt >= startedAt && t.originKind === null);
  const ids = young.map((thread) => thread.id);
  const metadata = yield* listCrewMetadata(bb, captainId, ids);
  return young.find((thread) => metadata.get(thread.id)?.start === id);
});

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
export const settle = Effect.fnUntraced(function* (
  deps: StartDeps,
  id: string,
  options: {
    thread?: Spawned;
    error?: unknown;
    wake?: boolean;
    live?: Listing;
    archived?: Listing;
  } = {},
): Effect.fn.Return<Spawned | "open" | null, Error> {
  const { store, bb } = deps;
  const { thread, error } = options;
  const status = httpStatus(error);
  if (status !== null) store.failStart(id, errorMessage(error));
  const start = store.crewStart(id);
  if (start === null) return null;
  const { captainId } = start;
  const list = (archived: boolean) => listChildren(bb, captainId, archived);
  if (thread) return recordStart(deps, start, thread, true);
  if (status === null || status >= 500) {
    const made = yield* findMade(deps, start, options.live ?? list(false));
    const expired = deps.now() - start.startedAt >= START_EXPIRY_MS;
    // bb lists a thread as pending before it knows it can start it, and deletes it when it cannot.
    if (made && (made.status !== "pending" || expired)) return recordStart(deps, start, made);
    if (!expired && (made || start.failure === null)) return "open";
  }
  // A fallback starts its thread again by itself, and the user knows a thread they archived.
  if (options.wake && start.restarts === null) {
    const archived = yield* findMade(deps, start, options.archived ?? list(true));
    if (!archived && store.crewStart(id) !== null) yield* wakeForLostStart(deps, start);
  }
  store.endStart(id);
  return null;
});

/** Settle what earlier dispatches left open on a task's roles. True when that ended one. */
export const settleTask = Effect.fnUntraced(function* (
  deps: StartDeps,
  captainId: string,
  taskId: string,
  roles: readonly Role[],
) {
  const starts = deps.store
    .crewStarts(captainId)
    .filter((start) => start.taskId === taskId && roles.includes(start.role));
  // Unread, it stays open: `starting`, and nothing is started.
  const ends = yield* Effect.forEach(
    starts,
    ({ id }) =>
      settle(deps, id).pipe(
        orFail,
        Effect.orElseSucceed(() => "open"),
      ),
    { concurrency: "unbounded" },
  );
  return ends.some((end) => end !== "open");
});

/**
 * The background check's part, for one Captain's `starts` as they stood before
 * its live children, `threads`, were listed. Reads bb only, so a Linear outage
 * does not hold it back.
 */
export const settleStarts = Effect.fnUntraced(function* (
  deps: StartDeps,
  starts: readonly CrewStart[],
  threads: ListedThread[],
) {
  const live = Effect.succeed(threads);
  const archived = readOnce(
    Effect.suspend(() => listChildren(deps.bb, starts[0]!.captainId, true)),
  );
  for (const { id, taskId, taskKey, failure } of starts) {
    if (deps.taskGuard.busy(taskId)) continue;
    yield* deps
      .taskGuard(
        taskId,
        Effect.fnUntraced(function* () {
          // bb answered since, and `threads` may be older than what it did: left to the next pass.
          if (deps.store.crewStart(id)?.failure !== failure) return;
          yield* settle(deps, id, { wake: true, live, archived });
        }),
      )
      .pipe(
        supervised((error) =>
          deps.bb.log.warn(
            `start ${id} (${taskKey}) not settled, next pass retries: ${errorMessage(error)}`,
          ),
        ),
      );
  }
});

/**
 * Ask bb for a crew thread and record it. Fails with bb's refusal, or with
 * `StartPendingError` when bb gave no answer and no thread is there yet: the
 * answer, should it still come, or the background check then settles the start.
 */
export const startThread = (
  deps: StartDeps,
  start: Omit<CrewStart, "startedAt" | "failure">,
  request: Work<Spawned>,
): Work<Spawned> => {
  const { id, taskId } = start;
  type Answer = { thread?: Spawned; error?: unknown };
  // From the row to the wait nothing may cut in: a request under way always has a row and a reader.
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      yield* attempt(() => deps.store.openStart({ ...start, startedAt: deps.now() }));
      // In a fiber of its own: Captain may give up on the answer, and bb does not.
      const answer = yield* Effect.forkDetach(
        request.pipe(
          Effect.match({
            onSuccess: (thread): Answer => ({ thread }),
            onFailure: (error): Answer => ({ error }),
          }),
        ),
        { startImmediately: true },
      );
      // The late answer finds the database closed when the plugin reloaded meanwhile: the
      // next pass then settles it. So it does for the thread of an interrupted caller, who
      // must record no more crew.
      const settleLate = (interrupted: boolean) =>
        Effect.gen(function* () {
          const late = yield* Fiber.join(answer);
          if (interrupted && late.thread) return;
          yield* deps.taskGuard(taskId, () => settle(deps, id, { ...late, wake: true }));
          deps.wakeCheck();
        }).pipe(orFail, Effect.ignore, Effect.interruptible, Effect.forkDetach);
      const got: Answer = yield* restore(
        within(deps.spawnDeadlineMs ?? SPAWN_THREAD_DEADLINE_MS)(Fiber.join(answer)),
      ).pipe(
        Effect.catch((error) => Effect.as(settleLate(false), { error })),
        Effect.onInterrupt(() => settleLate(true)),
      );
      let { error } = got;
      const end = yield* restore(settle(deps, id, got)).pipe(
        orFail,
        Effect.catch((failure) => {
          error ??= failure;
          return Effect.succeed("open" as const);
        }),
      );
      if (end === null)
        return yield* Effect.fail(
          (error as Error | undefined) ?? new Error("the Captain was archived meanwhile"),
        );
      if (end !== "open") return end;
      deps.wakeCheck();
      return yield* Effect.fail(new StartPendingError(errorMessage(error)));
    }),
  );
};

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

const wakeForLostStart = Effect.fnUntraced(function* (
  { bb, store, files, now }: StartDeps,
  start: CrewStart,
) {
  const key = NOTICE.startLost(start.id);
  const at = now();
  // Claimed first, as every wake is: a pass cut off after the send must not send it twice.
  if (!store.claimNotice(key, at)) return;
  const text = files.read("start-lost", {
    role: ROLE_SPECS[start.role].label,
    task: start.taskKey,
    reason: start.failure ?? `bb had not created it ${START_EXPIRY_MS / 60_000} minutes later`,
  });
  yield* toItsEnd(
    steer(bb, start.captainId, text, null).pipe(
      within(WAKE_DEADLINE_MS),
      Effect.tapError(() => Effect.sync(() => store.releaseNotice(key, at))),
    ),
  );
});
