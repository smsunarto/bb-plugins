import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { crewTag } from "../contract/rpc.ts";
import { rungOfPresetName } from "./ladder.ts";
import { roleOfPreset, ROLE_SPECS, VERDICT_FIELDS } from "./roles.ts";
import type {
  IssueThread,
  IssueThreadInput,
  IssueThreadSource,
  IssueVerdict,
  ReportDelivery,
  Store,
} from "./store.ts";
import type { CrewRow as TasksCrewRow, TasksCrewRuntime } from "./tasks-client.ts";
import type { TrackerBackend, TrackerFieldValue } from "./tracker.ts";

/**
 * Captain's own record of crew work: which thread works on which task
 * (`issue_threads`), each task's verdicts (`issue_verdicts`) and each crew
 * report (`crew_reports`), all in `data.db`. Every crew read joins those
 * tables with the tracker's task facts (key, title, status and times).
 *
 * While crew still report with `bb tasks comment --notify-parent` and Tasks
 * still backs the tracker, each read first syncs from Tasks' `crewSnapshot`:
 * one call, as before, that carries the old path's attachments, their live
 * status, and the newest notifying report with its delivery state into the
 * tables, and returns the task facts. Verdicts are Captain's own: `verdict`
 * writes them, and the one-time backfill carried what Tasks held before.
 */

/** The live status Captain records when Tasks no longer has a thread on a task it once had. */
export const DETACHED = "detached";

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

export type IssuesDeps = {
  bb: Pick<BbPluginApi, "log" | "rpc">;
  store: Store;
  tasks: Pick<TasksCrewRuntime, "crewSnapshot">;
  tracker: Pick<TrackerBackend, "getTaskFields" | "listComments">;
  now: () => number;
};

const ms = (iso: string): number => Date.parse(iso) || 0;
const iso = (at: number): string => new Date(at).toISOString();

/**
 * A failed backfill is retried after this delay, doubling per failure up to
 * the cap. Readers refuse until it finishes, so the cap stays short.
 */
export const ISSUE_BACKFILL_RETRY_MS = 5_000;
const ISSUE_BACKFILL_RETRY_MAX_MS = 60_000;
/** How many tasks one pass reads comments of to fill report first lines. */
const FIRST_LINE_TASKS_PER_PASS = 5;
/** Failed comment reads after which a task's first lines wait for a reload. */
const FIRST_LINE_ATTEMPTS = 3;

function isVerdictField(key: string): boolean {
  return Object.hasOwn(VERDICT_FIELDS, key);
}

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

/**
 * Carry Tasks' attachments and newest notifying reports into Captain's
 * tables, writing only what changed. A thread read in full that Tasks no
 * longer has on a task is marked detached, unless Captain bound it after the
 * read began.
 */
function carry(
  deps: IssuesDeps,
  rows: readonly TasksCrewRow[],
  options: {
    source: IssueThreadSource;
    full: readonly string[];
    /** Whether Captain bound this `<thread> <task>` after the read began, so the read predates it. */
    boundSince: (key: string) => boolean;
  },
): void {
  deps.store.transaction(() => carryRows(deps, rows, options));
}

/** A rung a preset name or the thread's role row names: `Captain Review · 2`, else the recorded rung. */
function rungOf(store: Store, threadId: string, presetName: string): number | null {
  if (/ · \d+$/u.test(presetName.trim())) return rungOfPresetName(presetName);
  return store.crewRole(threadId)?.rung ?? null;
}

function carryRows(
  deps: IssuesDeps,
  rows: readonly TasksCrewRow[],
  options: Parameters<typeof carry>[2],
): void {
  const { store } = deps;
  const at = deps.now();
  const known = new Map<string, IssueThread>();
  const threadIds = new Set([...rows.map((row) => row.threadId), ...options.full]);
  for (const binding of store.issueThreadsOf([...threadIds])) {
    known.set(`${binding.threadId} ${binding.taskId}`, binding);
  }
  const seen = new Set<string>();
  for (const row of rows) {
    const key = `${row.threadId} ${row.task.id}`;
    seen.add(key);
    const existing = known.get(key);
    const attachedAt = ms(row.attachedAt);
    const updatedAt = ms(row.updatedAt);
    if (
      existing === undefined ||
      existing.taskKey !== row.task.key ||
      existing.presetName !== row.presetName ||
      existing.liveStatus !== row.liveStatus ||
      existing.attachedAt !== attachedAt ||
      existing.updatedAt !== updatedAt
    ) {
      store.mirrorIssueThread({
        threadId: row.threadId,
        taskId: row.task.id,
        taskKey: row.task.key,
        captainId: store.crewRole(row.threadId)?.captainId ?? null,
        role: store.crewRole(row.threadId)?.role ?? roleOfPreset(row.presetName),
        rung: rungOf(store, row.threadId, row.presetName),
        presetName: row.presetName,
        liveStatus: row.liveStatus,
        source: options.source,
        attachedAt,
        updatedAt,
      });
    }
    const comment = row.lastNotifyingComment;
    if (comment !== null) {
      store.mirrorReport(
        {
          commentId: comment.id,
          threadId: row.threadId,
          taskId: row.task.id,
          taskKey: row.task.key,
          createdAt: ms(comment.createdAt),
          notify: true,
          delivery: {
            state: comment.delivery.state,
            ...(comment.delivery.reason === undefined ? {} : { reason: comment.delivery.reason }),
          },
        },
        at,
      );
    }
  }
  const full = new Set(options.full);
  for (const [key, binding] of known) {
    if (seen.has(key) || !full.has(binding.threadId)) continue;
    if (binding.liveStatus === DETACHED || options.boundSince(key)) continue;
    store.mirrorIssueThread({ ...binding, liveStatus: DETACHED, updatedAt: at });
  }
}

/** Join Captain's bindings, verdicts and reports for `threadIds` with the tasks one read gave facts for. */
function join(
  store: Store,
  threadIds: readonly string[],
  facts: ReadonlyMap<string, TaskFacts>,
): CrewRow[] {
  const bindings = store
    .issueThreadsOf(threadIds)
    .filter((binding) => binding.liveStatus !== DETACHED && facts.has(binding.taskId));
  const verdicts = store.verdictsOf(bindings.map((binding) => binding.taskId));
  const reports = new Map(
    store
      .latestReports(bindings.map((binding) => binding.threadId))
      .map((report) => [`${report.threadId} ${report.taskId}`, report]),
  );
  return bindings.flatMap((binding): CrewRow[] => {
    const fact = facts.get(binding.taskId);
    if (fact === undefined) return [];
    const report = reports.get(`${binding.threadId} ${binding.taskId}`);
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

/** The first line of a report body, as the Captain reads it. */
export function reportFirstLine(body: string): string {
  return (
    body
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? ""
  );
}

export function createIssues(deps: IssuesDeps) {
  let running: Promise<void> | null = null;
  let failures = 0;
  let retryAt = 0;
  let lastError: unknown = null;
  /** Each Captain bind's sequence number, by `<thread> <task>`, so a read begun before it leaves it alone. */
  let binds = 0;
  const boundAt = new Map<string, number>();
  /** Failed comment reads per task, for `fillFirstLines`. */
  const lineFailures = new Map<string, number>();

  /** Read Tasks once and carry everything it held into the tables; marks done only at the end. */
  async function backfill(): Promise<void> {
    const { store } = deps;
    const threadIds = store.allCrewThreadIds();
    const rows = threadIds.length === 0 ? [] : await deps.tasks.crewSnapshot(threadIds);
    carry(deps, rows, { source: "backfill", full: [], boundSince: () => false });
    const at = deps.now();
    const covered = new Set<string>();
    for (const row of rows) {
      if (covered.has(row.task.id)) continue;
      covered.add(row.task.id);
      backfillVerdicts(store, row.task, row.fields, at);
    }
    // Owned tasks no crew thread is on: their verdicts come from the task itself.
    const owned = new Map<string, string>();
    for (const owner of store.allTaskOwners()) {
      if (!covered.has(owner.taskId)) owned.set(owner.taskId, owner.taskKey);
    }
    if (owned.size > 0) {
      for (const [taskId, values] of await deps.tracker.getTaskFields([...owned.keys()])) {
        const key = owned.get(taskId);
        if (key !== undefined) backfillVerdicts(store, { id: taskId, key }, values, at);
      }
    }
    store.setIssueBackfilled(deps.now());
  }

  const run = async () => {
    try {
      await backfill();
      failures = 0;
      lastError = null;
    } catch (error) {
      failures += 1;
      lastError = error;
      retryAt =
        deps.now() +
        Math.min(ISSUE_BACKFILL_RETRY_MAX_MS, ISSUE_BACKFILL_RETRY_MS * 2 ** (failures - 1));
      deps.bb.log.warn(`issue backfill from Tasks failed: ${(error as Error).message}`);
    } finally {
      running = null;
      const tags = deps.store.liveCaptains().map((captain) => crewTag(captain.threadId));
      if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
    }
  };

  /** Start a backfill run when one is due; resolves once it settles, at once while waiting to retry. */
  function ensure(): Promise<void> {
    if (deps.store.issueBackfilled()) return Promise.resolve();
    if (running !== null) return running;
    if (failures > 0 && deps.now() < retryAt) return Promise.resolve();
    running = run();
    return running;
  }

  /**
   * Resolves once the backfill has run to the end. A reader that would show
   * verdicts from unfilled tables gets the backfill's Tasks failure instead,
   * as it got Tasks' failure before the tables existed.
   */
  async function ready(): Promise<void> {
    if (deps.store.issueBackfilled()) return;
    await ensure();
    if (deps.store.issueBackfilled()) return;
    throw lastError ?? new Error("issue backfill from Tasks has not finished");
  }

  return {
    ensure,
    ready,
    /** Record that Captain attached `threadId` to a task; every Captain attach comes through here. */
    bind(binding: IssueThreadInput): void {
      deps.store.bindIssueThread(binding);
      boundAt.set(`${binding.threadId} ${binding.taskId}`, ++binds);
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
      if (threadIds.length === 0) return [];
      const began = binds;
      const rows = await deps.tasks.crewSnapshot(threadIds, changedSince, signal);
      signal?.throwIfAborted();
      carry(deps, rows, {
        source: "tasks",
        full: changedSince === undefined ? threadIds : [],
        boundSince: (key) => (boundAt.get(key) ?? 0) > began,
      });
      const facts = new Map<string, TaskFacts>();
      for (const row of rows) facts.set(row.task.id, factsOf(row));
      return join(deps.store, threadIds, facts);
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
     * Read the first line of reports carried without one, newest first and a
     * few tasks per call. A task whose comments fail to read is retried on
     * later calls, and left until a reload after `FIRST_LINE_ATTEMPTS`, so it
     * cannot hold back newer reports. Never throws.
     */
    async fillFirstLines(signal?: AbortSignal): Promise<void> {
      const given = [...lineFailures].flatMap(([taskId, failures]) =>
        failures >= FIRST_LINE_ATTEMPTS ? [taskId] : [],
      );
      const pending = deps.store.reportsWithoutFirstLine(50, given);
      const byTask = new Map<string, typeof pending>();
      for (const report of pending) {
        const list = byTask.get(report.taskId) ?? [];
        list.push(report);
        byTask.set(report.taskId, list);
      }
      for (const [taskId, reports] of [...byTask].slice(0, FIRST_LINE_TASKS_PER_PASS)) {
        if (signal?.aborted) return;
        try {
          const comments = await deps.tracker.listComments(taskId);
          const bodies = new Map(comments.map((comment) => [comment.id, comment.body]));
          for (const report of reports) {
            if (report.commentId === null) continue;
            // A comment Tasks no longer has gets an empty line, so it is not read again.
            deps.store.setReportFirstLine(
              report.id,
              reportFirstLine(bodies.get(report.commentId) ?? ""),
            );
          }
          lineFailures.delete(taskId);
        } catch (error) {
          lineFailures.set(taskId, (lineFailures.get(taskId) ?? 0) + 1);
          deps.bb.log.warn(
            `report first lines for ${taskId} not read: ${(error as Error).message}`,
          );
        }
      }
    },
  };
}

/** Carry a task's verdict fields from the tracker, the tuple as it stored them. */
function backfillVerdicts(
  store: Store,
  task: { id: string; key: string },
  fields: readonly TrackerFieldValue[],
  at: number,
): void {
  for (const field of fields) {
    if (!isVerdictField(field.key)) continue;
    store.backfillVerdict(
      {
        taskId: task.id,
        taskKey: task.key,
        field: field.key,
        value: field.value,
        head: field.head,
        writtenAt: field.writtenAt,
      },
      at,
    );
  }
}

export type Issues = ReturnType<typeof createIssues>;
