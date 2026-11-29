import { cliCommand } from "@get-bb/plugin-sdk";
import { adoptThread } from "../adopt.ts";
import { actingFor } from "../caller.ts";
import { crewOnTask, readCrew, resolveTask, tasksBlocker, type CrewThread } from "../crew.ts";
import { guard, refuse, render, type Blocker, type Item } from "../output.ts";
import { rungLabel, type LadderRole, type Rung } from "../../contract/ladder.ts";
import {
  pickRung,
  readPool,
  roleLadder,
  rungPresetName,
  type PoolView,
  type RungChoice,
} from "../ladder.ts";
import { recordDispatched } from "../owners.ts";
import type { Captain } from "../registry.ts";
import { parseDispatchRoles, resolveRoleDefaults, ROLE_SPECS, type Role } from "../roles.ts";
import { createCheckReader, rungRefusal, type CheckReader } from "../rung-checks.ts";
import {
  advanceTaskToInProgress,
  applyPushLevel,
  findExistingCrewForTask,
  isNeverAttachedCrew,
  reconcileCrewMember,
  spawnCrew,
  SpawnError,
} from "../spawn.ts";
import { TasksError, type TasksPreset } from "../tasks-client.ts";
import { TrackerError, type TrackerProject, type TrackerTask } from "../tracker.ts";
import { CAPTAIN_OPTION, JSON_OPTION, type CommandDeps } from "./deps.ts";

/** One task and role to start, with everything resolved before anything spawns. */
type Unit = {
  task: TrackerTask;
  role: Role;
  /** The ladder rung it starts on. */
  choice: RungChoice | null;
  /** The base branch Captain starts the worktree from, when one is set. */
  baseBranch: string | undefined;
  blockers: Blocker[];
};

type Plan = {
  captain: Captain;
  units: Unit[];
  /** The live crew as read during validation. */
  crew: CrewThread[];
  /** Every Tasks preset, as read during validation. */
  presets: TasksPreset[];
  /** Memoized host/project reader shared by rung checks and spawns. */
  reader: CheckReader;
  /** Memoized Tasks project list shared across units in one dispatch. */
  listProjects: () => Promise<TrackerProject[]>;
};

type Flags = {
  again: boolean;
  dryRun: boolean;
  baseBranch: string | undefined;
  thread: string | undefined;
  /** `--rung`: start on this rung, eligible or not; null when it is not a whole number from 1. */
  rung: number | null | undefined;
};

export function dispatchCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Start crew threads on tasks through Tasks' dispatch, with parent, stuck notifications, preset and requires checked",
    positionals: [
      {
        name: "task",
        required: true,
        variadic: true,
        description: "Task keys, such as PLUG-14; case-insensitive",
      },
    ],
    options: {
      role: {
        type: "string",
        required: true,
        repeatable: true,
        split: ",",
        placeholder: "role",
        description: "Implement or Review; comma-separate roles that do not depend on each other",
      },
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
      "dry-run": {
        type: "boolean",
        description: "Print the resolved rung, preset, machine and branch without spawning",
      },
      captain: CAPTAIN_OPTION,
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain dispatch", json, async () => {
        const flags: Flags = {
          again: input.options.again,
          dryRun: input.options["dry-run"],
          baseBranch: input.options["base-branch"]?.trim() || undefined,
          thread: input.options.thread?.trim() || undefined,
          rung: parseRungFlag(input.options.rung),
        };
        const { captain } = await actingFor(deps, ctx, {
          captain: input.options.captain,
        });
        const threadId = flags.thread;
        if (threadId !== undefined) {
          const adopted = await deps.taskGuard(`adopt:${threadId}`, () =>
            adoptThread(deps, captain, input.positionals.task, input.options.role, threadId, flags),
          );
          return render([adopted.item], json, adopted.notes);
        }
        const plan = await validateDispatch(
          deps,
          captain,
          input.positionals.task,
          input.options.role,
          flags,
        );
        if ("blockers" in plan) return refuse("captain dispatch", plan.blockers, json);
        const notes: string[] = [];
        const refused = plan.units.filter((unit) => unit.blockers.length > 0);
        if (refused.length > 0) {
          // Validate, then act: one refused unit starts nothing.
          return render(
            plan.units.map((unit) =>
              unit.blockers.length > 0
                ? unitItem(unit, "refused", { blockers: unit.blockers })
                : unitItem(unit, "held", {
                    detail: `nothing started: ${refused.length} refused`,
                  }),
            ),
            json,
            plan.poolUnread ? [POOL_UNREAD] : [],
          );
        }
        if (plan.poolUnread) notes.push(POOL_UNREAD);
        const byTask = new Map<string, Unit[]>();
        for (const unit of plan.units) {
          byTask.set(unit.task.key, [...(byTask.get(unit.task.key) ?? []), unit]);
        }
        const results = await Promise.all(
          [...byTask].map(([key, units]) =>
            deps.taskGuard(key, async (waited) => {
              // A dispatch that waited on another of the same task must see that one's thread.
              let crew = plan.crew;
              if (waited) {
                try {
                  crew = await readCrew(deps, plan.captain.threadId);
                } catch (error) {
                  const message = error instanceof Error ? error.message : String(error);
                  const blocker =
                    error instanceof TasksError
                      ? { ...tasksBlocker(error), fix: `rerun bb captain dispatch ${key}` }
                      : { reason: message, fix: `rerun bb captain dispatch ${key}` };
                  return units.map((unit) =>
                    unitItem(unit, "failed", { detail: message, blockers: [blocker] }),
                  );
                }
              }
              const items: Item[] = [];
              for (const unit of units) {
                const result = await dispatchUnit(deps, plan, unit, crew, flags);
                items.push(result.item);
                notes.push(...result.notes);
              }
              return items;
            }),
          ),
        );
        return render(results.flat(), json, notes);
      });
    },
  });
}

function validateDispatchInputs(
  deps: CommandDeps,
  roleNames: readonly string[],
  rung: number | null | undefined,
): { roles: Role[]; forced: number | undefined; blockers: Blocker[] } {
  const blockers: Blocker[] = [];
  if (rung === null) {
    blockers.push({ reason: "--rung takes a whole number from 1", fix: "pass --rung 1, 2, ..." });
  }
  const { roles, blockers: roleBlockers } = parseDispatchRoles(roleNames);
  blockers.push(...roleBlockers);

  const forced = rung ?? undefined;
  for (const role of roles) {
    const { rungs } = roleLadder(deps.store, role as LadderRole);
    if (forced !== undefined && forced > rungs.length) {
      blockers.push({
        reason: `${ROLE_SPECS[role].label}'s ladder has ${rungs.length} rung${rungs.length === 1 ? "" : "s"}, not ${forced}`,
        fix: `pass --rung 1 to ${rungs.length}, or add a rung in Captain settings`,
      });
    }
  }
  return { roles, forced, blockers };
}

function noRungBlocker(
  taskKey: string,
  label: string,
  choice: Extract<Awaited<ReturnType<typeof pickRung>>, { rung: null }>,
): Blocker {
  const poolFix = `bb captain dispatch ${taskKey} --role ${label} --rung <n> to start on a rung the pool skipped anyway; bb pool status shows when accounts reset`;
  let fix = "add a rung in Captain settings";
  if (choice.poolSkipped) {
    fix = [...choice.fixes, poolFix].join("; ");
  } else if (choice.fixes.length > 0) {
    fix = `${choice.fixes.join("; ")}; or add a rung in Captain settings`;
  }
  return {
    reason: `no rung of ${label}'s ladder can start now: ${choice.skipped.join("; ")}`,
    fix,
  };
}

async function planUnitRung(
  deps: CommandDeps,
  captain: Captain,
  unit: Unit,
  presets: readonly TasksPreset[],
  pool: PoolView | null,
  reader: CheckReader,
  forced: number | undefined,
  now: number,
): Promise<void> {
  const role = unit.role as LadderRole;
  const bbProjectId =
    captain.repos.find((repo) => unit.task.key.startsWith(`${repo.tasksProjectKey}-`))
      ?.bbProjectId ?? null;
  const check = (rung: number, spec: Rung) =>
    reader.rungCheck({
      role,
      rung,
      providerId: spec.providerId,
      presets,
      bbProjectId,
      rungPresetName: (n) => rungPresetName(role, n),
    });
  const ladder = roleLadder(deps.store, role).rungs;
  const choice = await pickRung(ladder, pool, now, { forced, check });
  const label = ROLE_SPECS[role].label;
  // A forced rung skips the pool, not bb: a thread bb would refuse is not started.
  const refusal =
    choice.rung !== null && choice.forced
      ? rungRefusal(choice.spec, await check(choice.rung, choice.spec))
      : null;
  if (choice.rung !== null && refusal !== null) {
    unit.blockers.push({
      reason: `rung ${choice.rung} ${rungLabel(choice.spec)}: ${refusal.reason}`,
      fix: refusal.fix,
    });
  } else if (choice.rung === null) {
    unit.blockers.push(noRungBlocker(unit.task.key, label, choice));
  } else {
    unit.choice = choice;
  }
}

/** Read and check everything before spawning anything; collect every blocker. */
async function validateDispatch(
  deps: CommandDeps,
  captain: Captain,
  keys: readonly string[],
  roleNames: readonly string[],
  flags: Flags,
): Promise<(Plan & { poolUnread: boolean }) | { blockers: Blocker[] }> {
  const { roles, forced, blockers } = validateDispatchInputs(deps, roleNames, flags.rung);
  if (blockers.length > 0) return { blockers };

  const uniqueKeys = [...new Set(keys.map((key) => key.trim().toUpperCase()))];
  const readsPool = forced === undefined;
  let presets: TasksPreset[];
  let crew: CrewThread[];
  let resolved: ({ task: TrackerTask } | { blocker: Blocker })[];
  let pool: PoolView | null = null;
  try {
    [presets, crew, resolved, pool] = await Promise.all([
      deps.tasks.listPresets(),
      readCrew(deps, captain.threadId),
      Promise.all(uniqueKeys.map((key) => resolveTask(deps, captain, key))),
      readsPool ? readPool(deps.bb) : Promise.resolve(null),
    ]);
  } catch (error) {
    if (error instanceof TrackerError || error instanceof TasksError)
      return { blockers: [tasksBlocker(error)] };
    throw error;
  }
  // A bad key refuses the whole command: nothing names the unit.
  const keyBlockers = resolved.flatMap((entry) => ("blocker" in entry ? [entry.blocker] : []));
  if (keyBlockers.length > 0) return { blockers: keyBlockers };

  const now = deps.now();
  const units: Unit[] = [];
  // One reader per call: each machine, project and provider list is read once, and only for rungs a unit would start on.
  const reader = createCheckReader(deps.bb);
  let trackerProjects: Promise<TrackerProject[]> | undefined;
  const listProjects = () => (trackerProjects ??= deps.tracker.listProjects());
  const tasks = resolved.flatMap((entry) => ("task" in entry ? [entry.task] : []));

  for (const task of tasks) {
    for (const role of roles) {
      const unit = requires(task, role, crew, flags.baseBranch);
      // A live (or metadata-matched unhandled) thread on the task and role reports exists; only a start needs a rung.
      const starts =
        flags.again ||
        findExistingCrewForTask(deps, captain.threadId, crew, task.id, task.key, role) ===
          undefined;
      if (starts) {
        await planUnitRung(deps, captain, unit, presets, pool, reader, forced, now);
      }
      units.push(unit);
    }
  }
  return {
    captain,
    units,
    crew,
    presets,
    reader,
    listProjects,
    poolUnread: readsPool && pool === null,
  };
}

const POOL_UNREAD =
  "note: Account Pooler status not read, so rung 1 was taken without an eligibility check";

/** `--rung`: undefined when absent, null when not a whole number from 1. */
function parseRungFlag(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return /^[1-9]\d*$/u.test(trimmed) ? Number(trimmed) : null;
}

/** `rung 2 codex gpt-6-astra high (forced)`, with the rungs passed over on the way. */
function rungDetail(choice: RungChoice): string {
  const head = `rung ${choice.rung} ${rungLabel(choice.spec)}${choice.forced ? " (forced)" : ""}`;
  return choice.skipped.length === 0 ? head : `${head}; skipped ${choice.skipped.join("; ")}`;
}

/**
 * A role's `requires`. Review needs the task's Implement thread on its own
 * worktree, whose branch becomes Review's base: a shared checkout's branch is
 * `main` or the workspace branch, not the task's. `--base-branch` overrides it.
 * The `bug` triage gate on Implement arrives with Triage in Phase 5.
 */
function requires(
  task: TrackerTask,
  role: Role,
  crew: readonly CrewThread[],
  baseBranch: string | undefined,
): Unit {
  const unit: Unit = { task, role, choice: null, baseBranch, blockers: [] };
  if (role !== "review" || baseBranch !== undefined) return unit;
  const [implement] = crewOnTask(crew, task.key, "implement");
  const fix = `bb captain dispatch ${task.key} --role Review --base-branch <task branch>`;
  if (implement === undefined) {
    unit.blockers.push({
      reason: `${task.key} has no live Implement thread`,
      fix: `bb captain dispatch ${task.key} --role Implement first, or ${fix}`,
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

function unitItem(
  unit: Unit,
  state: string,
  extra: { thread?: string; detail?: string; blockers?: Blocker[]; ok?: boolean } = {},
): Item {
  const label = ROLE_SPECS[unit.role].label;
  const ok =
    extra.ok ??
    (state === "started" || state === "exists" || state === "planned" || state === "adopted");
  return {
    id: unit.task.key,
    ok,
    lead: `${extra.thread ?? "-"}  ${label}`,
    state,
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    data: {
      thread: extra.thread ?? null,
      role: label,
      preset:
        unit.choice === null ? label : rungPresetName(unit.role as LadderRole, unit.choice.rung),
      rung: unit.choice?.rung ?? null,
      providerId: unit.choice?.spec.providerId ?? null,
      model: unit.choice?.spec.model ?? null,
      reasoningLevel: unit.choice?.spec.reasoningLevel ?? null,
      skipped: unit.choice?.skipped ?? [],
      baseBranch: unit.baseBranch ?? null,
    },
    ...(extra.blockers === undefined ? {} : { blockers: extra.blockers }),
  };
}

function failedUnit(unit: Unit, error: unknown, retry: string, notes: string[]) {
  if (error instanceof SpawnError) {
    return {
      item: unitItem(unit, "failed", {
        detail: error.message,
        blockers: [{ reason: error.message, fix: retry }],
      }),
      notes,
    };
  }
  if (error instanceof TasksError || error instanceof TrackerError) {
    return {
      item: unitItem(unit, "failed", {
        detail: error.message,
        blockers: [
          {
            reason: error.message,
            fix: error.timedOut
              ? `${retry}; a thread that started late reports exists`
              : "bb plugin list; check scott-tasks, then rerun",
          },
        ],
      }),
      notes,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    item: unitItem(unit, "failed", {
      detail: message,
      blockers: [{ reason: message, fix: retry }],
    }),
    notes,
  };
}

function dryRunDetail(
  choice: RungChoice,
  presetName: string,
  defaults: ReturnType<typeof resolveRoleDefaults>,
  baseBranch: string | undefined,
): string {
  const machine = defaults.machineId ?? "the repo's source machine";
  const usesWorktree =
    defaults.machineId !== null ||
    baseBranch !== undefined ||
    defaults.environmentKind === "new-worktree";
  const branch = usesWorktree
    ? (baseBranch ?? defaults.baseBranch ?? "the default branch")
    : "the shared checkout";
  return `${rungDetail(choice)} · preset ${presetName} · machine ${machine} · branch ${branch}`;
}

/** Start one unit, or reconcile/report the existing thread that already has it. */
async function dispatchUnit(
  deps: CommandDeps,
  plan: Plan,
  unit: Unit,
  crew: readonly CrewThread[],
  flags: Flags,
): Promise<{ item: Item; notes: string[] }> {
  const { captain } = plan;
  const notes: string[] = [];
  const retry = `rerun bb captain dispatch ${unit.task.key} --role ${ROLE_SPECS[unit.role].label}`;
  const existing = flags.again
    ? undefined
    : findExistingCrewForTask(deps, captain.threadId, crew, unit.task.id, unit.task.key, unit.role);
  if (existing !== undefined) {
    if (!flags.dryRun) {
      try {
        if (existing.meta !== null) {
          if (isNeverAttachedCrew(deps, captain.threadId, existing.thread.id, existing.meta)) {
            notes.push(
              ...(await reconcileCrewMember(deps, captain, existing, {
                knownTasks: new Map([[unit.task.id, unit.task]]),
                listProjects: plan.listProjects,
              })),
            );
          }
        } else {
          notes.push(
            ...(await converge(deps, captain, unit, existing.thread.id, existing.thread.createdAt)),
          );
        }
        // The task already has this Captain's thread on it, so it is this Captain's.
        recordDispatched(deps, captain, unit.task);
      } catch (error) {
        return failedUnit(unit, error, retry, notes);
      }
    }
    return { item: unitItem(unit, "exists", { thread: existing.thread.id }), notes };
  }
  const choice = unit.choice;
  if (choice === null) {
    return failedUnit(unit, new Error("previous crew thread is no longer live"), retry, notes);
  }
  const role = unit.role as LadderRole;
  const presetName = rungPresetName(role, choice.rung);
  const defaults = resolveRoleDefaults(role, plan.presets, presetName);
  if (flags.dryRun) {
    return {
      item: unitItem(unit, "planned", {
        detail: dryRunDetail(choice, presetName, defaults, unit.baseBranch),
      }),
      notes,
    };
  }

  try {
    const started = await spawnCrew(deps, captain, {
      taskId: unit.task.id,
      taskKey: unit.task.key,
      task: unit.task,
      role,
      rung: choice.rung,
      spec: choice.spec,
      defaults,
      baseBranch: unit.baseBranch,
      known: new Set(crew.map((member) => member.thread.id)),
      cache: plan.reader,
      listProjects: plan.listProjects,
    });
    notes.push(...started.notes);
    // Owned only once a thread started: a refused spawn leaves the task unowned.
    recordDispatched(deps, captain, unit.task);
    return {
      item: unitItem(unit, "started", { thread: started.threadId, detail: rungDetail(choice) }),
      notes,
    };
  } catch (error) {
    return failedUnit(unit, error, retry, notes);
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
): Promise<string[]> {
  const notes: string[] = [];
  const existing = deps.store.crewRole(threadId);
  const firstAttach = existing === null || existing.attachedAt === null;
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
      attachedAt: deps.now(),
    });
  } else if (existing.attachedAt === null) {
    deps.store.markCrewAttached(threadId, deps.now());
  }
  if (firstAttach) {
    const statusNote = await advanceTaskToInProgress(deps, captain, unit.task);
    if (statusNote !== null) notes.push(statusNote);
  }
  if (existing === null) {
    const warning = await applyPushLevel(deps.bb, threadId);
    if (warning !== null) notes.push(warning);
  }
  return notes;
}
