import {
  recordOutcome,
  ISSUE_OPTION,
  batchTargets,
  CAPTAIN_OPTION,
  JSON_OPTION,
  type CommandDeps,
} from "./deps.ts";
import { call, readOnce } from "../effects.ts";

import { attachReviewer, checkTaskRepo, dispatchRound } from "../rounds.ts";
import { repoPolicy } from "../repos.ts";
import { shellWord } from "../asks.ts";
import { isSafeRef, readRepoLines, sameRepo } from "../../core/brief.ts";
import { roleSources } from "../role-settings.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import type { Effect } from "effect";
import { adoptThread, crewResultItem, pendingPart, runningItem } from "../adopt.ts";
import { actingFor } from "../caller.ts";
import {
  ownerRoute,
  crewOnTask,
  LIVE_STATUSES,
  findCaptainRepo,
  readCrew,
  readCrewAndTasks,
  tasksBlocker,
  validateRungAndRoles,
  type CrewThread,
  recordDispatched,
} from "../crew.ts";
import { Refusal, refuse, refuseWith, render, type Blocker, type Item } from "../output.ts";
import { rungLabel, type Rung } from "../../core/ladder.ts";
import {
  pickRung,
  readPool,
  roleLadder,
  rungPresetName,
  type PoolView,
  type RungChoice,
} from "../ladder.ts";
import type { Captain } from "../registry.ts";
import { resolveRoleDefaults, type RoleSource, ROLE_SPECS, type Role } from "../../core/roles.ts";
import { createCheckReader, type CheckReader } from "../rung-checks.ts";
import { errorMessage } from "../../core/errors.ts";
import {
  applyPushLevel,
  findExistingCrewForTask,
  finishCrew,
  isNeverAttachedCrew,
  reconcileCrewMember,
  spawnCrew,
  type LinkResult,
  type ProjectList,
} from "../spawn.ts";
import { openStart, settleTask, StartPendingError } from "../starts.ts";
import { stopBlocker } from "../stopped.ts";
import { delegateTask, TasksError, tasksFor, type TasksTask } from "../tasks-client.ts";

/** One task and role to start, with everything resolved before anything spawns. */
type Unit = {
  bbProjectId?: string;
  task: TasksTask;
  role: Role;
  choice: RungChoice | null;
  baseBranch: string | undefined;
  blockers: Blocker[];
};
type Plan = RungCtx & {
  guardRevision: number;
  units: Unit[];
  crew: CrewThread[];
  poolUnread: boolean;
  listProjects: ProjectList;
};
type Flags = {
  bbProjectId?: string;
  baseline?: string;
  neutralAttachmentIds: readonly string[];
  issue?: string | undefined;
  again: boolean;
  afterAsk?: string;
  dryRun: boolean;
  baseBranch: string | undefined;
  thread: string | undefined;
  /** `--rung`: start on this rung, eligible or not; null when it is not a whole number from 1. */
  rung: number | null | undefined;
};

const POOL_UNREAD =
  "note: Account Pooler status not read, so rung 1 was taken without an eligibility check";

const parseRungFlag = (value: string | undefined): number | null | undefined =>
  value === undefined ? undefined : /^[1-9]\d*$/u.test(value.trim()) ? Number(value.trim()) : null;

const rungDetail = (choice: RungChoice) => {
  const head = `rung ${choice.rung} ${rungLabel(choice.spec)}${choice.forced ? " (forced)" : ""}`;
  return choice.skipped.length ? `${head}; skipped ${choice.skipped.join("; ")}` : head;
};

export function dispatchCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Start crew via bb.sdk.threads.spawn with parent, stuck notifications and role settings",
    positionals: [
      {
        name: "task",
        required: false,
        variadic: true,
        description: "Task keys, such as PLUG-14; case-insensitive",
      },
    ],
    options: {
      issue: ISSUE_OPTION,
      repo: {
        type: "string",
        placeholder: "project",
        description:
          "Registered checkout project ID, name or bound team key. Review inherits Implement.",
      },
      role: {
        type: "string",
        required: true,
        repeatable: true,
        split: ",",
        placeholder: "role",
        description: "Implement or Review; comma-separate roles that do not depend on each other",
      },
      "neutral-attachment": {
        type: "string",
        repeatable: true,
        placeholder: "id",
        description: "Include this neutral task fixture in a fresh Review prompt (repeat for more)",
      },
      baseline: { type: "string", description: "Explicit standalone Review target ref" },
      "base-branch": {
        type: "string",
        placeholder: "ref",
        description:
          "Start the worktree from this branch; Review defaults to its Implement thread's branch",
      },
      thread: {
        type: "string",
        placeholder: "thread-id",
        description: "Bring this existing thread in as the crew thread instead of spawning one",
      },
      rung: {
        type: "string",
        placeholder: "n",
        description:
          "Start on this rung of the role's model ladder, eligible or not; Captain settings list the rungs",
      },
      again: {
        type: "boolean",
        description: "Start another thread even when a live one has this task and role",
      },
      "after-ask": {
        type: "string",
        placeholder: "id",
        description:
          "With --again, move a final review round to the repo the brief names now: the task decision the user answered Fix & check",
      },
      "dry-run": {
        type: "boolean",
        description: "Print the resolved rung, preset, machine and branch without spawning",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    async run({ positionals, options }, ctx) {
      const targets = batchTargets(positionals.task, options.issue);
      const flags: Flags = {
        baseline: options.baseline?.trim() || undefined,
        neutralAttachmentIds: options["neutral-attachment"],
        issue: options.issue,
        again: options.again,
        afterAsk: options["after-ask"]?.trim() || undefined,
        dryRun: options["dry-run"],
        baseBranch: options["base-branch"]?.trim() || undefined,
        thread: options.thread?.trim() || undefined,
        rung: parseRungFlag(options.rung),
      };
      for (const name of ["base-branch", "baseline"] as const) {
        const ref = options[name]?.trim();
        if (ref && !isSafeRef(ref)) refuseWith(`--${name} is not a branch name`, "pass a branch");
      }
      const { captain } = await actingFor(deps, ctx, { captain: options.captain });
      if (options.repo !== undefined)
        flags.bbProjectId = await selectCheckout(deps, captain, options.repo.trim());
      if (flags.thread !== undefined) {
        const role = deps.store.crewRole(flags.thread);
        const owner = role && deps.registry.get(role.captainId);
        if (owner && owner.threadId !== captain.threadId)
          throw new Refusal([
            {
              ...ownerRoute(owner),
              reason:
                ownerRoute(owner).reason + ". Adopt into Captain from the thread's menu moves it",
            },
          ]);
        const adopted = await deps.run(
          deps.taskGuard(`adopt:${flags.thread}`, () =>
            adoptThread(deps, captain, targets, options.role, flags.thread!, flags),
          ),
        );
        return render([adopted.item], options.json, adopted.notes);
      }
      const plan = await validateDispatch(deps, captain, targets, options.role, flags);
      if ("blockers" in plan) return refuse("captain dispatch", plan.blockers, options.json);
      const refused = refusedUnits(plan.units);
      if (refused) return render(refused, options.json, plan.poolUnread ? [POOL_UNREAD] : []);
      return runDispatchPlan(deps, plan, flags, options.json);
    },
  });
}

function refusedUnits(units: Unit[]) {
  const count = units.filter((u) => u.blockers.length).length;
  if (!count) return null;
  return units.map((u) =>
    u.blockers.length
      ? unitItem(u, "refused", { blockers: u.blockers })
      : unitItem(u, "held", { detail: `nothing started: ${count} refused` }),
  );
}

function dispatchHint(task: TasksTask, role: Role, bbProjectId?: string) {
  const repo = bbProjectId ? " --repo " + bbProjectId : "";
  return `bb captain dispatch ${task.key} --role ${ROLE_SPECS[role].label}${repo}`;
}

/** The same dispatch in another project, with every flag that decides what it starts. */
function dispatchIn(project: string | undefined, { task, role }: Unit, flags: Flags) {
  const values = [
    ["issue", flags.issue],
    ["base-branch", flags.baseBranch],
    ["baseline", flags.baseline],
    ["rung", flags.rung],
    ["after-ask", flags.afterAsk],
    ...flags.neutralAttachmentIds.map((id) => ["neutral-attachment", id]),
  ].flatMap(([name, value]) => (value == null ? [] : [` --${name} ${shellWord(String(value))}`]));
  return dispatchHint(task, role, project) + (flags.again ? " --again" : "") + values.join("");
}

/** The answer to `--after-ask` is used up once a start went as far as bb. */
const retryDispatch = (unit: Unit, flags: Flags) =>
  "rerun " + dispatchIn(unit.bbProjectId, unit, { ...flags, afterAsk: undefined });

async function refreshTask(plan: Plan, units: Unit[], flags: Flags) {
  const crew = await plan.deps.run(readCrew(plan.deps, plan.captain.threadId));
  const fresh = { ...plan, crew, reader: createCheckReader(plan.deps.bb), now: plan.deps.now() };
  const refreshed: Unit[] = [];
  for (const { task, role } of units)
    refreshed.push(await planUnit(fresh, task, role, crew, flags));
  return { ...fresh, units: refreshed };
}

async function runDispatchPlan(deps: CommandDeps, plan: Plan, flags: Flags, json: boolean) {
  const notes = plan.poolUnread ? [POOL_UNREAD] : [];
  const byTask = new Map<string, Unit[]>();
  for (const unit of plan.units) {
    const key = unit.task.id;
    (byTask.get(key) ?? byTask.set(key, []).get(key)!).push(unit);
  }
  const results = await Promise.all(
    [...byTask].map(([key, units]) =>
      deps.run(
        deps.taskGuard(key, (waited) =>
          call(async () => {
            let current = plan;
            const roles = units.map((unit) => unit.role);
            const settled =
              !flags.dryRun &&
              (await deps.run(settleTask(deps, plan.captain.threadId, key, roles)));
            if (settled || waited || deps.taskGuard.revision() !== plan.guardRevision) {
              try {
                current = await refreshTask(plan, units, flags);
                units = current.units;
                const refused = refusedUnits(units);
                if (refused) return refused;
              } catch (error) {
                return units.map((u) => unreadUnit(plan, u, flags, error));
              }
            }
            const items: Item[] = [];
            for (const unit of units) {
              const result = await dispatchUnit(current, unit, flags);
              if (result.item.state === "started" || result.item.state === "starting")
                await recordOutcome(
                  deps,
                  plan.captain.threadId,
                  "dispatch",
                  deps.now(),
                  unit.task.id,
                );
              items.push(result.item);
              notes.push(...result.notes);
            }
            return items;
          }),
        ),
      ),
    ),
  );
  return render(results.flat(), json, notes);
}

type RungCtx = {
  deps: CommandDeps;
  captain: Captain;
  settings: readonly RoleSource[];
  pool: PoolView | null;
  reader: CheckReader;
  forced: number | undefined;
  now: number;
};

const startProject = (captain: Captain, { bbProjectId, task }: Unit) =>
  bbProjectId ?? findCaptainRepo(captain, task.key, task.projectId)?.bbProjectId ?? null;

/** Refuse a start in a project bb deleted, and name the project that holds the repo now. */
async function checkProjectExists(ctx: RungCtx, unit: Unit, id: string, flags: Flags) {
  const { deps, captain, reader } = ctx;
  if (!(await deps.run(reader.projectDeleted(id)))) return;
  const dir = deps.registry.driveDir(captain.threadId);
  const reposOf = (repo: Captain["repos"][number]) => {
    const { repos, unreadable } = readRepoLines(repoPolicy(deps.drive, dir, repo).body);
    return unreadable.length > 0 ? [] : repos;
  };
  const dead = captain.repos.find((r) => r.bbProjectId === id);
  const named = readRepoLines(unit.task.description).repos;
  const candidates = named.length > 0 || !dead ? named : reposOf(dead);
  const wanted = candidates.length === 1 ? candidates[0] : undefined;
  const holders: string[] = [];
  for (const repo of captain.repos)
    if (
      reposOf(repo).some((name) => wanted && sameRepo(name, wanted)) &&
      !(await deps.run(reader.projectDeleted(repo.bbProjectId)))
    )
      holders.push(repo.bbProjectId);
  unit.blockers.push({
    reason: `bb project ${id} of ${unit.task.key} is deleted`,
    fix: !wanted
      ? `write the one "Repo: <owner>/<repo>" line of its repo in ${unit.task.key}'s brief, then dispatch again`
      : holders.length === 1
        ? dispatchIn(holders[0], unit, flags)
        : `dispatch again with --repo and the ID of the live bb project that holds the repo now, whose Drive file needs the line "Repo: ${wanted}"; bb captain repo list shows both`,
  });
}

/** Refuse a start before anyone works when the project or the repo of the task is not clear. */
async function checkStart(ctx: RungCtx, unit: Unit, flags: Flags) {
  const { deps, captain } = ctx;
  const { task, role } = unit;
  const id = startProject(captain, unit);
  if (id === null) return;
  await checkProjectExists(ctx, unit, id, flags);
  if (unit.blockers.length || (role !== "implement" && role !== "review")) return;
  // Implement may start in the new repo first: a round there needs its branch.
  const round = role === "review" ? deps.store.reviewRound(captain.threadId, task.id) : null;
  try {
    checkTaskRepo(deps, captain, id, task, round, role === "review" ? flags : {});
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    unit.blockers.push(...error.blockers);
  }
}

async function planUnitRung(
  { deps, captain, settings, pool, reader, forced, now }: RungCtx,
  unit: Unit,
) {
  const { role } = unit;
  const bbProjectId = startProject(captain, unit);
  const check = (_rung: number, spec: Rung) =>
    reader.rungCheck({ role, providerId: spec.providerId, settings, bbProjectId });
  const choice = await deps.run(
    pickRung(roleLadder(deps.store, role).rungs, pool, now, { forced, check }),
  );
  // A forced rung skips the pool, not bb: a thread bb would refuse is not started.
  const refusal =
    choice.rung !== null && choice.forced
      ? (await deps.run(check(choice.rung, choice.spec))).refusal
      : null;
  if (choice.rung !== null && refusal !== null) {
    unit.blockers.push({
      reason: `rung ${choice.rung} ${rungLabel(choice.spec)}: ${refusal.reason}`,
      fix: refusal.fix,
    });
  } else if (choice.rung === null) {
    const label = ROLE_SPECS[role].label;
    const poolFix = `${dispatchHint(unit.task, role, unit.bbProjectId)} --rung <n> to start on a rung the pool skipped anyway; bb pool status shows when accounts reset`;
    const fix = choice.poolSkipped
      ? [...choice.fixes, poolFix].join("; ")
      : choice.fixes.length > 0
        ? `${choice.fixes.join("; ")}; or add a rung in Captain settings`
        : "add a rung in Captain settings";
    unit.blockers.push({
      reason: `no rung of ${label}'s ladder can start now: ${choice.skipped.join("; ")}`,
      fix,
    });
  } else {
    unit.choice = choice;
  }
}

async function planUnit(
  ctx: RungCtx,
  task: TasksTask,
  role: Role,
  crew: readonly CrewThread[],
  flags: Flags,
) {
  const unit = requires(task, role, crew, flags.baseBranch, flags.bbProjectId);
  const own = findExistingCrewForTask(ctx.deps, ctx.captain.threadId, crew, task.id, role);
  const members = [...crewOnTask(crew, task, role), ...(own ? [own] : [])];
  for (const thread of new Set(members.map((member) => member.thread))) {
    const held = await ctx.deps.run(stopBlocker(ctx.deps.bb, thread));
    if (held !== null)
      unit.blockers.push({
        reason: `${task.key}'s ${ROLE_SPECS[role].label} thread ${thread.id}: ${held.reason}`,
        fix: `${held.fix}; when the user asked for a new thread, archive this one first`,
      });
  }
  const existing = await checkCheckout(ctx, crew, unit, flags);
  if (!existing && !unit.blockers.length) await checkStart(ctx, unit, flags);
  if (!existing && !unit.blockers.length) await planUnitRung(ctx, unit);
  return unit;
}

/** Read and check everything before spawning anything; collect every blocker. */
async function validateDispatch(
  deps: CommandDeps,
  captain: Captain,
  keys: readonly string[],
  roleNames: readonly string[],
  flags: Flags,
): Promise<Plan | { blockers: Blocker[] }> {
  const { roles, forced, blockers } = validateRungAndRoles(deps.store, roleNames, flags.rung);
  if (blockers.length > 0) return { blockers };
  const uniqueKeys = [...new Set(keys.map((key) => key.trim().toUpperCase()))];
  const guardRevision = deps.taskGuard.revision();
  const readsPool = forced === undefined;
  let loaded: Effect.Success<ReturnType<typeof readCrewAndTasks>>, pool: PoolView | null;
  try {
    [loaded, pool] = await Promise.all([
      deps.run(readCrewAndTasks(deps, captain, uniqueKeys, flags.issue)),
      readsPool ? deps.run(readPool(deps.bb)) : Promise.resolve(null),
    ]);
  } catch (error) {
    if (error instanceof TasksError) return { blockers: [tasksBlocker(error)] };
    throw error;
  }
  // A bad key refuses the whole command: nothing names the unit.
  if ("blockers" in loaded) return loaded;

  const { crew, tasks } = loaded;
  const units: Unit[] = [];
  // One reader per crew snapshot: each machine, project and provider list is read once, and only for rungs a unit would start on.
  const reader = createCheckReader(deps.bb);
  const settings = roleSources(deps);
  const rungCtx: RungCtx = { deps, captain, settings, pool, reader, forced, now: deps.now() };
  for (const task of tasks) {
    for (const role of roles) {
      units.push(await planUnit(rungCtx, task, role, crew, flags));
    }
  }
  return {
    ...rungCtx,
    guardRevision,
    units,
    crew,
    listProjects: readOnce(call(() => deps.tasks.listProjects())),
    poolUnread: readsPool && pool === null,
  };
}

/**
 * A role's `requires`. Review needs the task's Implement thread on its own
 * worktree, whose branch becomes Review's base: a shared checkout's branch is
 * `main` or the workspace branch, not the task's. `--base-branch` overrides it.
 * The `bug` triage gate on Implement arrives with Triage in Phase 5.
 */
function requires(
  task: TasksTask,
  role: Role,
  crew: readonly CrewThread[],
  baseBranch: string | undefined,
  bbProjectId?: string,
): Unit {
  const unit: Unit = { task, role, choice: null, baseBranch, blockers: [] };
  if (role !== "review" || baseBranch !== undefined) return unit;
  const [implement] = crewOnTask(crew, task, "implement");
  const fix = `${dispatchHint(task, role, bbProjectId)} --base-branch <task branch>`;
  if (implement === undefined) {
    unit.blockers.push({
      reason: `${task.key} has no live Implement thread`,
      fix: `${dispatchHint(task, "implement", bbProjectId)} first, or ${fix}`,
    });
    return unit;
  }
  const { id, environmentIsWorktree, environmentBranchName } = implement.thread;
  if (environmentIsWorktree !== true || environmentBranchName === null) {
    const where =
      environmentIsWorktree !== true
        ? `a shared checkout${environmentBranchName === null ? "" : ` (${environmentBranchName})`}`
        : "a worktree with no branch";
    unit.blockers.push({
      reason: `${task.key}'s Implement thread ${id} runs in ${where}, not on its own branch`,
      fix,
    });
    return unit;
  }
  unit.baseBranch = environmentBranchName;
  return unit;
}

const unitData = ({ choice, role, baseBranch }: Unit) => ({
  preset: choice ? rungPresetName(role, choice.rung) : ROLE_SPECS[role].label,
  rung: choice?.rung ?? null,
  providerId: choice?.spec.providerId ?? null,
  model: choice?.spec.model ?? null,
  reasoningLevel: choice?.spec.reasoningLevel ?? null,
  skipped: choice?.skipped ?? [],
  baseBranch: baseBranch ?? null,
});

function unitItem(
  unit: Unit,
  state: string,
  extra: {
    thread?: string;
    detail?: string;
    blockers?: Blocker[];
    ok?: boolean;
    data?: Record<string, unknown>;
  } = {},
): Item {
  return crewResultItem(unit.task.key, unit.role, state, {
    ...extra,
    data: { ...unitData(unit), ...extra.data },
  });
}

/**
 * The result for a unit whose crew could not be read again after another
 * command on its task: the thread Captain has on record for it, a start bb has
 * not answered, or else a failure, for then nothing was started.
 */
function unreadUnit({ deps, captain }: Plan, unit: Unit, flags: Flags, error: unknown): Item {
  const { task, role } = unit;
  if (!flags.again) {
    const known = deps.store
      .threadsOnIssue(task.id)
      .filter((b) => b.captainId === captain.threadId && b.role === role)
      .filter((b) => flags.bbProjectId === undefined || b.bbProjectId === flags.bbProjectId)
      .findLast((b) => b.liveStatus === null || LIVE_STATUSES.has(b.liveStatus));
    if (known) {
      const open = deps.store.crewRole(known.threadId)?.attachedAt === null;
      const cause = error instanceof Error ? error : new Error(String(error));
      if (open) deps.wakeCheck();
      return existingItem(
        deps,
        unit,
        known.threadId,
        open ? { steps: ["link", "status"], error: cause } : null,
      );
    }
    const open = openStart(deps, captain.threadId, task.id, role);
    if (open) return startingItem(deps, unit, open);
  }
  return failedItem(unit, flags, error);
}

function existingItem(
  deps: CommandDeps,
  unit: Unit,
  threadId: string,
  unfinished: LinkResult["unfinished"],
): Item {
  const rung = deps.store.crewRole(threadId)?.rung ?? null;
  return runningItem(unit.task.key, unit.role, "exists", threadId, unfinished, {
    data: {
      ...unitData(unit),
      ...(rung === null ? {} : { preset: rungPresetName(unit.role, rung), rung }),
    },
  });
}

/** The result while bb may still create the unit's thread. */
function startingItem(deps: CommandDeps, unit: Unit, error: StartPendingError): Item {
  deps.wakeCheck();
  return unitItem(
    unit,
    "starting",
    pendingPart(unit.task.key, ["thread", "link", "status"], error),
  );
}

/** Nothing was started: every caller knows that no thread runs for the unit. */
function failedItem(unit: Unit, flags: Flags, error: unknown): Item {
  if (error instanceof Refusal) return unitItem(unit, "failed", { blockers: error.blockers });
  const detail = errorMessage(error);
  const blocker =
    error instanceof TasksError
      ? tasksBlocker(error)
      : { reason: detail, fix: retryDispatch(unit, flags) };
  return unitItem(unit, "failed", { detail, blockers: [blocker] });
}

async function reconcileExistingUnit(
  deps: CommandDeps,
  plan: Plan,
  unit: Unit,
  existing: CrewThread,
  flags: Flags,
): Promise<LinkResult> {
  const { captain } = plan;
  if (unit.role === "review" && !deps.store.reviewRound(captain.threadId, unit.task.id)) {
    const round = await deps.run(
      dispatchRound(
        deps,
        captain,
        unit.task,
        unit.baseBranch ?? "",
        flags.baseline ?? null,
        [],
        existing.thread.environmentHostId ?? null,
        undefined,
        existing.thread.projectId,
      ),
    );
    attachReviewer(deps, round, existing.thread.id);
  }
  const finished =
    existing.meta === null
      ? await converge(deps, captain, unit, existing.thread.id, existing.thread.createdAt)
      : isNeverAttachedCrew(deps, captain.threadId, existing.thread, existing.meta)
        ? await deps.run(
            reconcileCrewMember(deps, captain, existing, {
              knownTasks: new Map([[unit.task.id, unit.task]]),
              listProjects: plan.listProjects,
            }),
          )
        : null;
  if (deps.store.ownsTask(captain.threadId, unit.task.id))
    return finished ?? { notes: [], unfinished: null };
  // Released since: dispatching it again takes it back.
  recordDispatched(deps, captain, unit.task);
  const note = await delegateTask(tasksFor(deps.tasks, captain.threadId), unit.task, "app");
  return {
    notes: [...(finished?.notes ?? []), ...(note ? [note] : [])],
    unfinished: finished?.unfinished ?? null,
  };
}

/** The thread that already has the unit, with whatever its start still lacked now done. */
async function existingUnit(
  deps: CommandDeps,
  plan: Plan,
  unit: Unit,
  existing: CrewThread,
  flags: Flags,
): Promise<{ item: Item; notes: string[] }> {
  const { id: thread } = existing.thread;
  if (flags.dryRun) return { item: existingItem(deps, unit, thread, null), notes: [] };
  try {
    const done = await reconcileExistingUnit(deps, plan, unit, existing, flags);
    if (done.unfinished) deps.wakeCheck();
    return { item: existingItem(deps, unit, thread, done.unfinished), notes: done.notes };
  } catch (error) {
    const blockers =
      error instanceof Refusal
        ? error.blockers
        : [{ reason: errorMessage(error), fix: retryDispatch(unit, flags) }];
    return { item: unitItem(unit, "exists", { thread, blockers, ok: false }), notes: [] };
  }
}

/** Start one unit, or reconcile/report the existing thread that already has it. */
async function dispatchUnit(
  plan: Plan,
  unit: Unit,
  flags: Flags,
): Promise<{ item: Item; notes: string[] }> {
  const { captain, crew, deps } = plan;
  const notes: string[] = [];
  const existing = await checkCheckout(plan, crew, unit, flags);
  if (unit.blockers.length)
    return { item: unitItem(unit, "refused", { blockers: unit.blockers }), notes };
  if (existing !== undefined) {
    return existingUnit(deps, plan, unit, existing, flags);
  }
  const open = flags.again ? null : openStart(deps, captain.threadId, unit.task.id, unit.role);
  if (open) return { item: startingItem(deps, unit, open), notes };
  const { choice, role } = unit;
  if (choice === null)
    return {
      item: failedItem(unit, flags, new Error("previous crew thread is no longer live")),
      notes,
    };
  const presetName = rungPresetName(role, choice.rung);
  const defaults = resolveRoleDefaults(role, plan.settings);
  if (flags.dryRun) {
    const usesWorktree =
      defaults.machineId !== null ||
      unit.baseBranch !== undefined ||
      defaults.environmentKind === "new-worktree";
    const branch = usesWorktree
      ? (unit.baseBranch ?? defaults.baseBranch ?? "the default branch")
      : "the shared checkout";
    return {
      item: unitItem(unit, "planned", {
        detail: `${rungDetail(choice)} · preset ${presetName} · machine ${defaults.machineId ?? "the repo's source machine"} · branch ${branch}`,
      }),
      notes,
    };
  }
  try {
    const started = await deps.run(
      spawnCrew(deps, captain, {
        bbProjectId: unit.bbProjectId,
        taskId: unit.task.id,
        taskKey: unit.task.key,
        task: unit.task,
        role,
        rung: choice.rung,
        spec: choice.spec,
        defaults,
        baseBranch: unit.baseBranch,
        baseline: flags.baseline,
        neutralAttachmentIds: flags.neutralAttachmentIds,
        again: flags.again,
        afterAsk: flags.afterAsk,
        known: new Set(crew.map((member) => member.thread.id)),
        cache: plan.reader,
        listProjects: plan.listProjects,
      }),
    );
    notes.push(...started.notes);
    if (started.unfinished) deps.wakeCheck();
    return {
      item: runningItem(unit.task.key, role, "started", started.threadId, started.unfinished, {
        detail: rungDetail(choice),
        data: unitData(unit),
      }),
      notes,
    };
  } catch (error) {
    if (error instanceof StartPendingError) return { item: startingItem(deps, unit, error), notes };
    return { item: failedItem(unit, flags, error), notes };
  }
}

/**
 * Bring a legacy thread without Captain metadata to the state a fresh dispatch
 * leaves: preserve its recorded `rung` and `baseBranch` (backfilling
 * `crew_roles` only when absent), advance `backlog`/`todo` to `in_progress`,
 * and ensure its push level is set.
 */
async function converge(
  deps: CommandDeps,
  captain: Captain,
  unit: Unit,
  threadId: string,
  createdAt: number,
): Promise<LinkResult | null> {
  const existing = deps.store.crewRole(threadId);
  if (existing === null) {
    // A backfilled thread owes a report from its creation, so one that never reports reads as stalled.
    deps.store.backfillCrewRole({
      threadId,
      captainId: captain.threadId,
      role: unit.role,
      reportDueSince: createdAt,
      contractSent: true,
      rung: unit.choice?.rung ?? null,
      baseBranch: unit.baseBranch ?? null,
      attachedAt: null,
    });
  } else if (existing.attachedAt !== null) {
    return null;
  }
  // Before the first remote delegation, so a release meanwhile stays a release.
  recordDispatched(deps, captain, unit.task);
  const tasks = tasksFor(deps.tasks, captain.threadId);
  const result = await deps.run(finishCrew({ ...deps, tasks }, captain, unit.task, threadId));
  const push = existing === null ? await deps.run(applyPushLevel(deps.bb, threadId)) : null;
  return { ...result, notes: [...result.notes, ...(push === null ? [] : [push])] };
}

async function selectCheckout(deps: CommandDeps, captain: Captain, address: string) {
  const direct = captain.repos.find((r) => r.bbProjectId === address);
  if (direct) return direct.bbProjectId;

  const projects = await deps.bb.sdk.projects.list();
  const matches = captain.repos.filter(
    (r) =>
      r.linearTeamKey === address.toUpperCase() ||
      projects.some(
        (p) => p.id === r.bbProjectId && p.name.toLowerCase() === address.toLowerCase(),
      ),
  );
  if (matches.length !== 1)
    throw new Refusal([
      {
        reason: (matches.length ? "Ambiguous" : "Unregistered") + " checkout project " + address,
        fix: "pass a project ID from bb captain repo list",
      },
    ]);
  return matches[0]!.bbProjectId;
}

async function checkCheckout(
  { deps, captain, reader }: Pick<RungCtx, "deps" | "captain" | "reader">,
  crew: readonly CrewThread[],
  unit: Unit,
  flags: Flags,
) {
  const { role, task } = unit;
  const existing = flags.again
    ? undefined
    : findExistingCrewForTask(deps, captain.threadId, crew, task.id, role);
  // One in a project deleted since cannot say where the task is now.
  const implementations: CrewThread[] = [];
  if (role === "review")
    for (const member of crewOnTask(crew, task, "implement"))
      if (!(await deps.run(reader.projectDeleted(member.thread.projectId))))
        implementations.push(member);
  unit.bbProjectId =
    flags.bbProjectId ?? implementations[0]?.thread.projectId ?? existing?.thread.projectId;
  if (implementations.some((m) => m.thread.projectId !== unit.bbProjectId))
    unit.blockers.push({
      reason: "Review checkout must match Implement for " + task.key,
      fix: "use the Implement project and retire conflicting Implement threads",
    });
  if (
    unit.bbProjectId !== undefined &&
    !captain.repos.some((r) => r.bbProjectId === unit.bbProjectId)
  )
    unit.blockers.push({
      reason: "Unregistered checkout project " + unit.bbProjectId,
      fix: "bb captain repo list",
    });
  if (existing && unit.bbProjectId && existing.thread.projectId !== unit.bbProjectId)
    unit.blockers.push({
      reason: "Existing " + role + " thread uses a different project",
      fix: `to start another one there, ${dispatchIn(unit.bbProjectId, unit, { ...flags, again: true })}`,
    });
  return existing;
}
