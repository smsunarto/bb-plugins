import type { CommandDeps } from "./commands/deps.ts";
import { listChildren, rawCrewMetadata, parseCrewMetadata, isActive } from "./crew.ts";
import type { Manifest } from "./store/references.ts";
import type { TasksTask } from "./tasks-client.ts";

export async function sessions({ bb, store }: CommandDeps) {
  const groups = [];
  for (const captain of store.liveCaptains()) {
    const threads = await listChildren(bb, captain.threadId, false);
    const ids = threads.map((t) => t.id);
    const metadata = new Map((await rawCrewMetadata(bb, ids)).map((r) => [r.threadId, r.metadata]));
    const held = new Set(
      store
        .heldFallbacks(ids)
        .filter((f) => !f.holdReleased)
        .map((f) => f.failedThreadId),
    );
    const roles = store.crewRolesOf(captain.threadId);
    const crew = threads.map((t) => {
      const raw = metadata.get(t.id);
      const meta = parseCrewMetadata(raw);
      if (raw?.["crew"] && meta?.captainId !== captain.threadId)
        throw new Error("ambiguous crew metadata " + t.id);
      const role = roles.find((r) => r.threadId === t.id);
      const active =
        isActive(t.status) ||
        t.queuedWork !== "none" ||
        t.activity.activeBackgroundAgentCount +
          t.activity.activeBackgroundCommandCount +
          t.activity.activeWorkflowCount >
          0 ||
        t.hasPendingInteraction ||
        t.status === "error" ||
        ["running", "working", "blocked", "queued", "errored"].includes(t.status);
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        queued: t.queuedWork,
        blocked: t.hasPendingInteraction,
        active,
        held: held.has(t.id),
        role: role?.role ?? meta?.role,
        due: role?.reportDueSince,
        meta,
        original: raw?.["crew"],
      };
    });
    groups.push({ captain, crew, roles });
  }
  return groups;
}

export async function inventory(d: CommandDeps, groups?: Awaited<ReturnType<typeof sessions>>) {
  const { store, tasks } = d;
  groups ??= await sessions(d);
  const rows = store.cutover.inventory();
  const blockers: string[] = [];
  const frozen = store.maintenance().enabled;
  const crew = groups.flatMap((g) => g.crew);
  const ids = new Set([
    ...crew.map((c) => c.id),
    ...groups.flatMap((g) => g.roles.map((r) => r.threadId)),
  ]);
  const liveIds = new Set(ids);
  for (const r of [...rows.links, ...rows.pending_adoptions, ...rows.crew_reports])
    if (r.thread_id) ids.add(r.thread_id);
  const snapshots = store.native ? [] : await tasks.crewSnapshot([...ids]);
  const pending = snapshots.filter((s) => s.lastNotifyingComment?.delivery.state === "pending");
  collectBlockers(rows, crew, pending, frozen, blockers);
  const { dependencies, add } = edges();
  const byKey = knownKeys(rows);
  snapshotEdges(snapshots, byKey, liveIds, add);
  for (const c of crew) if (c.meta) add("pending_crew", c.meta.taskId, c.meta.taskKey);
  if (!store.native && groups.length) await closedParents(tasks, groups, byKey, add, blockers);
  await localEdges(d, rows, byKey, liveIds, add);
  const leases = { guarded: store.guardedCount(), activity: store.activityIds() };
  if (leases.guarded || leases.activity.length)
    blockers.push("active leases " + JSON.stringify(leases));
  const { phase, tasksMode, rollback_closed_at } = store.cutover.state();
  return {
    phase,
    tasksMode,
    rollback_closed_at,
    ...rows,
    frozen,
    leases,
    captains: groups.map((g) => g.captain.threadId),
    crew_roles: groups.flatMap((g) => g.roles),
    crew,
    legacyPending: pending.map((r) => r.threadId),
    dependencies,
    blockers,
    drained: !blockers.length,
  };
}

type Groups = Awaited<ReturnType<typeof sessions>>;
type Rows = ReturnType<CommandDeps["store"]["cutover"]["inventory"]>;
type Add = ReturnType<typeof edges>["add"];
function collectBlockers(
  rows: Rows,
  crew: Groups[number]["crew"],
  pending: Awaited<ReturnType<CommandDeps["tasks"]["crewSnapshot"]>>,
  frozen: boolean,
  blockers: string[],
) {
  for (const s of pending) blockers.push("v1 notify-parent " + s.threadId + " " + s.task.key);
  for (const c of crew)
    if (c.active && !c.held) blockers.push("active crew " + c.id + " " + c.status);
  for (const name of [
    "crew_reports",
    "model_moves",
    "model_deliveries",
    "write_intents",
    "routine_cleanup",
    "routine_tests",
  ] as const)
    for (const row of rows[name]) blockers.push(name + " " + JSON.stringify(row));
  if (!frozen)
    for (const row of [...rows.answers, ...rows.held_answer_comments])
      blockers.push("answer " + row.id);
  if (!frozen)
    for (const r of [...rows.pending_adoptions, ...rows.fallbacks])
      blockers.push("pending operation " + (r.thread_id ?? r.failed_thread_id));
}
function edges() {
  const seen = new Set<string>();
  const dependencies: Manifest["dependencies"] = [];
  function add(
    kind: Manifest["dependencies"][number]["kind"],
    id: string,
    key: string,
    target = { id, key },
  ) {
    const dep = {
      kind,
      sourceTaskId: id,
      sourceKey: key,
      targetTaskId: target.id,
      targetKey: target.key,
      unresolved: !id || !target.id,
    };
    const identity = JSON.stringify(dep);
    if (!seen.has(identity)) dependencies.push(dep);
    seen.add(identity);
  }
  return { dependencies, add };
}

async function closedParents(
  tasks: CommandDeps["tasks"],
  groups: Groups,
  byKey: Map<string, string>,
  add: Add,
  blockers: string[],
) {
  const prefixes = new Set(groups.flatMap((g) => g.captain.repos.map((r) => r.tasksProjectKey)));
  const parents = new Map<string, TasksTask | null>();
  for (const p of await tasks.listProjects()) {
    if (!prefixes.has(p.prefix)) continue;
    for await (const t of openTasks(tasks, p.id)) {
      byKey.set(t.key, t.id);
      if (!t.parentId) continue;
      if (!parents.has(t.parentId)) parents.set(t.parentId, await tasks.getTask(t.parentId));
      const parent = parents.get(t.parentId);
      if (!parent) blockers.push("missing parent " + t.parentId + " for " + t.key);
      else if (["done", "canceled"].includes(parent.status))
        add("closed_parent", t.id, t.key, parent);
    }
  }
}
async function localEdges(
  { store, tasks }: CommandDeps,
  rows: Rows,
  byKey: Map<string, string>,
  liveIds: Set<string>,
  add: Add,
) {
  for (const r of [
    ...rows.asks,
    ...rows.answers,
    ...rows.held_answer_comments,
    ...rows.fallbacks,
    ...rows.pending_adoptions,
    ...rows.crew_reports,
    ...rows.links.filter(
      (l) =>
        ["working", "starting", "idle", "blocked", "errored", "failed"].includes(
          l.live_status ?? "idle",
        ) ||
        (l.live_status !== "detached" && liveIds.has(l.thread_id ?? "")),
    ),
  ]) {
    const key = r.task_key;
    if (!key) continue;
    const task =
      !r.task_id && !byKey.has(key) && !store.native ? await tasks.getTaskByKey(key) : null;
    const id = r.task_id ?? byKey.get(key) ?? task?.id ?? "";
    add(
      r.failed_thread_id ? "fallback" : r.thread_id ? "pending_crew" : "ask",
      id,
      task?.key ?? key,
    );
    if (r.kind === "ship") add("ship_work", id, task?.key ?? key);
  }
}
function snapshotEdges(
  snapshots: Awaited<ReturnType<CommandDeps["tasks"]["crewSnapshot"]>>,
  byKey: Map<string, string>,
  liveIds: Set<string>,
  add: Add,
) {
  for (const s of snapshots) {
    byKey.set(s.task.key, s.task.id);
    if (liveIds.has(s.threadId) || s.lastNotifyingComment?.delivery.state === "pending")
      add("pending_crew", s.task.id, s.task.key);
    if (s.parentTask && ["done", "canceled"].includes(s.parentTask.status))
      add("closed_parent", s.task.id, s.task.key, s.parentTask);
  }
}
async function* openTasks(tasks: CommandDeps["tasks"], projectId: string) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = await tasks.listOpenTasks({
      projectId,
      limit: 500,
      ...(cursor ? { cursor } : {}),
    });
    yield* page.tasks;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Error("repeated Tasks cursor");
    if (cursor) seen.add(cursor);
  } while (cursor);
}

function knownKeys(rows: Rows) {
  const byKey = new Map<string, string>();
  for (const r of [...rows.owners, ...rows.links, ...rows.fallbacks])
    if (r.task_key && r.task_id) byKey.set(r.task_key, r.task_id);
  return byKey;
}
