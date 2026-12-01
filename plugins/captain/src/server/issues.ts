import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeTasksTag, crewTag, sinceTag } from "../contract/rpc.ts";
import { withDeadline } from "./deadline.ts";
import type { Fields } from "./fields.ts";
import { presetRung } from "./ladder.ts";
import { firstLine } from "./owners.ts";
import { parseVerdictField, roleOfPreset, ROLE_SPECS } from "./roles.ts";
import {
  DETACHED,
  FINAL_DELIVERY,
  type CrewReport,
  type CrewRole,
  type IssueThread,
  type IssueThreadSource,
  type IssueVerdict,
  type ReportDelivery,
  type Store,
} from "./store.ts";
import type { CrewRow as TasksCrewRow, TasksCrewRuntime } from "./tasks-client.ts";
import {
  isPermanentTrackerRefusal,
  TrackerError,
  type TrackerBackend,
  type TrackerFieldValue,
} from "./tracker.ts";

/**
 * Captain's own record of crew work: which thread works on which task
 * (`issue_threads`), each task's verdicts (`issue_verdicts`) and each crew
 * report (`crew_reports`), all in `data.db`. Every crew read joins those
 * tables with the tracker's task facts (key, title, status and times).
 *
 * Verdicts are Captain's alone: `recordVerdict` writes the store, then copies
 * the field to Tasks, and `mirrorPending` retries a copy Tasks missed on each
 * check pass, with no limit while the failure may pass. A copy Tasks refuses
 * for good (its task deleted, or input it never takes) is abandoned instead,
 * so it cannot hold back later copies. Tasks' fields are read once per task, for the
 * verdicts it held before Captain kept them: from a crew read's rows, or by
 * `carryPending` and `verdicts` for owned tasks (`issue_verdicts_carried`).
 * Such a read never replaces a verdict on record.
 *
 * While crew still report with `bb tasks comment --notify-parent` and Tasks
 * still backs the tracker, each read first syncs from Tasks' `crewSnapshot`:
 * one call, as before, that carries the old path's attachments, their live
 * status, and the newest notifying report with its delivery state into the
 * tables, and returns the task facts.
 */

export { DETACHED };

/** A task as a crew read shows it, from the tracker. */
export type CrewTask = {
  id: string;
  projectId?: string;
  key: string;
  title: string;
  status: string;
  statusChangedAt?: string;
  updatedAt: string;
};

/** One crew thread on one task: Captain's binding, verdicts and report, with the tracker's task. */
export type CrewRow = {
  threadId: string;
  presetName: string;
  liveStatus: string;
  /** ISO times, as the tracker gives them. */
  attachedAt: string;
  updatedAt: string;
  task: CrewTask;
  parentTask: { updatedAt: string } | null;
  fields: TrackerFieldValue[];
  lastNotifyingComment: { id: string; createdAt: string; delivery: ReportDelivery } | null;
};

/** A task's facts from one tracker read, with its parent's update time. */
type TaskFacts = { task: CrewTask; parentUpdatedAt: string | null };

/** A task by its tracker id and key. */
type TaskRef = { id: string; key: string };

export type IssuesDeps = {
  bb: Pick<BbPluginApi, "log" | "rpc" | "onDispose">;
  store: Store;
  tasks: Pick<TasksCrewRuntime, "crewSnapshot">;
  tracker: Pick<TrackerBackend, "getTaskFields" | "listComments" | "setField">;
  fields: Pick<Fields, "ensure">;
  now: () => number;
  /** First retry delay of a failed backfill; later retries wait twice this. */
  backfillRetryMs?: number;
  /** How long one comment read for report first lines may take. */
  firstLineDeadlineMs?: number;
};

const ms = (iso: string): number => Date.parse(iso) || 0;
const iso = (at: number): string => new Date(at).toISOString();
const bindingKey = (threadId: string, taskId: string) => `${threadId} ${taskId}`;

/** A failed backfill retries on its own after this, the delay doubling per failure up to the cap. */
export const ISSUE_BACKFILL_RETRY_MS = 1_000;
export const ISSUE_BACKFILL_RETRY_MAX_MS = 60_000;
/** How many tasks one pass reads comments of to fill report first lines. */
const FIRST_LINE_TASKS_PER_PASS = 5;
/** Failed comment reads after which a task's first lines wait for a reload. */
const FIRST_LINE_ATTEMPTS = 3;
const FIRST_LINE_DEADLINE_MS = 5_000;
/** How many owed verdict copies one pass sends to Tasks. */
const MIRRORS_PER_PASS = 20;
/** How many owned tasks one pass reads earlier verdicts of. */
const CARRIES_PER_PASS = 50;

function factsOf(row: TasksCrewRow): TaskFacts {
  const { task } = row;
  return {
    task: {
      id: task.id,
      ...(task.projectId === undefined ? {} : { projectId: task.projectId }),
      key: task.key,
      title: task.title,
      status: task.status,
      ...(task.statusChangedAt === undefined ? {} : { statusChangedAt: task.statusChangedAt }),
      updatedAt: task.updatedAt,
    },
    parentUpdatedAt: row.parentTask?.updatedAt ?? null,
  };
}

type CarryOptions = {
  source: IssueThreadSource;
  /** Threads read in full: a binding Tasks did not return for one of these is detached. */
  full: readonly string[];
  /** Whether Captain bound this `<thread> <task>` after the read began, so the read predates it. */
  boundSince: (key: string) => boolean;
};

/** A Tasks attachment as Captain mirrors it, with the role row on record. */
function mirroredBinding(
  row: TasksCrewRow,
  role: CrewRole | undefined,
  source: IssueThreadSource,
): IssueThread {
  return {
    threadId: row.threadId,
    taskId: row.task.id,
    taskKey: row.task.key,
    captainId: role?.captainId ?? null,
    role: role?.role ?? roleOfPreset(row.presetName),
    rung: presetRung(row.presetName) ?? role?.rung ?? null,
    presetName: row.presetName,
    liveStatus: row.liveStatus,
    source,
    attachedAt: ms(row.attachedAt),
    updatedAt: ms(row.updatedAt),
  };
}

/** Whether mirroring `next` changes `existing`: Tasks' columns differ, or a gap on record would fill. */
function mirrorChanges(existing: IssueThread | undefined, next: IssueThread): boolean {
  if (existing === undefined) return true;
  return (
    existing.taskKey !== next.taskKey ||
    existing.presetName !== next.presetName ||
    existing.liveStatus !== next.liveStatus ||
    existing.attachedAt !== next.attachedAt ||
    existing.updatedAt !== next.updatedAt ||
    (existing.captainId === null && next.captainId !== null) ||
    (existing.role === null && next.role !== null) ||
    (existing.rung === null && next.rung !== null)
  );
}

/** Whether carrying `delivery` changes a report on record; a settled delivery never moves back. */
function deliveryChanges(existing: CrewReport | undefined, delivery: ReportDelivery): boolean {
  if (existing === undefined) return true;
  const was = existing.delivery;
  if (was !== null && FINAL_DELIVERY.has(was.state) && !FINAL_DELIVERY.has(delivery.state)) {
    return false;
  }
  return was?.state !== delivery.state || was?.reason !== delivery.reason;
}

/** The writes one Tasks row needs: its binding, unless Captain bound it since, and its report. */
function rowWrites(
  store: Store,
  row: TasksCrewRow,
  next: IssueThread,
  existing: { binding: IssueThread | undefined; report: CrewReport | undefined },
  options: CarryOptions,
  at: number,
): (() => void)[] {
  const writes: (() => void)[] = [];
  if (!options.boundSince(bindingKey(row.threadId, row.task.id))) {
    if (mirrorChanges(existing.binding, next)) writes.push(() => store.mirrorIssueThread(next));
  }
  const comment = row.lastNotifyingComment;
  if (comment === null) return writes;
  const delivery: ReportDelivery = {
    state: comment.delivery.state,
    ...(comment.delivery.reason === undefined ? {} : { reason: comment.delivery.reason }),
  };
  if (!deliveryChanges(existing.report, delivery)) return writes;
  writes.push(() =>
    store.mirrorReport(
      {
        commentId: comment.id,
        threadId: row.threadId,
        taskId: row.task.id,
        taskKey: row.task.key,
        createdAt: ms(comment.createdAt),
        notify: true,
        delivery,
      },
      at,
    ),
  );
  return writes;
}

/** A crew read's tasks whose earlier verdicts were never read: theirs come with the read. */
function verdictCarries(store: Store, rows: readonly TasksCrewRow[], at: number): (() => void)[] {
  const carried = store.carriedTaskIds([...new Set(rows.map((row) => row.task.id))]);
  const owed = new Map<string, TasksCrewRow>();
  for (const row of rows) if (!carried.has(row.task.id)) owed.set(row.task.id, row);
  return [...owed.values()].map((row) => () => {
    for (const verdict of trackerVerdicts(row.task, row.fields)) store.backfillVerdict(verdict, at);
    store.markVerdictsCarried([row.task], at);
  });
}

/**
 * Carry Tasks' attachments, newest notifying reports and, once per task, its
 * earlier verdicts into Captain's tables: four batched reads, then one
 * transaction for what changed, none when nothing did. Returns the bindings of
 * every thread involved, as stored.
 */
function carry(
  store: Store,
  rows: readonly TasksCrewRow[],
  options: CarryOptions,
  at: number,
): IssueThread[] {
  const threadIds = [...new Set([...rows.map((row) => row.threadId), ...options.full])];
  const known = new Map(
    store
      .issueThreadsOf(threadIds)
      .map((binding) => [bindingKey(binding.threadId, binding.taskId), binding]),
  );
  const roles = store.crewRolesFor(threadIds);
  const reports = store.reportsByComment(
    rows.flatMap((row) => (row.lastNotifyingComment === null ? [] : [row.lastNotifyingComment.id])),
  );
  const writes: (() => void)[] = [...verdictCarries(store, rows, at)];
  const seen = new Set<string>();
  for (const row of rows) {
    const key = bindingKey(row.threadId, row.task.id);
    seen.add(key);
    const next = mirroredBinding(row, roles.get(row.threadId), options.source);
    const report = row.lastNotifyingComment && reports.get(row.lastNotifyingComment.id);
    writes.push(
      ...rowWrites(
        store,
        row,
        next,
        { binding: known.get(key), report: report ?? undefined },
        options,
        at,
      ),
    );
  }
  const full = new Set(options.full);
  for (const [key, binding] of known) {
    if (seen.has(key) || !full.has(binding.threadId)) continue;
    if (binding.liveStatus === DETACHED || options.boundSince(key)) continue;
    writes.push(() => store.mirrorIssueThread({ ...binding, liveStatus: DETACHED, updatedAt: at }));
  }
  if (writes.length === 0) return [...known.values()];
  store.transaction(() => {
    for (const write of writes) write();
  });
  return store.issueThreadsOf(threadIds);
}

/** Join bindings with their verdicts and newest reports, for the tasks one read gave facts for. */
function join(
  store: Store,
  threadIds: readonly string[],
  bindings: readonly IssueThread[],
  facts: ReadonlyMap<string, TaskFacts>,
): CrewRow[] {
  const wanted = new Set(threadIds);
  const live = bindings.filter(
    (binding) =>
      wanted.has(binding.threadId) && binding.liveStatus !== DETACHED && facts.has(binding.taskId),
  );
  if (live.length === 0) return [];
  const verdicts = store.verdictsOf(live.map((binding) => binding.taskId));
  const reports = new Map(
    store
      .latestReports(live.map((binding) => binding.threadId))
      .map((report) => [bindingKey(report.threadId, report.taskId), report]),
  );
  return live.flatMap((binding): CrewRow[] => {
    const fact = facts.get(binding.taskId);
    if (fact === undefined) return [];
    const report = reports.get(bindingKey(binding.threadId, binding.taskId));
    return [
      {
        threadId: binding.threadId,
        presetName:
          binding.presetName ?? (binding.role === null ? "" : ROLE_SPECS[binding.role].label),
        liveStatus: binding.liveStatus ?? "starting",
        attachedAt: iso(binding.attachedAt),
        updatedAt: iso(binding.updatedAt),
        task: fact.task,
        parentTask: fact.parentUpdatedAt === null ? null : { updatedAt: fact.parentUpdatedAt },
        fields: (verdicts.get(binding.taskId) ?? []).map(toFieldValue),
        lastNotifyingComment:
          report === undefined || report.commentId === null || report.delivery === null
            ? null
            : { id: report.commentId, createdAt: iso(report.createdAt), delivery: report.delivery },
      },
    ];
  });
}

function toFieldValue(verdict: IssueVerdict): TrackerFieldValue {
  return {
    key: verdict.field,
    value: verdict.value,
    head: verdict.head,
    writtenAt: verdict.writtenAt,
  };
}

/** A task's verdict fields as the tracker holds them, for a backfill. */
function trackerVerdicts(task: TaskRef, fields: readonly TrackerFieldValue[]): IssueVerdict[] {
  return fields.flatMap((field) => {
    const name = parseVerdictField(field.key);
    return name === null
      ? []
      : [
          {
            taskId: task.id,
            taskKey: task.key,
            field: name,
            value: field.value,
            head: field.head,
            writtenAt: field.writtenAt,
          },
        ];
  });
}

/** Read Tasks' verdict fields of these tasks; no call for none. */
async function readTrackerVerdicts(
  tracker: IssuesDeps["tracker"],
  tasks: readonly TaskRef[],
): Promise<IssueVerdict[]> {
  const keyOf = new Map(tasks.map((task) => [task.id, task.key]));
  if (keyOf.size === 0) return [];
  const fields = await tracker.getTaskFields([...keyOf.keys()]);
  return [...fields].flatMap(([taskId, values]) =>
    trackerVerdicts({ id: taskId, key: keyOf.get(taskId) ?? "" }, values),
  );
}

/**
 * Copies of Captain's verdicts to the Tasks field, kept while Tasks is the
 * tracker. A copy is owed while its row's `mirrored_at` is null. Each copy
 * re-reads the row when its turn comes, one at a time per task and field, and
 * marks only the verdict it sent, so a newer verdict is copied on top. A copy
 * Tasks refuses for good is marked abandoned the same way and owed no more.
 */
function createVerdictMirrors(
  deps: Pick<IssuesDeps, "bb" | "store" | "tracker" | "fields" | "now">,
  disposed: () => boolean,
  landed: () => void,
) {
  const inFlight = new Map<string, Promise<Error | null>>();

  /**
   * Tasks' refusal of this verdict's copy when it refused for good and the
   * copy was abandoned; null when a newer verdict replaced it meanwhile, which
   * stays owed. Rethrows any other failure.
   */
  function abandon(verdict: IssueVerdict, error: unknown): Error | null {
    if (disposed() || !isPermanentTrackerRefusal(error)) throw error;
    if (!deps.store.markVerdictMirrorAbandoned(verdict, deps.now())) return null;
    deps.bb.log.warn(
      `verdict copy to Tasks abandoned: ${verdict.taskKey} ${verdict.field}: ${error.message}`,
    );
    return error;
  }

  async function copyNow(taskId: string, field: string): Promise<Error | null> {
    const verdict = deps.store.owedVerdict(taskId, field);
    if (verdict === null) return null;
    await deps.fields.ensure();
    try {
      await deps.tracker.setField({ taskId, key: field, value: verdict.value, head: verdict.head });
    } catch (error) {
      return abandon(verdict, error);
    }
    if (!disposed() && deps.store.markVerdictMirrored(verdict, deps.now())) landed();
    return null;
  }

  /**
   * Copy the current verdict of this task and field, after any copy of it in
   * flight. Resolves to Tasks' refusal when it refused the copy for good and
   * the copy was abandoned, else null. Throws any other tracker error.
   */
  function copy(taskId: string, field: string): Promise<Error | null> {
    const key = bindingKey(taskId, field);
    const next = (inFlight.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => copyNow(taskId, field));
    inFlight.set(key, next);
    const clear = () => {
      if (inFlight.get(key) === next) inFlight.delete(key);
    };
    next.then(clear, clear);
    return next;
  }

  return {
    copy,
    /**
     * Send Tasks the copies it owes, oldest first and a few per call. A copy
     * Tasks refuses for good is abandoned and the call goes on; any other
     * failure ends the call. Never throws.
     */
    async pending(signal?: AbortSignal): Promise<void> {
      try {
        for (const verdict of deps.store.unmirroredVerdicts(MIRRORS_PER_PASS)) {
          if (signal?.aborted || disposed()) return;
          await copy(verdict.taskId, verdict.field);
        }
      } catch (error) {
        if (!disposed() && !signal?.aborted) {
          deps.bb.log.warn(`verdict copies to Tasks wait: ${(error as Error).message}`);
        }
      }
    },
    /** Whether Tasks still owes a verdict copy. */
    owes(): boolean {
      try {
        return deps.store.unmirroredVerdicts(1).length > 0;
      } catch {
        return false;
      }
    },
  };
}

/**
 * Reads of an owned task's verdicts from before Captain kept them, once per
 * task: a task is owed one from when an owner is recorded until the read
 * lands. Tasks a crew read covers carry theirs from that read instead.
 */
function createVerdictCarries(
  deps: Pick<IssuesDeps, "bb" | "store" | "tracker" | "now">,
  disposed: () => boolean,
  carried: () => void,
) {
  let running: Promise<void> | null = null;

  async function carryTasks(tasks: readonly TaskRef[]): Promise<void> {
    if (tasks.length === 0) return;
    const verdicts = await readTrackerVerdicts(deps.tracker, tasks);
    if (disposed()) return;
    const at = deps.now();
    // A task Tasks holds nothing for is marked too, so it is not read again.
    deps.store.transaction(() => {
      for (const verdict of verdicts) deps.store.backfillVerdict(verdict, at);
      deps.store.markVerdictsCarried(tasks, at);
    });
    carried();
  }

  return {
    /** Read the earlier verdicts of these tasks unless they were read already. Throws the tracker's error. */
    async carry(tasks: readonly TaskRef[]): Promise<void> {
      const done = deps.store.carriedTaskIds(tasks.map((task) => task.id));
      await carryTasks(tasks.filter((task) => !done.has(task.id)));
    },
    /** Read the owed tasks' earlier verdicts, a batch per call, one call at a time. Never throws. */
    pending(): Promise<void> {
      running ??= (async () => {
        try {
          await carryTasks(deps.store.owedVerdictCarries(CARRIES_PER_PASS));
        } catch (error) {
          if (!disposed())
            deps.bb.log.warn(`earlier verdicts not read: ${(error as Error).message}`);
        } finally {
          running = null;
        }
      })();
      return running;
    },
    /** Whether an owned task's earlier verdicts are still to be read. */
    owes(): boolean {
      try {
        return deps.store.owedVerdictCarries(1).length > 0;
      } catch {
        return false;
      }
    },
  };
}

/** One Tasks crew read and the bindings of its threads as stored after it. */
type Synced = { rows: TasksCrewRow[]; bindings: IssueThread[] };

/**
 * A changed-since read, plus the tasks whose verdict Captain wrote after
 * `changedSince` though Tasks reports them unchanged, as when the copy to
 * Tasks missed: one more read of just their threads.
 */
async function withVerdictChanges(
  store: Store,
  sync: (
    threadIds: readonly string[],
    changedSince?: string,
    signal?: AbortSignal,
  ) => Promise<Synced>,
  threadIds: readonly string[],
  changedSince: string,
  read: Synced,
  signal: AbortSignal | undefined,
): Promise<Synced> {
  const wanted = new Set(threadIds);
  const shown = new Set(read.rows.map((row) => row.task.id));
  // From the store: a changed-since read returns no bindings for threads Tasks reports unchanged.
  const unshown = store
    .issueThreadsOf(threadIds)
    .filter(
      (binding) =>
        wanted.has(binding.threadId) &&
        binding.liveStatus !== DETACHED &&
        !shown.has(binding.taskId),
    );
  const cutoff = ms(changedSince);
  const changed = new Set(
    [...store.verdictsOf(unshown.map((binding) => binding.taskId))].flatMap(([taskId, list]) =>
      list.some((verdict) => ms(verdict.writtenAt) > cutoff) ? [taskId] : [],
    ),
  );
  if (changed.size === 0) return read;
  const threads = [...new Set(unshown.filter((b) => changed.has(b.taskId)).map((b) => b.threadId))];
  const more = await sync(threads, undefined, signal);
  const reread = new Set(threads);
  return {
    rows: [...read.rows, ...more.rows.filter((row) => changed.has(row.task.id))],
    bindings: [
      ...read.bindings.filter((binding) => !reread.has(binding.threadId)),
      ...more.bindings,
    ],
  };
}

/** First lines of reports carried from Tasks without their text, read a few tasks per call. */
function createFirstLines(
  deps: Pick<IssuesDeps, "bb" | "store" | "tracker" | "firstLineDeadlineMs">,
  disposed: () => boolean,
) {
  const firstLineDeadlineMs = deps.firstLineDeadlineMs ?? FIRST_LINE_DEADLINE_MS;
  /** Failed comment reads per task. */
  const lineFailures = new Map<string, number>();

  /** Read one task's comments under the first-line deadline; null when the read failed. */
  async function commentsFor(taskId: string, signal: AbortSignal | undefined) {
    try {
      const comments = await withDeadline(
        (sig) => deps.tracker.listComments(taskId, sig),
        firstLineDeadlineMs,
        signal,
      );
      lineFailures.delete(taskId);
      return { comments, stop: false };
    } catch (error) {
      lineFailures.set(taskId, (lineFailures.get(taskId) ?? 0) + 1);
      if (!signal?.aborted) {
        deps.bb.log.warn(`report first lines for ${taskId} not read: ${(error as Error).message}`);
      }
      // A Tasks that refused one task may answer the next; one that missed a deadline will not.
      const refused = error instanceof TrackerError && !error.timedOut;
      return { comments: null, stop: !refused };
    }
  }

  return {
    /**
     * Read the first line of reports carried without one, newest first and a
     * few tasks per call, each read under a deadline; a read that misses it
     * ends the call. A task whose comments fail to read is retried on later
     * calls, and left until a reload after `FIRST_LINE_ATTEMPTS`, so it
     * cannot hold back newer reports. Never throws.
     */
    async fill(signal?: AbortSignal): Promise<void> {
      try {
        const given = [...lineFailures].flatMap(([taskId, failures]) =>
          failures >= FIRST_LINE_ATTEMPTS ? [taskId] : [],
        );
        const byTask = new Map<string, CrewReport[]>();
        for (const report of deps.store.reportsWithoutFirstLine(50, given)) {
          byTask.set(report.taskId, [...(byTask.get(report.taskId) ?? []), report]);
        }
        for (const [taskId, reports] of [...byTask].slice(0, FIRST_LINE_TASKS_PER_PASS)) {
          if (signal?.aborted) return;
          const { comments, stop } = await commentsFor(taskId, signal);
          if (signal?.aborted || stop) return;
          if (comments === null) continue;
          const bodies = new Map(comments.map((comment) => [comment.id, comment.body]));
          deps.store.transaction(() => {
            for (const report of reports) {
              // A comment Tasks no longer has gets an empty line, so it is not read again.
              const body = bodies.get(report.commentId ?? "") ?? "";
              deps.store.setReportFirstLine(report.id, firstLine(body));
            }
          });
        }
      } catch (error) {
        if (!disposed() && !signal?.aborted) {
          deps.bb.log.warn(`report first lines not read: ${(error as Error).message}`);
        }
      }
    },
  };
}

export function createIssues(deps: IssuesDeps) {
  const retryMs = deps.backfillRetryMs ?? ISSUE_BACKFILL_RETRY_MS;
  let running: Promise<void> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let lastError: unknown = null;
  let disposed = false;
  /** Each Captain bind's sequence number, by `<thread> <task>`, so a read begun before it leaves it alone. */
  let binds = 0;
  const boundAt = new Map<string, number>();
  const mirrors = createVerdictMirrors(
    deps,
    () => disposed,
    () => refreshReads(),
  );
  const carries = createVerdictCarries(
    deps,
    () => disposed,
    () => refreshReads(),
  );
  const firstLines = createFirstLines(deps, () => disposed);
  deps.bb.onDispose(() => {
    disposed = true;
    if (retry !== null) clearTimeout(retry);
    retry = null;
  });

  /** Whether the backfill has finished; false once the store is closed, so nothing waits on it. */
  function backfilled(): boolean {
    try {
      return deps.store.issueBackfilled();
    } catch {
      return false;
    }
  }

  /** Refresh every live Captain's crew, task and Since you left reads; never throws. */
  function refreshReads(): void {
    try {
      const tags = deps.store
        .liveCaptains()
        .flatMap((captain) => [
          crewTag(captain.threadId),
          activeTasksTag(captain.threadId),
          sinceTag(captain.threadId),
        ]);
      if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
    } catch (error) {
      if (!disposed) deps.bb.log.warn(`issue reads not refreshed: ${(error as Error).message}`);
    }
  }

  /**
   * Read Tasks once for every crew thread's attachments, newest report and
   * task verdicts. The writes and the done marker commit together. Owned
   * tasks no crew thread is on owe their verdicts to `carries`.
   */
  async function backfill(): Promise<void> {
    const { store } = deps;
    const threadIds = store.allCrewThreadIds();
    const rows = threadIds.length === 0 ? [] : await deps.tasks.crewSnapshot(threadIds);
    const at = deps.now();
    store.transaction(() => {
      carry(store, rows, { source: "backfill", full: [], boundSince: () => false }, at);
      store.setIssueBackfilled(at);
    });
  }

  const run = async () => {
    try {
      await backfill();
      failures = 0;
      lastError = null;
      refreshReads();
      void carries.pending();
    } catch (error) {
      if (disposed) return;
      failures += 1;
      lastError = error;
      deps.bb.log.warn(`issue backfill from Tasks failed: ${(error as Error).message}`);
      // Retried on its own, so a Tasks that loads after Captain needs no reader to recover.
      retry = setTimeout(
        () => {
          retry = null;
          void ensure();
        },
        Math.min(ISSUE_BACKFILL_RETRY_MAX_MS, retryMs * 2 ** (failures - 1)),
      );
    } finally {
      running = null;
    }
  };

  /**
   * Start a backfill run unless one runs, one waits on its retry delay, or it
   * has finished; the retry timer is the only clock. Resolves once a run it
   * started settles; never rejects.
   */
  function ensure(): Promise<void> {
    if (disposed || backfilled()) return Promise.resolve();
    if (running !== null) return running;
    if (retry !== null) return Promise.resolve();
    running = run();
    return running;
  }

  /**
   * Resolves once the backfill has run to the end. Until then a reader gets
   * the backfill's Tasks failure, as it got Tasks' failure before the tables
   * existed, and never a verdict from unfilled tables.
   */
  async function ready(): Promise<void> {
    if (backfilled()) return;
    await ensure();
    if (backfilled()) return;
    throw lastError ?? new Error("issue backfill from Tasks has not finished");
  }

  /** One Tasks crew read, carried into the tables; the bindings of `threadIds` as stored after it. */
  async function sync(
    threadIds: readonly string[],
    changedSince?: string,
    signal?: AbortSignal,
  ): Promise<Synced> {
    if (threadIds.length === 0) return { rows: [], bindings: [] };
    const began = binds;
    const rows = await deps.tasks.crewSnapshot(threadIds, changedSince, signal);
    signal?.throwIfAborted();
    const bindings = carry(
      deps.store,
      rows,
      {
        source: "tasks",
        full: changedSince === undefined ? threadIds : [],
        boundSince: (key) => (boundAt.get(key) ?? 0) > began,
      },
      deps.now(),
    );
    return { rows, bindings };
  }

  return {
    ensure,
    ready,
    mirrorPending: mirrors.pending,
    owesMirrors: mirrors.owes,
    carryPending: carries.pending,
    fillFirstLines: firstLines.fill,
    owesCarries: carries.owes,
    /** Record that Captain attached `threadId` to a task; every Captain attach comes through here. */
    bind(binding: IssueThread): void {
      deps.store.bindIssueThread(binding);
      boundAt.set(bindingKey(binding.threadId, binding.taskId), ++binds);
    },
    /**
     * Carry what Tasks records for these threads into the tables without
     * waiting on the backfill, as the owner backfill needs before it reads
     * bindings. Throws the tracker's error.
     */
    async carryCrew(threadIds: readonly string[]): Promise<void> {
      await sync(threadIds);
    },
    /**
     * The crew rows of `threadIds`: one Tasks sync, then Captain's tables. Takes
     * `crewSnapshot`'s arguments and fails with its `TrackerError`. With
     * `changedSince`, only the tasks Tasks reports changed since then.
     */
    async read(
      threadIds: readonly string[],
      changedSince?: string,
      signal?: AbortSignal,
    ): Promise<CrewRow[]> {
      await ready();
      const read = await sync(threadIds, changedSince, signal);
      const { rows, bindings } =
        changedSince === undefined
          ? read
          : await withVerdictChanges(deps.store, sync, threadIds, changedSince, read, signal);
      const facts = new Map<string, TaskFacts>();
      for (const row of rows) facts.set(row.task.id, factsOf(row));
      return join(deps.store, threadIds, bindings, facts);
    },
    /**
     * These tasks' verdicts, by task id, reading first the earlier verdicts of
     * any not read yet. A task whose read fails is in `unknown`, so a caller
     * can hold it back rather than show it with verdicts missing.
     */
    async verdicts(
      tasks: readonly TaskRef[],
    ): Promise<{ verdicts: Map<string, TrackerFieldValue[]>; unknown: Set<string> }> {
      const unknown = new Set<string>();
      await carries.carry(tasks).catch((error: unknown) => {
        if (!(error instanceof TrackerError)) throw error;
        const done = deps.store.carriedTaskIds(tasks.map((task) => task.id));
        for (const task of tasks) if (!done.has(task.id)) unknown.add(task.id);
      });
      const verdicts = new Map<string, TrackerFieldValue[]>();
      for (const [taskId, list] of deps.store.verdictsOf(tasks.map((task) => task.id))) {
        verdicts.set(taskId, list.map(toFieldValue));
      }
      return { verdicts, unknown };
    },
    /**
     * Record a verdict, then copy it to Tasks. The store is the record: a copy
     * Tasks misses is retried by `mirrorPending`, one it refuses for good is
     * abandoned, and the returned warning says which. A rerun with the same value and head keeps the first
     * written time.
     */
    async recordVerdict(
      task: TaskRef,
      field: string,
      value: string,
      head: string | null,
    ): Promise<string | null> {
      const at = deps.now();
      deps.store.putVerdict(
        { taskId: task.id, taskKey: task.key, field, value, head, writtenAt: iso(at) },
        at,
      );
      refreshReads();
      try {
        const refusal = await mirrors.copy(task.id, field);
        if (refusal === null) return null;
        return `warning: ${task.key} ${field} not copied to Tasks, which refuses it for good; no retry: ${refusal.message}`;
      } catch (error) {
        if (!(error instanceof TrackerError)) throw error;
        return `warning: ${task.key} ${field} not copied to Tasks yet; the next check retries: ${error.message}`;
      }
    },
  };
}

export type Issues = ReturnType<typeof createIssues>;
