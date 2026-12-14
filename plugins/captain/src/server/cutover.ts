import { contract } from "./tasks-v2-contract.ts";
import { linearUrl } from "../contract/task-url.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { inventory, sessions } from "./cutover-inventory.ts";
import { planSteps, replay } from "./cutover-steps.ts";
import { steer } from "./crew.ts";
import { unwrap } from "./native-bindings.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import { schema, type Manifest } from "./store/references.ts";

function frozen(d: CommandDeps) {
  if (!d.store.maintenance().enabled) throw new Error("run bb captain maintenance on first");
}
async function drain(d: CommandDeps, groups: Awaited<ReturnType<typeof sessions>>) {
  const result = await inventory(d, groups);
  if (!result.drained) throw new Error("drain first: " + result.blockers.join(", "));
}
// v1 repo projections omit the native columns. Only stage a unique destination
// from the sealed manifest. Never replace an operator's existing binding.
function bindingsFor(d: CommandDeps, m: Manifest) {
  const live = new Set(d.store.liveCaptains().map((c) => c.threadId));
  const stage = [];
  for (const repo of d.store.cutover.bindings()) {
    if (!live.has(repo.captain)) continue;
    const matches = m.tasks.filter(
      (t) => t.status === "migrated" && t.legacyProject === repo.prefix,
    );
    for (const t of matches) {
      if (t.status !== "migrated") continue;
      const key = t.identifier.split("-")[0]!;
      if (
        repo.team &&
        (repo.team !== t.teamId || repo.org !== t.organizationId || repo.linearTeamKey !== key)
      )
        throw new Error("conflicting team " + repo.prefix);
      if (!repo.team) {
        stage.push(() =>
          d.store.cutover.stage(repo.captain, repo.project, t.organizationId, t.teamId, key),
        );
        repo.team = t.teamId;
        repo.org = t.organizationId;
        repo.linearTeamKey = key;
      }
    }
  }
  return stage;
}
export async function migrate(d: CommandDeps, input: string, raw: string, apply: boolean) {
  const { store } = d;
  const journal = store.cutover;
  if (apply) frozen(d);
  const audit = store.migrateReferences(input, raw, false);
  const state = journal.state();
  if (state.phase === "reverting" || state.phase === "reverted")
    throw new Error("rollback started");
  const groups = await sessions(d);
  if (apply) await drain(d, groups);
  const manifest = schema.parse(JSON.parse(input));
  const stage = bindingsFor(d, manifest);
  const plan =
    state.phase === "initial"
      ? await planSteps(d, manifest, groups, raw)
      : { steps: journal.steps(), warnings: JSON.parse(state.warnings) as string[] };
  if (apply) {
    if (state.phase === "initial")
      journal.plan(plan.steps, plan.warnings, () => {
        store.migrateReferences(input, raw, true);
        for (const bind of stage) bind();
      });
    else if (audit.changed) store.migrateReferences(input, raw, true);
    await replay(d);
    journal.phase("applied");
  }
  return { ...audit, externalSteps: plan.steps.length, warnings: plan.warnings };
}

async function canary(d: CommandDeps) {
  const { client, native, store } = d;
  if (
    !client ||
    !native ||
    store.cutover.state().tasksMode !== "v2" ||
    store.cutover.state().phase !== "applied"
  )
    throw new Error("switch and reload v2 first");
  const version = unwrap(await client.version({}));
  const index = store.verifyApplied();
  const checks = store.cutover.checks();
  const teams = await checkTeams(native, store, index, checks);
  await checkIssues(client, index, checks);
  for (const r of checks.ships)
    if (!parseStoredShipSummary(r.ship_data, r.head))
      throw new Error("invalid ship snapshot " + r.id);
  const { asks, held_answer_comments } = store.cutover.inventory();
  for (const row of [...asks, ...held_answer_comments])
    if (!row.captain_id || (row.task_key && index.keys.get(row.task_key)?.status !== "migrated"))
      throw new Error("unmapped ask " + row.id);
  return {
    version,
    teams,
    owned: checks.owned.length,
    reports: checks.reports.length,
    ships: checks.ships.length,
    asks: asks.length,
    held: held_answer_comments.length,
    migrated: index.issues.size,
    excluded: index.ids.size - index.issues.size,
  };
}

async function recover(d: CommandDeps) {
  const j = d.store.cutover;
  const { phase, tasksMode } = j.state();
  const forward = tasksMode === "v2";
  if (tasksMode !== d.tasksMode || (forward ? phase !== "applied" : phase !== "reverted"))
    throw new Error("complete switch or rollback and reload first");
  const index = d.store.verifiedIndex();
  if (!index) throw new Error("missing manifest");
  const sent: string[] = [];
  const once = delivery(d, sent);
  const kind = forward ? "switch" : "rollback";
  const notice = forward
    ? "Linear v2. Use --issue <uuid> for ambiguity. "
    : "Rollback to v1. Use legacy task keys only. ";

  const pending = new Set(j.inventory().crew_reports.map((r) => r.thread_id));
  for (const { captain, crew } of await sessions(d)) {
    for (const c of [null, ...crew]) {
      const id = c?.id ?? captain.threadId;
      const map = keyMap(index, forward, captain, c);
      if (forward || j.recovery(id, "switch"))
        await once(id, kind, notice + map + ". Refresh NOTES.md and bb captain status --all.");
      if (c && !c.active && (c.due != null || pending.has(id)) && !d.store.maintenance().enabled)
        await once(
          id,
          "report-" + tasksMode,
          "Maintenance ended. Check report delivery and retry a freeze-refused bb captain report only if still unposted. " +
            map,
        );
    }
  }
  const resumed = await resumeSchedules(d);
  return { tasksMode, sent, resumed };
}

export type Action = "inventory" | "switch" | "rollback" | "recover" | "canary";
export async function operation(d: CommandDeps, action: Action, mode?: string) {
  const j = d.store.cutover;
  if (action === "inventory") return inventory(d);
  if (action === "recover") return recover(d);
  frozen(d);
  if (action === "canary") return canary(d);
  if (action === "switch") {
    if (mode === "v2") {
      if (j.state().phase !== "applied") throw new Error("complete migrate apply first");
      await drain(d, await sessions(d));
      d.store.verifyApplied();
      await replay(d);
    } else if (mode === "v1") j.requireOpen();
    else throw new Error("expected --mode v1 or v2");
    j.mode(mode);
    return { tasksMode: mode, reload: true };
  }
  j.requireOpen();
  const index = d.store.verifiedIndex();
  if (!index || j.state().phase === "initial") throw new Error("no migration to roll back");
  if (j.state().phase !== "reverted") {
    j.phase("reverting");
    await replay(d, true);
    j.mode("v1");
    j.phase("reverted");
  }
  return {
    tasksMode: "v1",
    quarantine: [...index.issues.values()].map(({ issueId, identifier }) => ({
      issueId,
      identifier,
    })),
  };
}

type Index = ReturnType<CommandDeps["store"]["verifyApplied"]>;
type Checks = ReturnType<CommandDeps["store"]["cutover"]["checks"]>;
async function checkTeams(
  native: NonNullable<CommandDeps["native"]>,
  store: CommandDeps["store"],
  index: Index,
  checks: Checks,
) {
  let teams = 0;
  for (const c of store.liveCaptains()) {
    for (const repo of c.repos) {
      if (!repo.linearTeamId && !repo.tasksProjectKey) continue;
      const selected = await native.plan(
        repo.bbProjectId,
        { team: repo.linearTeamId ?? "" },
        c.repos,
      );
      if (
        selected.linearOrganizationId !== repo.linearOrganizationId ||
        selected.linearTeamKey !== repo.linearTeamKey
      )
        throw new Error("wrong binding " + repo.bbProjectId);
      teams++;
    }
    for (const row of checks.owned.filter((r) => r.captain === c.threadId)) {
      const t = index.issues.get(row.issue);
      if (
        !t ||
        !c.repos.some(
          (r) => r.linearTeamId === t.teamId && r.linearOrganizationId === t.organizationId,
        )
      )
        throw new Error("unbound owned issue " + row.issue);
    }
  }
  return teams;
}
async function checkIssues(
  client: NonNullable<CommandDeps["client"]>,
  index: Index,
  checks: Checks,
) {
  for (const t of index.issues.values()) {
    const { organizationId, teamId, issueId } = t;
    const { task } = unwrap(
      await client.getTask(
        contract.getTask.input.parse({
          organizationId,
          teamId,
          taskId: issueId,
          consistency: "fresh",
        }),
      ),
    );
    if (
      task.id !== issueId ||
      task.key !== t.identifier ||
      !linearUrl(task.url) ||
      task.url !== t.url
    )
      throw new Error("canonical issue mismatch " + issueId);
  }
  for (const r of checks.reports) {
    const t = index.issues.get(r.issue);
    if (!t || !r.comment) throw new Error("unmapped report " + r.issue);
    const { comment } = unwrap(
      await client.getComment(
        contract.getComment.input.parse({
          organizationId: t.organizationId,
          teamId: t.teamId,
          taskId: r.issue,
          commentId: r.comment,
          consistency: "fresh",
        }),
      ),
    );
    if (comment.taskId !== r.issue || comment.id !== r.comment)
      throw new Error("report mismatch " + r.comment);
  }
}
function delivery(d: CommandDeps, sent: string[]) {
  const j = d.store.cutover;
  async function once(id: string, kind: string, message: string) {
    const prior = j.recovery(id, kind);
    if (prior?.ack_at != null) return;
    if (prior) {
      const api = d.bb.sdk.threads;
      const queued = await api.queuedMessages.list({ threadId: id });
      const events = await api.events.list({
        threadId: id,
        order: "desc",
        limit: "200",
        signal: AbortSignal.timeout(10000),
      });
      if (JSON.stringify([queued, events]).includes(JSON.stringify(prior.message).slice(1, -1))) {
        j.ack(id, kind);
        return;
      }
      if (events.length === 200)
        throw new Error("recovery receipt uncertain for " + id + "; inspect thread before retry");
    } else j.remember(id, kind, message);
    await steer(d.bb, id, prior?.message ?? message, null);
    j.ack(id, kind);
    sent.push(id);
  }
  return once;
}
async function resumeSchedules(d: CommandDeps) {
  const j = d.store.cutover;
  const resumed = [];
  if (!d.store.maintenance().enabled) {
    for (const r of j.missedSchedules()) {
      const result = await d.routines.fire(r.id, { automationId: r.automationId, runId: null });
      if (result.state === "skipped") throw new Error("retry skipped routine " + r.id);
      resumed.push(r.id);
    }
  }
  return resumed;
}
type Group = Awaited<ReturnType<typeof sessions>>[number];
function keyMap(
  index: Index,
  forward: boolean,
  captain: Group["captain"],
  c: Group["crew"][number] | null,
) {
  const tasks = [...index.issues.values()].filter((t) =>
    c?.meta
      ? t.legacyTaskId === c.meta.taskId
      : captain.repos.some(
          (r) => r.tasksProjectKey === t.legacyProject || r.linearTeamId === t.teamId,
        ),
  );
  return tasks
    .map((t) =>
      forward
        ? t.legacyKey + " → " + t.identifier + " (--issue " + t.issueId + ")"
        : t.identifier + " → " + t.legacyKey,
    )
    .join(", ");
}
