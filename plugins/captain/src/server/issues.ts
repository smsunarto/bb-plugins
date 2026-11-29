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
import { TrackerError, type TrackerBackend, type TrackerFieldValue } from "./tracker.ts";

/**
 * Captain's own record of crew work: which thread works on which task
 * (`issue_threads`), each task's verdicts (`issue_verdicts`) and each crew
 * report (`crew_reports`), all in `data.db`. Every crew read joins those
 * tables with the tracker's task facts (key, title, status and times).
 *
 * Verdicts are Captain's alone: `recordVerdict` writes the store, then copies
 * the field to Tasks, and `mirrorPending` retries a copy Tasks missed on each
 * check pass. Reads never take a verdict from Tasks; Tasks' fields are read
 * only by the backfills.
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

/** A failed backfill retries on its own after this, then every twice this, until it finishes. */
export const ISSUE_BACKFILL_RETRY_MS = 1_000;
/** How many tasks one pass reads comments of to fill report first lines. */
const FIRST_LINE_TASKS_PER_PASS = 5;
/** Failed comment reads after which a task's first lines wait for a reload. */
const FIRST_LINE_ATTEMPTS = 3;
const FIRST_LINE_DEADLINE_MS = 5_000;
/** How many owed verdict copies one pass sends to Tasks. */
const MIRRORS_PER_PASS = 20;
/** Refused copies of one verdict after which it waits for a reload. */
const MIRROR_ATTEMPTS = 3;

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

/**
 * Carry Tasks' attachments and newest notifying reports into Captain's
 * tables: three batched reads, then one transaction for what changed, none
 * when nothing did. Returns the bindings of every thread involved, as stored.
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
  const writes: (() => void)[] = [];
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
 * Copies of Captain's verdicts to the Tasks field, which Tasks keeps until it
 * is no longer the tracker. A copy Tasks refuses is retried on later passes
 * and left until a reload after `MIRROR_ATTEMPTS`, so it cannot hold back the
 * rest.
 */
function createVerdictMirrors(
  deps: Pick<IssuesDeps, "bb" | "store" | "tracker" | "fields" | "now">,
  disposed: () => boolean,
) {
  /** Refused copies per `<task> <field>`. */
  const failures = new Map<string, number>();
  const keyOf = (verdict: IssueVerdict) => bindingKey(verdict.taskId, verdict.field);

  /** Owed copies, oldest first, past the ones Tasks has refused `MIRROR_ATTEMPTS` times. */
  function owed(limit: number): IssueVerdict[] {
    const given = [...failures.values()].filter((count) => count >= MIRROR_ATTEMPTS).length;
    return deps.store
      .unmirroredVerdicts(limit + given)
      .filter((verdict) => (failures.get(keyOf(verdict)) ?? 0) < MIRROR_ATTEMPTS)
      .slice(0, limit);
  }

  /** Copy one verdict to Tasks; marks it copied unless a newer verdict replaced it meanwhile. Throws the tracker's error. */
  async function copy(verdict: IssueVerdict): Promise<void> {
    try {
      await deps.fields.ensure();
      await deps.tracker.setField({
        taskId: verdict.taskId,
        key: verdict.field,
        value: verdict.value,
        head: verdict.head,
      });
    } catch (error) {
      failures.set(keyOf(verdict), (failures.get(keyOf(verdict)) ?? 0) + 1);
      throw error;
    }
    failures.delete(keyOf(verdict));
    deps.store.markVerdictMirrored(verdict, deps.now());
  }

  return {
    copy,
    /** Send Tasks the copies it still owes, a few per call; a missed deadline ends the call. Never throws. */
    async pending(signal?: AbortSignal): Promise<void> {
      try {
        for (const verdict of owed(MIRRORS_PER_PASS)) {
          if (signal?.aborted) return;
          await copy(verdict).catch((error: unknown) => {
            if (!(error instanceof TrackerError) || error.timedOut) throw error;
            deps.bb.log.warn(
              `${verdict.taskKey} ${verdict.field} not copied to Tasks: ${error.message}`,
            );
          });
        }
      } catch (error) {
        if (!disposed() && !signal?.aborted) {
          deps.bb.log.warn(`verdict copies to Tasks wait: ${(error as Error).message}`);
        }
      }
    },
    /** Whether Tasks still owes a copy `pending` will try again. */
    owes(): boolean {
      try {
        return owed(1).length > 0;
      } catch {
        return false;
      }
    },
  };
}

export function createIssues(deps: IssuesDeps) {
  const retryMs = deps.backfillRetryMs ?? ISSUE_BACKFILL_RETRY_MS;
  const firstLineDeadlineMs = deps.firstLineDeadlineMs ?? FIRST_LINE_DEADLINE_MS;
  let running: Promise<void> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let lastError: unknown = null;
  let disposed = false;
  /** Each Captain bind's sequence number, by `<thread> <task>`, so a read begun before it leaves it alone. */
  let binds = 0;
  const boundAt = new Map<string, number>();
  /** Failed comment reads per task, for `fillFirstLines`. */
  const lineFailures = new Map<string, number>();
  const mirrors = createVerdictMirrors(deps, () => disposed);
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
   * Read Tasks once for everything it held: every crew thread's attachments,
   * newest report and task verdicts, then the verdicts of owned tasks no crew
   * thread is on. The writes and the done marker commit together.
   */
  async function backfill(): Promise<void> {
    const { store } = deps;
    const threadIds = store.allCrewThreadIds();
    const rows = threadIds.length === 0 ? [] : await deps.tasks.crewSnapshot(threadIds);
    const covered = new Set(rows.map((row) => row.task.id));
    const owned = await readTrackerVerdicts(
      deps.tracker,
      store
        .allTaskOwners()
        .filter((owner) => !covered.has(owner.taskId))
        .map((owner) => ({ id: owner.taskId, key: owner.taskKey })),
    );
    const crewVerdicts = new Map<string, IssueVerdict[]>();
    for (const row of rows) crewVerdicts.set(row.task.id, trackerVerdicts(row.task, row.fields));
    const at = deps.now();
    store.transaction(() => {
      carry(store, rows, { source: "backfill", full: [], boundSince: () => false }, at);
      for (const verdict of [...[...crewVerdicts.values()].flat(), ...owned]) {
        store.backfillVerdict(verdict, at);
      }
      store.setIssueBackfilled(at);
    });
  }

  const run = async () => {
    try {
      await backfill();
      failures = 0;
      lastError = null;
      refreshReads();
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
        retryMs * Math.min(2, failures),
      );
    } finally {
      running = null;
    }
  };

  /**
   * Start a backfill run unless one runs or it has finished; a reader's call
   * runs a scheduled retry now. Resolves once that run settles; never rejects.
   */
  function ensure(): Promise<void> {
    if (disposed || backfilled()) return Promise.resolve();
    if (running !== null) return running;
    if (retry !== null) clearTimeout(retry);
    retry = null;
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
  ): Promise<{ rows: TasksCrewRow[]; bindings: IssueThread[] }> {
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
    ensure,
    ready,
    mirrorPending: mirrors.pending,
    owesMirrors: mirrors.owes,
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
      const { rows, bindings } = await sync(threadIds, changedSince, signal);
      const facts = new Map<string, TaskFacts>();
      for (const row of rows) facts.set(row.task.id, factsOf(row));
      return join(deps.store, threadIds, bindings, facts);
    },
    /** These tasks' verdicts, by task id, once the backfill has filled them. */
    async verdicts(taskIds: readonly string[]): Promise<Map<string, TrackerFieldValue[]>> {
      await ready();
      const byTask = new Map<string, TrackerFieldValue[]>();
      for (const [taskId, list] of deps.store.verdictsOf(taskIds)) {
        byTask.set(taskId, list.map(toFieldValue));
      }
      return byTask;
    },
    /**
     * Carry these tasks' verdicts from Tasks where none is on record, as when
     * a Captain comes to own a task it never ran crew on; a verdict Captain
     * recorded stays as it is. Throws the tracker's error.
     */
    async backfillVerdicts(tasks: readonly TaskRef[]): Promise<void> {
      const verdicts = await readTrackerVerdicts(deps.tracker, tasks);
      if (verdicts.length === 0) return;
      const at = deps.now();
      deps.store.transaction(() => {
        for (const verdict of verdicts) deps.store.backfillVerdict(verdict, at);
      });
      refreshReads();
    },
    /**
     * Record a verdict, then copy it to Tasks. The store is the record: a copy
     * Tasks refuses or misses is retried by `mirrorPending`, and the returned
     * warning says so. A rerun with the same value and head keeps the first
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
      const recorded = deps.store
        .verdictsOf([task.id])
        .get(task.id)
        ?.find((verdict) => verdict.field === field);
      if (recorded === undefined) return null;
      try {
        await mirrors.copy(recorded);
        return null;
      } catch (error) {
        if (!(error instanceof TrackerError)) throw error;
        return `warning: ${task.key} ${field} not copied to Tasks yet; the next check retries: ${error.message}`;
      }
    },
    /**
     * Read the first line of reports carried without one, newest first and a
     * few tasks per call, each read under a deadline; a read that misses it
     * ends the call. A task whose comments fail to read is retried on later
     * calls, and left until a reload after `FIRST_LINE_ATTEMPTS`, so it
     * cannot hold back newer reports. Never throws.
     */
    async fillFirstLines(signal?: AbortSignal): Promise<void> {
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
        if (!disposed && !signal?.aborted) {
          deps.bb.log.warn(`report first lines not read: ${(error as Error).message}`);
        }
      }
    },
  };
}

export type Issues = ReturnType<typeof createIssues>;
