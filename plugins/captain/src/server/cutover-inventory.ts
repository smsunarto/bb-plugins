import type { CommandDeps } from "./commands/deps.ts";
import { listChildren, rawCrewMetadata, parseCrewMetadata, isActive } from "./crew.ts";
import { isLiveLink } from "./store/issue-thread-status.ts";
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
    const links = store
      .issueThreadsOf(ids)
      .filter(
        (l) => isLiveLink(l.liveStatus) && (!l.captainId || l.captainId === captain.threadId),
      );
    const reports = store.latestReports(ids);
    const crew = threads
      .map((t) => {
        const raw = metadata.get(t.id);
        const meta = parseCrewMetadata(raw);
        if (raw?.["crew"] && meta?.captainId !== captain.threadId)
          throw new Error("ambiguous crew metadata " + t.id);
        const role = roles.find((r) => r.threadId === t.id);
        const liveLinks = links.filter((l) => l.threadId === t.id);
        if (!role && !meta && !liveLinks.length) return null;
        const latest = reports.filter((r) => r.threadId === t.id);
        const assignments = (liveLinks.length ? liveLinks : latest).map((r) => r.taskId);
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
          assignments,
          reportedAt: latest.reduce((at, r) => Math.max(at, r.createdAt), -1),
          meta,
          original: raw?.["crew"],
        };
      })
      .filter((c) => c !== null);
    groups.push({ captain, crew, roles });
  }
  return groups;
}

export async function inventory(d: CommandDeps, groups?: Groups, sealed?: Manifest["tasks"]) {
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
  if (!store.native) checkLinkStatuses(rows.links, snapshots, blockers);
  const pending = snapshots.filter((s) => s.lastNotifyingComment?.delivery.state === "pending");
  collectBlockers(rows, crew, pending, frozen, blockers);
  const { dependencies, add } = edges();
  const directory = taskDirectory(d, crew.length ? undefined : sealed);
  snapshotEdges(snapshots, directory.byId, liveIds, add);
  if (!store.native && groups.length)
    await closedParents(tasks, groups, directory.byId, add, blockers);
  await addReferences(activeReferences(rows, crew, liveIds), directory, add, blockers);
  const leases = { guarded: store.guardedCount(), activity: store.activityIds() };
  if (leases.guarded || leases.activity.length)
    blockers.push("active leases " + JSON.stringify(leases));
  const { phase, tasksMode, rollback_closed_at } = store.cutover.state();
  const report = {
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
  return { report, snapshots };
}

type Groups = Awaited<ReturnType<typeof sessions>>;
type Rows = ReturnType<CommandDeps["store"]["cutover"]["inventory"]>;
type Add = ReturnType<typeof edges>["add"];
function checkLinkStatuses(
  links: Rows["links"],
  snapshots: Awaited<ReturnType<CommandDeps["tasks"]["crewSnapshot"]>>,
  blockers: string[],
) {
  const statuses = new Map(
    snapshots.map((s) => [JSON.stringify([s.threadId, s.task.id]), s.liveStatus]),
  );
  for (const link of links) {
    if (!isLiveLink(link.live_status)) continue;
    const status = statuses.get(JSON.stringify([link.thread_id, link.task_id])) ?? "missing";
    if (!isLiveLink(status))
      blockers.push(
        `stale issue_threads live_status ${link.thread_id} (local=${link.live_status ?? "NULL"}, tasks=${status})`,
      );
  }
}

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
      unresolved: false,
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
  byId: Map<string, string>,
  add: Add,
  blockers: string[],
) {
  const prefixes = new Set(groups.flatMap((g) => g.captain.repos.map((r) => r.tasksProjectKey)));
  const parents = new Map<string, TasksTask | null>();
  for (const p of await tasks.listProjects()) {
    if (!prefixes.has(p.prefix)) continue;
    for await (const t of openTasks(tasks, p.id)) {
      byId.set(t.id, t.key);
      if (!t.parentId) continue;
      if (!parents.has(t.parentId)) parents.set(t.parentId, await tasks.getTask(t.parentId));
      const parent = parents.get(t.parentId);
      if (!parent) blockers.push("missing parent " + t.parentId + " for " + t.key);
      else if (["done", "canceled"].includes(parent.status))
        add("closed_parent", t.id, t.key, parent);
    }
  }
}
function* activeReferences(rows: Rows, crew: Groups[number]["crew"], liveIds: Set<string>) {
  for (const c of crew)
    if (c.meta)
      yield {
        kind: "pending_crew" as const,
        label: "crew " + c.id,
        id: c.meta.taskId,
        key: c.meta.taskKey,
        ship: false,
      };
  const links = rows.links.filter(
    (l) =>
      isLiveLink(l.live_status) || (l.live_status !== "detached" && liveIds.has(l.thread_id ?? "")),
  );
  for (const [label, kind, records] of [
    ["ask", "ask", rows.asks],
    ["answer", "ask", rows.answers],
    ["held_answer_comment", "ask", rows.held_answer_comments],
    ["fallback", "fallback", rows.fallbacks],
    ["pending_adoption", "pending_crew", rows.pending_adoptions],
    ["crew_report", "pending_crew", rows.crew_reports],
    ["live link", "pending_crew", links],
  ] as const) {
    for (const r of records) {
      if (!r.task_key && !r.task_id && kind === "ask" && label !== "held_answer_comment") continue;
      yield {
        kind,
        label: label + " " + (r.id ?? r.thread_id ?? r.failed_thread_id),
        id: r.task_id,
        key: r.task_key,
        ship: r.kind === "ship",
      };
    }
  }
}

// A sealed export is also authoritative for the legacy DB-only apply path,
// which has no live crew or v1 service data. Standalone inventory uses live Tasks.
function taskDirectory({ store, tasks }: CommandDeps, sealed?: Manifest["tasks"]) {
  const byId = new Map<string, string>();
  const aliases = new Map<string, string>();
  for (const t of sealed ??
    (store.native ? store.verifiedIndex()?.ids.values() : undefined) ??
    []) {
    byId.set(t.legacyTaskId, t.legacyKey);
    for (const k of [t.legacyKey, ...t.aliases]) aliases.set(k, t.legacyTaskId);
  }
  async function resolve(id: string | null | undefined, key: string | null | undefined) {
    if (!id && key) {
      id = aliases.get(key);
      if (!id && !store.native) {
        const t = await tasks.getTaskByKey(key);
        if (t) {
          id = t.id;
          aliases.set(key, id);
          byId.set(id, t.key);
        }
      }
    }
    if (!id) return null;
    if (!byId.has(id) && !store.native) {
      const t = await tasks.getTask(id);
      if (t?.id === id) byId.set(id, t.key);
    }
    const canonical = byId.get(id);
    return canonical ? { id, key: canonical } : null;
  }
  return { byId, resolve };
}
function snapshotEdges(
  snapshots: Awaited<ReturnType<CommandDeps["tasks"]["crewSnapshot"]>>,
  byId: Map<string, string>,
  liveIds: Set<string>,
  add: Add,
) {
  for (const s of snapshots) {
    byId.set(s.task.id, s.task.key);
    if (s.parentTask) byId.set(s.parentTask.id, s.parentTask.key);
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

async function addReferences(
  refs: ReturnType<typeof activeReferences>,
  directory: ReturnType<typeof taskDirectory>,
  add: Add,
  blockers: string[],
) {
  for (const ref of refs) {
    const task = await directory.resolve(ref.id, ref.key);
    if (!task) {
      blockers.push(
        "unresolved " + ref.label + " missing task " + (ref.key ?? ref.id ?? "(unknown)"),
      );
      continue;
    }
    add(ref.kind, task.id, task.key);
    if (ref.ship) add("ship_work", task.id, task.key);
  }
}
