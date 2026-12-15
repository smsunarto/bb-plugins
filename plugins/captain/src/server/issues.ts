import { mapLimit } from "./deadline.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeTasksTag, crewTag } from "../contract/rpc.ts";
import { presetRung } from "./ladder.ts";
import { roleOfPreset, ROLE_SPECS } from "./roles.ts";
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
import type { CrewRow as TasksCrewRow, TaskFieldValue, TasksClient } from "./tasks-client.ts";

/**
 * Captain's own record of crew work: which thread works on which task
 * (`issue_threads`), each task's verdicts (`issue_verdicts`) and each crew
 * report (`crew_reports`), all in `data.db`. Every crew read joins those
 * tables with Tasks' task facts (key, title, status and times).
 *
 * Verdicts live in Captain's store alone (`issue_verdicts`). While crew still
 * report with `bb tasks comment --notify-parent`, each read syncs from Tasks'
 * `crewSnapshot`: carrying the old path's attachments, their live status, and
 * the newest notifying report with its delivery state into the tables, and
 * returning the task facts.
 */

export { DETACHED };

/** A task as a crew read shows it, from Tasks. */
export type CrewTask = {
  parentId?: string | null;
  url?: string | null;
  priority?: string;
  id: string;
  projectId?: string;
  key: string;
  title: string;
  status: string;
  statusChangedAt?: string;
  updatedAt: string;
};

/** One crew thread on one task: Captain's binding, verdicts and report, with Tasks' task. */
export type CrewRow = {
  threadId: string;
  presetName: string;
  liveStatus: string;
  /** ISO times, as Tasks gives them. */
  attachedAt: string;
  updatedAt: string;
  task: CrewTask;
  parentTask: { updatedAt: string } | null;
  fields: TaskFieldValue[];
  lastNotifyingComment: { id: string; createdAt: string; delivery: ReportDelivery } | null;
};

/** A task's facts from one Tasks read, with its parent's update time. */
type TaskFacts = { task: CrewTask; parentUpdatedAt: string | null };

/** A task by its id and key. */
type TaskRef = { id: string; key: string };

export type IssuesDeps = {
  bb: Pick<BbPluginApi, "log" | "rpc" | "onDispose">;
  store: Store;
  tasks: Pick<TasksClient, "crewSnapshot" | "nativeCrew" | "forCaptain">;
  now: () => number;
};

function missingTask(error: unknown) {
  if (
    error instanceof Error &&
    (error.cause as { code?: string } | undefined)?.code === "not_found"
  )
    return null;
  throw error;
}
const ms = (iso: string): number => Date.parse(iso) || 0;
const iso = (at: number): string => new Date(at).toISOString();
const bindingKey = (threadId: string, taskId: string) => `${threadId} ${taskId}`;

function factsOf(row: TasksCrewRow): TaskFacts {
  const { id, key, title, status, updatedAt, projectId, parentId, url, priority, statusChangedAt } =
    row.task;
  return {
    task: {
      id,
      key,
      title,
      status,
      updatedAt,
      ...(projectId === undefined ? {} : { projectId }),
      ...(parentId ? { parentId } : {}),
      ...(url !== undefined ? { url } : {}),
      ...(priority ? { priority } : {}),
      ...(statusChangedAt === undefined ? {} : { statusChangedAt }),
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
  lifecycleSince: (threadId: string) => boolean;
};

/** A Tasks attachment as Captain mirrors it, with the role row on record. */
const mirroredBinding = (
  row: TasksCrewRow,
  role: CrewRole | null | undefined,
  source: IssueThreadSource,
): IssueThread => ({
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
});

/** Whether mirroring `next` changes `existing`: Tasks' columns differ, or a gap on record would fill. */
const mirrorChanges = (existing: IssueThread | undefined, next: IssueThread): boolean =>
  existing === undefined ||
  existing.taskKey !== next.taskKey ||
  existing.presetName !== next.presetName ||
  existing.liveStatus !== next.liveStatus ||
  existing.attachedAt !== next.attachedAt ||
  existing.updatedAt !== next.updatedAt ||
  (existing.captainId === null && next.captainId !== null) ||
  (existing.role === null && next.role !== null) ||
  (existing.rung === null && next.rung !== null);

/** Whether carrying `delivery` changes a report on record; a settled delivery never moves back. */
function deliveryChanges(existing: CrewReport | undefined, delivery: ReportDelivery): boolean {
  if (existing === undefined) return true;
  const was = existing.delivery;
  if (was && FINAL_DELIVERY.has(was.state) && !FINAL_DELIVERY.has(delivery.state)) return false;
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
    if (existing.binding && options.lifecycleSince(row.threadId)) {
      next.liveStatus = existing.binding.liveStatus;
      next.updatedAt = existing.binding.updatedAt;
    }
    if (mirrorChanges(existing.binding, next)) writes.push(() => store.mirrorIssueThread(next));
  }
  const comment = row.lastNotifyingComment;
  if (!comment) return writes;
  const delivery: ReportDelivery = {
    state: comment.delivery.state,
    ...(comment.delivery.reason === undefined ? {} : { reason: comment.delivery.reason }),
  };
  if (deliveryChanges(existing.report, delivery))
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
 * Carry Tasks' attachments and newest notifying reports into Captain's tables:
 * three batched reads, then one transaction for what changed, none when nothing
 * did. Returns the bindings of every thread involved, as stored.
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
    if (
      seen.has(key) ||
      !full.has(binding.threadId) ||
      binding.liveStatus === DETACHED ||
      options.boundSince(key) ||
      options.lifecycleSince(binding.threadId)
    )
      continue;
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
    (b) => wanted.has(b.threadId) && b.liveStatus !== DETACHED && facts.has(b.taskId),
  );
  if (live.length === 0) return [];
  const verdicts = store.verdictsOf(live.map((b) => b.taskId));
  const reports = new Map(
    store
      .latestReports(live.map((b) => b.threadId))
      .map((r) => [bindingKey(r.threadId, r.taskId), r]),
  );
  return live.flatMap((b): CrewRow[] => {
    const fact = facts.get(b.taskId);
    if (!fact) return [];
    const r = reports.get(bindingKey(b.threadId, b.taskId));
    return [
      {
        threadId: b.threadId,
        presetName: b.presetName ?? (b.role === null ? "" : ROLE_SPECS[b.role].label),
        liveStatus: b.liveStatus ?? "starting",
        attachedAt: iso(b.attachedAt),
        updatedAt: iso(b.updatedAt),
        task: fact.task,
        parentTask: fact.parentUpdatedAt === null ? null : { updatedAt: fact.parentUpdatedAt },
        fields: (verdicts.get(b.taskId) ?? []).map(toFieldValue),
        lastNotifyingComment:
          r?.commentId && r.delivery
            ? { id: r.commentId, createdAt: iso(r.createdAt), delivery: r.delivery }
            : null,
      },
    ];
  });
}

const toFieldValue = ({ field: key, value, head, writtenAt }: IssueVerdict): TaskFieldValue => ({
  key,
  value,
  head,
  writtenAt,
});

/** One Tasks crew read and the bindings of its threads as stored after it. */
type Synced = { rows: TasksCrewRow[]; bindings: IssueThread[] };

/**
 * A changed-since read, plus the tasks whose verdict Captain wrote after
 * `changedSince` though Tasks reports them unchanged: one more read of just
 * their threads.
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

export function liveStatusFromThread(thread: {
  archivedAt?: unknown;
  deletedAt?: unknown;
  status: string;
}) {
  if (thread.archivedAt != null) return "archived";
  if (thread.deletedAt != null) return "completed";
  return thread.status === "error"
    ? "failed"
    : thread.status === "active" || thread.status === "stopping"
      ? "working"
      : thread.status === "pending" || thread.status === "starting"
        ? "starting"
        : "idle";
}

async function fillMissingTasks(
  scoped: TasksClient,
  missing: readonly string[],
  facts: Map<string, TaskFacts>,
  fetchTask: (id: string) => Promise<CrewTask | null>,
  signal?: AbortSignal,
  deniedProjects?: Map<string, string>,
): Promise<void> {
  if (missing.length === 0) return;
  if (scoped.snapshotTasks) {
    const loaded = await scoped.snapshotTasks(missing, signal, deniedProjects);
    for (const [id, task] of loaded) facts.set(id, { task, parentUpdatedAt: null });
    return;
  }
  await mapLimit(
    missing,
    4,
    async (id) => {
      const task = await fetchTask(id);
      if (task) facts.set(id, { task, parentUpdatedAt: null });
    },
    signal,
  );
}

async function fillParentTimes(
  facts: Map<string, TaskFacts>,
  fetchTask: (id: string) => Promise<CrewTask | null>,
  signal?: AbortSignal,
): Promise<void> {
  const parents = new Map<string, TaskFacts[]>();
  for (const fact of facts.values()) {
    const parent = fact.task.parentId;
    if (!parent || fact.parentUpdatedAt) continue;
    const children = parents.get(parent) ?? [];
    children.push(fact);
    parents.set(parent, children);
  }
  await mapLimit(
    [...parents],
    4,
    async ([id, children]) => {
      const parent = facts.get(id)?.task ?? (await fetchTask(id));
      if (parent) for (const child of children) child.parentUpdatedAt = parent.updatedAt;
    },
    signal,
  );
}

export function createIssues(deps: IssuesDeps) {
  let disposed = false;
  /** Each Captain bind's sequence number, by `<thread> <task>`, so a read begun before it leaves it alone. */
  let binds = 0;
  const boundAt = new Map<string, number>();
  // Events can land in the same millisecond as a snapshot, even without changing the stored status.
  let lifecycleSeq = 0;
  const lifecycleAt = new Map<string, number>();
  const lifecycleVersion = (threadId: string) => lifecycleAt.get(threadId) ?? 0;
  deps.bb.onDispose(() => {
    disposed = true;
  });

  /** Refresh every live Captain's crew and active-task reads; never throws. */
  function refreshReads(): void {
    try {
      const tags = deps.store
        .liveCaptainIdentities()
        .flatMap((captain) => [crewTag(captain.threadId), activeTasksTag(captain.threadId)]);
      if (tags.length > 0) deps.bb.rpc.experimental_invalidate(tags);
    } catch (error) {
      if (!disposed) deps.bb.log.warn(`issue reads not refreshed: ${(error as Error).message}`);
    }
  }

  /** One Tasks crew read, carried into the tables; the bindings of `threadIds` as stored after it. */
  async function sync(
    threadIds: readonly string[],
    changedSince?: string,
    signal?: AbortSignal,
    captainId?: string,
    deniedProjects?: Map<string, string>,
  ): Promise<Synced> {
    if (threadIds.length === 0) return { rows: [], bindings: [] };
    const began = binds;
    const beganLifecycle = lifecycleSeq;
    const tasks = (captainId && deps.tasks.forCaptain?.(captainId)) || deps.tasks;
    const native = await tasks.nativeCrew?.(threadIds, signal, deniedProjects);
    const rows = native?.rows ?? (await tasks.crewSnapshot(threadIds, changedSince, signal));
    signal?.throwIfAborted();
    const bindings = deps.store.native
      ? deps.store.issueThreadsOf(threadIds)
      : carry(
          deps.store,
          rows,
          {
            source: "tasks",
            full: changedSince === undefined && native?.complete !== false ? threadIds : [],
            boundSince: (key) => (boundAt.get(key) ?? 0) > began,
            lifecycleSince: (threadId) => lifecycleVersion(threadId) > beganLifecycle,
          },
          deps.now(),
        );
    return { rows, bindings };
  }

  return {
    lifecycleVersion,
    register(bb: Pick<BbPluginApi, "events">) {
      // Local bookkeeping continues while maintenance drains crew.
      const set = (id: string, status: string) => {
        lifecycleAt.set(id, ++lifecycleSeq);
        deps.store.setIssueThreadLiveStatus(id, status, deps.now());
      };
      bb.events.on("thread.archived", ({ thread }) => set(thread.id, "archived"));
      bb.events.on("thread.deleted", ({ thread }) => set(thread.id, "completed"));
      bb.events.on("thread.unarchived", ({ thread }) =>
        set(thread.id, liveStatusFromThread(thread)),
      );
      bb.events.on("thread.active", ({ thread }) => set(thread.id, "working"));
      bb.events.on("thread.idle", ({ thread }) => set(thread.id, "idle"));
      bb.events.on("thread.failed", ({ thread }) => set(thread.id, "failed"));
    },
    /** Record that Captain attached `threadId` to a task; every Captain attach comes through here. */
    bind(binding: IssueThread): void {
      deps.store.bindIssueThread(binding);
      boundAt.set(bindingKey(binding.threadId, binding.taskId), ++binds);
    },
    /** Carry what Tasks records for these threads into the tables. Throws `TasksError`. */
    async carryCrew(
      threadIds: readonly string[],
      captainId?: string,
      signal?: AbortSignal,
    ): Promise<void> {
      if (!deps.store.native) await sync(threadIds, undefined, signal, captainId);
    },
    /**
     * The crew rows of `threadIds`: one Tasks sync, then Captain's tables. Takes
     * `crewSnapshot`'s arguments and fails with its `TasksError`. With
     * `changedSince`, only the tasks Tasks reports changed since then.
     */
    async read(
      threadIds: readonly string[],
      changedSince?: string,
      signal?: AbortSignal,
      captainId?: string,
      deniedProjects?: Map<string, string>,
    ): Promise<CrewRow[]> {
      const read = await sync(threadIds, changedSince, signal, captainId, deniedProjects);
      const { rows, bindings } =
        changedSince === undefined
          ? read
          : await withVerdictChanges(
              deps.store,
              (ids, since, abort) => sync(ids, since, abort, captainId),
              threadIds,
              changedSince,
              read,
              signal,
            );
      const facts = new Map<string, TaskFacts>();
      for (const row of rows) facts.set(row.task.id, factsOf(row));
      if (deps.store.native && captainId && deps.tasks.forCaptain) {
        const scoped = deps.tasks.forCaptain(captainId);
        const fetchTask = (id: string) =>
          (scoped.snapshotTask?.(id) ?? scoped.getTask(id)).catch(missingTask);
        const missing = [
          ...new Set(
            bindings
              .filter(
                (b) =>
                  b.captainId === captainId && b.liveStatus !== DETACHED && !facts.has(b.taskId),
              )
              .map((b) => b.taskId),
          ),
        ];
        await fillMissingTasks(scoped, missing, facts, fetchTask, signal, deniedProjects);
        signal?.throwIfAborted();
        await fillParentTimes(facts, fetchTask, signal);
        signal?.throwIfAborted();
        const links = new Map(rows.map((row) => [bindingKey(row.threadId, row.task.id), row]));
        const times = new Map(
          deps.store
            .reportTimes(threadIds)
            .map((row) => [bindingKey(row.threadId, row.taskId), row.at]),
        );
        const local = deps.store
          .issueThreadsOf(threadIds)
          .filter((b) => b.captainId === captainId)
          .map((b) => {
            const key = bindingKey(b.threadId, b.taskId);
            const link = links.get(key);
            return Object.assign({}, b, {
              attachedAt: Math.max(b.attachedAt, link ? ms(link.attachedAt) : 0),
              updatedAt: Math.max(b.updatedAt, link ? ms(link.updatedAt) : 0, times.get(key) ?? 0),
            });
          });
        return join(deps.store, threadIds, local, facts);
      }
      return join(deps.store, threadIds, bindings, facts);
    },
    /** These tasks' verdicts from Captain's store, by task id. */
    verdicts: (tasks: readonly TaskRef[]): Map<string, TaskFieldValue[]> =>
      new Map(
        [...deps.store.verdictsOf(tasks.map((task) => task.id))].map(([taskId, list]) => [
          taskId,
          list.map(toFieldValue),
        ]),
      ),
    /** Record a verdict in Captain's store; a rerun with the same value and head keeps the first written time. */
    recordVerdict(task: TaskRef, field: string, value: string, head: string | null): void {
      const at = deps.now();
      deps.store.putVerdict(
        { taskId: task.id, taskKey: task.key, field, value, head, writtenAt: iso(at) },
        at,
      );
      refreshReads();
    },
  };
}

export type Issues = ReturnType<typeof createIssues>;
