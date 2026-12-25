import { isNotFound } from "./audience.ts";
import type { LegacyEvidence } from "./store/cutover.ts";
import { ALL_STATUSES, type CrewRow } from "./tasks-client.ts";
import { mapLimit, sleep } from "./deadline.ts";
import { PENDING_QUEUE_STATES, wakeToken } from "./routines.ts";
import { contract, type Failure, type Result } from "./tasks-v2-contract.ts";
import { linearUrl } from "../contract/task-url.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { inventory, sessions } from "./cutover-inventory.ts";
import { planSteps, replay } from "./cutover-steps.ts";
import { steer } from "./crew.ts";
import { unwrap } from "./native-bindings.ts";
import { parseStoredShipSummary } from "./ship-data.ts";
import { readStopped } from "./stopped.ts";
import { schema, type Manifest } from "./store/references.ts";

const frozen = (d: CommandDeps) => {
  if (!d.store.maintenance().enabled) throw new Error("run bb captain maintenance on first");
};

async function drain(
  d: CommandDeps,
  groups: Awaited<ReturnType<typeof sessions>>,
  sealed?: Manifest["tasks"],
) {
  const { report, snapshots } = await inventory(d, groups, sealed);
  if (!report.drained) throw new Error(`drain first: ${report.blockers.join(", ")}`);
  return snapshots;
}

// v1 repo projections omit the native columns. Only stage a unique destination
// from the sealed manifest. Never replace an operator's existing binding.
function bindingsFor(d: CommandDeps, m: Manifest) {
  const live = new Set(d.store.liveCaptains().map((c) => c.threadId));
  const stage: Array<() => void> = [];
  for (const repo of d.store.cutover.bindings()) {
    if (!live.has(repo.captain)) continue;
    for (const t of m.tasks) {
      if (t.status !== "migrated" || t.legacyProject !== repo.prefix) continue;
      const key = t.identifier.split("-")[0]!;
      if (
        repo.team &&
        (repo.team !== t.teamId || repo.org !== t.organizationId || repo.linearTeamKey !== key)
      )
        throw new Error(`conflicting team ${repo.prefix}`);
      if (!repo.team) {
        stage.push(() =>
          d.store.cutover.stage(repo.captain, repo.project, t.organizationId, t.teamId, key),
        );
        Object.assign(repo, { team: t.teamId, org: t.organizationId, linearTeamKey: key });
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
  const manifest = schema.parse(JSON.parse(input));
  if (apply) await drain(d, groups, manifest.tasks);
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
  const { tasksMode, phase } = store.cutover.state();
  if (!client || !native || tasksMode !== "v2" || phase !== "applied")
    throw new Error("switch and reload v2 first");
  const version = unwrap(await retryRateLimited(() => client.version({})));
  const index = store.verifyApplied();
  const checks = store.cutover.checks();
  const teams = await checkTeams(native, store, index, checks);
  await checkIssues(client, index, checks);
  for (const r of checks.ships)
    if (!parseStoredShipSummary(r.ship_data, r.head))
      throw new Error(`invalid ship snapshot ${r.id}`);
  const { asks, held_answer_comments: held } = store.cutover.inventory();
  for (const row of [...asks, ...held])
    if (!row.captain_id || (row.task_key && index.keys.get(row.task_key)?.status !== "migrated"))
      throw new Error(`unmapped ask ${row.id}`);
  return {
    version,
    teams,
    owned: checks.owned.length,
    reports: checks.reports.length,
    ships: checks.ships.length,
    asks: asks.length,
    held: held.length,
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
  const stopped = new Set<string>();
  const once = async (id: string, kind: string, message: string) => {
    // Crew the user stopped hears on the first recover after they continue it.
    if (stopped.has(id)) return;
    await deliver(d, id, kind, message, async (text) => {
      await steer(d.bb, id, text, null);
      sent.push(id);
    });
  };
  const kind = forward ? "switch" : "rollback";
  const notice = forward
    ? "Linear v2. Use --issue <uuid> for ambiguity. "
    : "Rollback to v1. Use legacy task keys only. ";
  const groups = await sessions(d);
  const evidence = await legacyEvidence(d, groups);
  const outstanding = outstandingReports(d, groups, evidence);
  for (const { captain, crew } of groups) {
    await mapLimit(crew, 4, async ({ id }) => {
      // Unread counts as stopped; one bb no longer has is `deliver`'s to settle.
      if (await readStopped(d.bb, id).catch((error) => !isNotFound(error))) stopped.add(id);
    });
    for (const [id, ids] of assignedTasks(
      crew,
      evidence,
      captain.threadId,
      j.owned(captain.threadId),
    )) {
      const map = keyMap(index, forward, ids);
      if (forward || j.recovery(id, "switch"))
        await once(id, kind, `${notice}${map}. Refresh NOTES.md and bb captain status --all.`);
      if (outstanding.has(id))
        await once(
          id,
          `report-${tasksMode}`,
          `Maintenance ended. Check report delivery and retry a freeze-refused bb captain report only if still unposted. ${map}`,
        );
    }
  }
  return { tasksMode, sent, stopped: [...stopped], resumed: await resumeSchedules(d) };
}

export type Action = "inventory" | "switch" | "rollback" | "recover" | "canary";
export async function operation(d: CommandDeps, action: Action, mode?: string) {
  const j = d.store.cutover;
  if (action === "inventory") return (await inventory(d)).report;
  if (action === "recover") return recover(d);
  frozen(d);
  if (action === "canary") return canary(d);
  if (action === "switch") {
    if (mode === "v2") {
      if (j.state().phase !== "applied") throw new Error("complete migrate apply first");
      const index = d.store.verifyApplied();
      const snapshots = await drain(d, await sessions(d), [...index.ids.values()]);
      await replay(d);
      if (!d.store.native) j.switchFromLegacy(compact(snapshots));
      else j.mode(mode);
    } else if (mode === "v1") {
      j.requireOpen();
      j.mode(mode);
    } else throw new Error("expected --mode v1 or v2");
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
type MigratedIssue =
  ReturnType<Index["issues"]["values"]> extends IterableIterator<infer T> ? T : never;
type TaskItem = Extract<Result<"listTasks">, { ok: true }>["items"][number];

const CANARY_TASK_BATCH_SIZE = 50;
const CANARY_PAGE_LIMIT = 500;
const CANARY_RATE_LIMIT_ATTEMPTS = 12;
const CANARY_STALE_CURSOR_RESTARTS = 2;

const rateLimitDelay = (retryAfterMs: number | null | undefined) =>
  Math.min(Math.max(retryAfterMs ?? 1000, 100), 15_000);

function rateLimitRetryAfter(error: unknown): number | null | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const record = error as {
    code?: unknown;
    problem?: unknown;
    retryAfterMs?: unknown;
    cause?: unknown;
  };
  if (record.code === "rate_limited" || record.problem === "rate_limited")
    return typeof record.retryAfterMs === "number" ? record.retryAfterMs : null;
  return record.cause !== undefined && record.cause !== error
    ? rateLimitRetryAfter(record.cause)
    : undefined;
}

async function retryRateLimited<T extends { ok: true }>(
  run: () => Promise<T | Failure>,
): Promise<T | Failure> {
  for (let attempt = 1; ; attempt++) {
    const result = await run();
    if (result.ok || result.error.code !== "rate_limited" || attempt >= CANARY_RATE_LIMIT_ATTEMPTS)
      return result;
    await sleep(rateLimitDelay(result.error.retryAfterMs));
  }
}

async function retryRateLimitedThrow<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      const retryAfterMs = rateLimitRetryAfter(error);
      if (retryAfterMs === undefined || attempt >= CANARY_RATE_LIMIT_ATTEMPTS) throw error;
      await sleep(rateLimitDelay(retryAfterMs));
    }
  }
}

const migratedProjectsOf = (index: Index) =>
  new Set([...index.issues.values()].map((t) => t.legacyProject));
const needsTeamCheck = (
  repo: { linearTeamId?: string | null; tasksProjectKey: string | null },
  migratedProjects: ReadonlySet<string>,
) =>
  Boolean(
    repo.linearTeamId || (repo.tasksProjectKey && migratedProjects.has(repo.tasksProjectKey)),
  );
async function checkTeams(
  native: NonNullable<CommandDeps["native"]>,
  store: CommandDeps["store"],
  index: Index,
  checks: Checks,
) {
  const migratedProjects = migratedProjectsOf(index);
  let teams = 0;
  for (const c of store.liveCaptains()) {
    for (const repo of c.repos) {
      if (!needsTeamCheck(repo, migratedProjects)) continue;
      const selected = await retryRateLimitedThrow(() =>
        native.plan(repo.bbProjectId, { team: repo.linearTeamId ?? "" }, c.repos),
      );
      if (
        selected.linearOrganizationId !== repo.linearOrganizationId ||
        selected.linearTeamKey !== repo.linearTeamKey
      )
        throw new Error(`wrong binding ${repo.bbProjectId}`);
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
        throw new Error(`unbound owned issue ${row.issue}`);
    }
  }
  return teams;
}

function verifyTask(
  expected: MigratedIssue,
  task: { id: string; key: string; url: string } | undefined,
) {
  if (
    !task ||
    task.id !== expected.issueId ||
    task.key !== expected.identifier ||
    !linearUrl(task.url) ||
    task.url !== expected.url
  )
    throw new Error(`canonical issue mismatch ${expected.issueId}`);
}

async function walkPagesOnce<T>(
  label: string,
  read: (
    cursor: string | undefined,
  ) => Promise<{ ok: true; items: T[]; nextCursor: string | null } | Failure>,
  onPage: (items: T[]) => boolean | void,
  opts: { allowWarming?: boolean; allowStale?: boolean },
): Promise<"done" | "warming" | "stale"> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await retryRateLimited(() => read(cursor));
    if (!page.ok) {
      if (opts.allowWarming && page.error.code === "warming") return "warming";
      if (opts.allowStale && page.error.code === "stale_cursor") return "stale";
    }
    const data = unwrap(page);
    if (onPage(data.items) === false || data.nextCursor === null) return "done";
    if (!data.nextCursor || seen.has(data.nextCursor))
      throw new Error(`non-advancing cursor ${label}`);
    cursor = data.nextCursor;
    seen.add(cursor);
  }
}

async function fetchTaskChunk(
  client: NonNullable<CommandDeps["client"]>,
  organizationId: string,
  teamId: string,
  taskIds: string[],
): Promise<Map<string, TaskItem> | "warming"> {
  for (let restart = 0; ; restart++) {
    const found = new Map<string, TaskItem>();
    const outcome = await walkPagesOnce(
      teamId,
      (cursor) =>
        client.listTasks(
          contract.listTasks.input.parse({
            organizationId,
            teamId,
            limit: CANARY_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
            filter: { kind: "ids", taskIds, statuses: [...ALL_STATUSES] },
          }),
        ),
      (items) => {
        for (const item of items) found.set(item.id, item);
      },
      { allowWarming: true, allowStale: restart < CANARY_STALE_CURSOR_RESTARTS },
    );
    if (outcome === "warming") return "warming";
    if (outcome === "done") return found;
  }
}

async function checkTeamIssues(
  client: NonNullable<CommandDeps["client"]>,
  issues: MigratedIssue[],
) {
  let warming = false;
  for (let i = 0; i < issues.length; i += CANARY_TASK_BATCH_SIZE) {
    const chunk = issues.slice(i, i + CANARY_TASK_BATCH_SIZE);
    if (!warming) {
      const first = chunk[0]!;
      const found = await fetchTaskChunk(
        client,
        first.organizationId,
        first.teamId,
        chunk.map((t) => t.issueId),
      );
      if (found === "warming") warming = true;
      else {
        for (const t of chunk) verifyTask(t, found.get(t.issueId));
        continue;
      }
    }
    for (const t of chunk) {
      const { task } = unwrap(
        await retryRateLimited(() =>
          client.getTask(
            contract.getTask.input.parse({
              organizationId: t.organizationId,
              teamId: t.teamId,
              taskId: t.issueId,
              consistency: "snapshot",
            }),
          ),
        ),
      );
      verifyTask(t, task);
    }
  }
}

async function checkReportComments(
  client: NonNullable<CommandDeps["client"]>,
  t: MigratedIssue,
  issueId: string,
  expected: ReadonlySet<string>,
) {
  let remaining = new Set(expected);
  for (let restart = 0; ; restart++) {
    remaining = new Set(expected);
    const outcome = await walkPagesOnce(
      issueId,
      (cursor) =>
        client.listComments(
          contract.listComments.input.parse({
            organizationId: t.organizationId,
            teamId: t.teamId,
            taskId: issueId,
            consistency: "fresh",
            limit: CANARY_PAGE_LIMIT,
            ...(cursor ? { cursor } : {}),
          }),
        ),
      (items) => {
        for (const comment of items) if (comment.taskId === issueId) remaining.delete(comment.id);
        return remaining.size > 0;
      },
      { allowStale: restart < CANARY_STALE_CURSOR_RESTARTS },
    );
    if (outcome === "done") break;
  }
  if (remaining.size > 0) throw new Error(`report mismatch ${[...remaining][0]}`);
}

async function checkIssues(
  client: NonNullable<CommandDeps["client"]>,
  index: Index,
  checks: Checks,
) {
  const byTeam = new Map<string, MigratedIssue[]>();
  for (const t of index.issues.values()) {
    const key = `${t.organizationId}\0${t.teamId}`;
    const group = byTeam.get(key) ?? byTeam.set(key, []).get(key)!;
    group.push(t);
  }
  for (const issues of byTeam.values()) await checkTeamIssues(client, issues);
  const reportsByIssue = new Map<string, { task: MigratedIssue; comments: Set<string> }>();
  for (const r of checks.reports) {
    const t = index.issues.get(r.issue);
    if (!t || !r.comment) throw new Error(`unmapped report ${r.issue}`);
    const group =
      reportsByIssue.get(r.issue) ??
      reportsByIssue.set(r.issue, { task: t, comments: new Set() }).get(r.issue)!;
    group.comments.add(r.comment);
  }
  for (const [issueId, { task: t, comments }] of reportsByIssue)
    await checkReportComments(client, t, issueId, comments);
}

// A send can succeed just before the acknowledgement transaction fails.
// Only events newer than our durable pre-send cursor can prove that receipt.
async function received(
  d: CommandDeps,
  threadId: string,
  token: string,
  after: number,
  priorQueued: Set<string>,
) {
  const api = d.bb.sdk.threads;
  const needle = JSON.stringify(token).slice(1, -1);
  const contains = (rows: unknown) => JSON.stringify(rows).includes(needle);
  const queued = await api.queuedMessages.list({ threadId });
  if (
    queued.some(
      (row) =>
        !priorQueued.has(row.id) && PENDING_QUEUE_STATES.has(row.state) && contains(row.content),
    )
  )
    return true;
  const signal = AbortSignal.timeout(10000);
  for (;;) {
    const page = await api.events.list({
      threadId,
      order: "asc",
      limit: "100",
      signal,
      ...(after >= 0 ? { afterSeq: String(after) } : {}),
    });
    if (contains(page)) return true;
    if (page.length < 100) return false;
    const last = page.at(-1)!.seq;
    if (last <= after) throw new Error(`non-advancing recovery cursor ${threadId}`);
    after = last;
  }
}

async function deliver(
  d: CommandDeps,
  id: string,
  kind: string,
  message: string,
  send: (message: string) => Promise<void>,
): Promise<boolean> {
  const j = d.store.cutover;
  const prior = j.recovery(id, kind);
  if (prior?.ack_at != null) return false;
  let remembered = Boolean(prior);
  try {
    if (prior) {
      if (
        await received(
          d,
          id,
          prior.message,
          prior.after_seq,
          new Set<string>(JSON.parse(prior.prior_queued)),
        )
      ) {
        j.ack(id, kind);
        return false;
      }
    } else {
      const queued = await d.bb.sdk.threads.queuedMessages.list({ threadId: id });
      const latest = await d.bb.sdk.threads.events.list({
        threadId: id,
        order: "desc",
        limit: "1",
        signal: AbortSignal.timeout(10000),
      });
      j.remember(
        id,
        kind,
        message,
        latest[0]?.seq ?? -1,
        queued.map((r) => r.id),
      );
      remembered = true;
    }
    await send(prior?.message ?? message);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    if (!remembered) j.remember(id, kind, message, -1, []);
    j.ack(id, kind);
    return false;
  }
  j.ack(id, kind);
  return true;
}

async function resumeSchedules(d: CommandDeps) {
  const resumed: string[] = [];
  if (d.store.maintenance().enabled) return resumed;
  d.store.cutover.ackConsumedSchedules();
  for (const r of d.store.cutover.missedSchedules()) {
    const kind = `routine:${r.id}:${r.missedRunId}`;
    await deliver(d, r.captainId, kind, wakeToken(r.id), async () => {
      const result = await d.routines.fire(r.id, { automationId: r.automationId, runId: null });
      if (result.state === "skipped") {
        // No send took place. An earlier queued wake may enter history before the next try.
        d.store.cutover.forget(r.captainId, kind);
        throw new Error(`retry skipped routine ${r.id}`);
      }
      resumed.push(r.id);
    });
  }
  return resumed;
}

type Group = Awaited<ReturnType<typeof sessions>>[number];
const compact = (rows: CrewRow[]): LegacyEvidence[] =>
  rows.map(({ threadId, task, lastNotifyingComment }) => ({
    threadId,
    taskId: task.id,
    lastNotifyingComment,
  }));

async function legacyEvidence(d: CommandDeps, groups: Group[]) {
  const legacy = d.store.native
    ? d.store.cutover.legacySnapshot()
    : compact(await d.tasks.crewSnapshot(groups.flatMap((g) => g.crew.map((c) => c.id))));
  const evidence = new Map<string, LegacyEvidence[]>();
  for (const row of legacy)
    (evidence.get(row.threadId) ?? evidence.set(row.threadId, []).get(row.threadId)!).push(row);
  return evidence;
}

function assignedTasks(
  crew: Group["crew"],
  evidence: Map<string, LegacyEvidence[]>,
  captainId: string,
  owned: string[],
) {
  const relevant = new Set(owned);
  const assignments = new Map([[captainId, relevant]]);
  for (const c of crew) {
    const ids = new Set(
      c.meta
        ? [c.meta.taskId]
        : [...c.assignments, ...(evidence.get(c.id) ?? []).map((r) => r.taskId)],
    );
    assignments.set(c.id, ids);
    for (const id of ids) relevant.add(id);
  }
  return assignments;
}

function outstandingReports(
  d: CommandDeps,
  groups: Group[],
  evidence: Map<string, LegacyEvidence[]>,
) {
  const needed = new Set<string>();
  if (d.store.maintenance().enabled) return needed;
  const pending = new Set(d.store.cutover.inventory().crew_reports.map((r) => r.thread_id));
  for (const c of groups.flatMap((g) => g.crew.filter((m) => !m.active))) {
    const comments = (evidence.get(c.id) ?? []).map((r) => r.lastNotifyingComment);
    const owes =
      c.due != null &&
      c.reportedAt < c.due &&
      !comments.some((r) => r?.delivery.state === "delivered" && Date.parse(r.createdAt) >= c.due!);
    if (owes || pending.has(c.id) || comments.some((r) => r?.delivery.state === "pending"))
      needed.add(c.id);
  }
  return needed;
}

function keyMap(index: Index, forward: boolean, ids: Set<string>) {
  const tasks = new Set(
    [...ids]
      .map((id) => index.ids.get(id) ?? index.issues.get(id))
      .filter((t) => t?.status === "migrated"),
  );
  const entries = [...tasks]
    .slice(0, 20)
    .map((t) =>
      forward
        ? `${t.legacyKey} → ${t.identifier} (--issue ${t.issueId})`
        : `${t.identifier} → ${t.legacyKey}`,
    );
  if (tasks.size > 20) entries.push(`+${tasks.size - 20} more in bb captain status --all`);
  return entries.join(", ");
}
