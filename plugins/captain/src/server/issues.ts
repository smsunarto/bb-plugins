import { mapLimit } from "./deadline.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeTasksTag, crewTag } from "../contract/rpc.ts";
import { ROLE_SPECS } from "../core/roles.ts";
import {
  DETACHED,
  type IssueThread,
  type IssueVerdict,
  type ReportDelivery,
  type Store,
} from "./store.ts";
import type { CrewRow as TasksCrewRow, TaskFieldValue, TasksClient } from "./tasks-client.ts";

/**
 * Captain's own record of crew work: which thread works on which task
 * (`issue_threads`), each task's verdicts (`issue_verdicts`) and each crew
 * report (`crew_reports`), all in `data.db`. Every crew read joins those
 * tables with the task facts Linear holds (key, title, status and times).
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
  statusChangedAt?: string | null;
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
  tasks: Pick<TasksClient, "forCaptain">;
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

const toFieldValue = ({
  field: key,
  value,
  head,
  writtenAt,
  recordedAt,
}: IssueVerdict): TaskFieldValue => ({
  key,
  value,
  head,
  writtenAt,
  ...(recordedAt === undefined ? {} : { recordedAt }),
});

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
  scoped: Pick<TasksClient, "snapshotTasks">,
  missing: readonly string[],
  facts: Map<string, TaskFacts>,
  signal?: AbortSignal,
  deniedProjects?: Map<string, string>,
): Promise<void> {
  if (missing.length === 0) return;
  const loaded = await scoped.snapshotTasks(missing, signal, deniedProjects);
  for (const [id, task] of loaded) facts.set(id, { task, parentUpdatedAt: null });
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
    bind: (binding: IssueThread): void => deps.store.bindIssueThread(binding),
    /** Whether a failed `read` only means that Tasks is still loading the Captain's tasks. */
    stillLoading: (captainId: string, error: unknown): boolean =>
      deps.tasks.forCaptain(captainId).crewLoading(error),
    /** The crew rows of `threadIds` on `captainId`'s tasks. Throws `TasksError`. */
    async read(
      threadIds: readonly string[],
      captainId: string,
      signal?: AbortSignal,
      deniedProjects?: Map<string, string>,
    ): Promise<CrewRow[]> {
      if (threadIds.length === 0) return [];
      const scoped = deps.tasks.forCaptain(captainId);
      const { rows } = await scoped.nativeCrew(threadIds, signal, deniedProjects);
      signal?.throwIfAborted();
      const facts = new Map<string, TaskFacts>();
      for (const row of rows) facts.set(row.task.id, factsOf(row));
      const fetchTask = (id: string) => scoped.snapshotTask(id).catch(missingTask);
      const missing = [
        ...new Set(
          deps.store
            .issueThreadsOf(threadIds)
            .filter(
              (b) => b.captainId === captainId && b.liveStatus !== DETACHED && !facts.has(b.taskId),
            )
            .map((b) => b.taskId),
        ),
      ];
      await fillMissingTasks(scoped, missing, facts, signal, deniedProjects);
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
