import { LADDER_ROLES, type LadderRole } from "../contract/ladder.ts";
import type { AdoptInput, AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import type { CommandDeps } from "./commands/deps.ts";
import {
  crewMetadataPayload,
  crewOnTask,
  isActive,
  LIVE_STATUSES,
  readCrew,
  resolveTask,
  steer,
  steerCrew,
  tasksBlocker,
  type CrewThread,
} from "./crew.ts";
import { withDeadline } from "./deadline.ts";
import { roleLadder } from "./ladder.ts";
import { Refusal, type Blocker, type Item } from "./output.ts";
import { recordDispatched } from "./owners.ts";
import type { Captain } from "./registry.ts";
import { parseDispatchRoles, ROLE_SPECS, type Role } from "./roles.ts";
import { applyPushLevel, roleContract, SPAWN_SDK_DEADLINE_MS } from "./spawn.ts";
import { TasksError } from "./tasks-client.ts";
import { TrackerError, type TrackerProject, type TrackerTask } from "./tracker.ts";

/**
 * Thread adoption: both `bb captain dispatch --thread` and the thread menu's
 * Adopt into Captain dialog run through `adoptThread` here.
 */

/** How many open tasks each repo offers in the dialog. */
export const ADOPT_TASKS_PER_REPO = 100;

export type AdoptFlags = {
  again: boolean;
  dryRun: boolean;
  baseBranch: string | undefined;
  /** `--rung`: start on this rung, eligible or not; null when it is not a whole number from 1. */
  rung: number | null | undefined;
  /** The Captain the thread is crew of now, when the user chose to move it here. */
  moveFrom?: string;
  /**
   * Runs once every refusal has passed and before anything is written, such
   * as a move detaching the thread from its old task. A throw stops the adopt.
   */
  beforeWrite?: (task: TrackerTask) => Promise<void>;
};

type Adoptee = Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>;

type PluginMetadataValue = Exclude<
  Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["getPluginMetadata"]>>[string],
  undefined
>;
type PreviousCrew = { present: true; value: PluginMetadataValue } | { present: false };

/** What an adopted thread is told: the report contract and its role contract. */
export function adoptionContract(
  deps: CommandDeps,
  captain: Captain,
  role: Role,
  taskKey: string,
): string {
  return deps.files.read("adopted", {
    captain: JSON.stringify(captain.name),
    role: ROLE_SPECS[role].label,
    task: taskKey,
    report: deps.files.read("report"),
    contract: roleContract(deps, role),
  });
}

/** The thread to bring in, or a refusal naming it when bb has none. */
export async function readAdoptee(deps: CommandDeps, threadId: string): Promise<Adoptee> {
  try {
    return await deps.bb.sdk.threads.get({ threadId });
  } catch (error) {
    throw new Refusal([
      { reason: `no thread ${threadId}: ${(error as Error).message}`, fix: "bb thread list" },
    ]);
  }
}

/**
 * Why this thread cannot join this Captain's crew: a fork, archived, a Captain
 * itself, or another Captain's crew. Read before anything is written, so a
 * caller that creates a task first can refuse without leaving one behind.
 */
export function adoptionBlockers(
  deps: CommandDeps,
  captain: Captain,
  thread: Pick<Adoptee, "id" | "originKind" | "archivedAt" | "parentThreadId">,
  retry: { task: string; role: string } | null,
  /** The Captain the user chose to move the thread from; its parent then is no blocker. */
  moveFrom?: string,
): Blocker[] {
  const threadId = thread.id;
  const blockers: Blocker[] = [];
  if (thread.originKind !== null) {
    blockers.push({
      reason: `${threadId} is a fork, and bb never tells a fork's parent about its turns`,
      fix:
        retry === null
          ? "start a new crew thread for this work instead"
          : `bb captain dispatch ${retry.task} --role ${retry.role} to start a new thread`,
    });
  }
  if (thread.archivedAt !== null) {
    blockers.push({ reason: `${threadId} is archived`, fix: `bb thread unarchive ${threadId}` });
  }
  if (deps.registry.get(threadId) !== null) {
    blockers.push({ reason: `${threadId} is a Captain`, fix: "pass a crew thread" });
  }
  const parent = deps.registry.get(thread.parentThreadId ?? null);
  if (parent !== null && parent.threadId !== captain.threadId && parent.threadId !== moveFrom) {
    blockers.push({
      reason: `${threadId} is crew of the ${parent.name} Captain`,
      fix: `Adopt into Captain from the thread's menu moves it in one step, or run bb thread update ${threadId} --clear-parent-thread first`,
    });
  }
  return blockers;
}

function adoptItem(
  taskKey: string,
  role: Role,
  state: string,
  extra: { thread?: string; detail?: string; blockers?: Blocker[]; ok?: boolean } = {},
): Item {
  const label = ROLE_SPECS[role].label;
  const ok =
    extra.ok ??
    (state === "started" || state === "exists" || state === "planned" || state === "adopted");
  return {
    id: taskKey,
    ok,
    lead: `${extra.thread ?? "-"}  ${label}`,
    state,
    ...(extra.detail === undefined ? {} : { detail: extra.detail }),
    data: {
      thread: extra.thread ?? null,
      role: label,
      preset: label,
      rung: null,
      providerId: null,
      model: null,
      reasoningLevel: null,
      skipped: [],
      baseBranch: null,
    },
    ...(extra.blockers === undefined ? {} : { blockers: extra.blockers }),
  };
}

function validateAdoptionInputs(
  deps: CommandDeps,
  keys: readonly string[],
  roleNames: readonly string[],
  flags: AdoptFlags,
  pendingTask: boolean,
): { uniqueKeys: string[]; role: Role; blockers: Blocker[] } {
  const blockers: Blocker[] = [];
  if (flags.rung === null) {
    blockers.push({ reason: "--rung takes a whole number from 1", fix: "pass --rung 1, 2, ..." });
  }
  if (flags.rung !== undefined) {
    blockers.push({
      reason: "--rung picks a new thread's model; a thread brought in with --thread keeps its own",
      fix: "drop --rung",
    });
  }
  const { roles, blockers: roleBlockers } = parseDispatchRoles(roleNames);
  blockers.push(...roleBlockers);

  const uniqueKeys = [...new Set(keys.map((key) => key.trim().toUpperCase()))];
  const taskCount = pendingTask ? 0 : 1;
  if (uniqueKeys.length !== taskCount || roles.length > 1) {
    blockers.push({
      reason: "--thread brings one thread in for one task and one role",
      fix: "pass one task key and one --role with --thread",
    });
  }
  if (flags.baseBranch !== undefined) {
    blockers.push({
      reason: "--base-branch applies to a new thread, not one brought in with --thread",
      fix: "drop --base-branch",
    });
  }
  const forced = flags.rung ?? undefined;
  for (const role of roles) {
    const { rungs } = roleLadder(deps.store, role as LadderRole);
    if (forced !== undefined && forced > rungs.length) {
      blockers.push({
        reason: `${ROLE_SPECS[role].label}'s ladder has ${rungs.length} rung${rungs.length === 1 ? "" : "s"}, not ${forced}`,
        fix: `pass --rung 1 to ${rungs.length}, or add a rung in Captain settings`,
      });
    }
  }
  return { uniqueKeys, role: roles[0] as Role, blockers };
}

async function validateAdoption(
  deps: CommandDeps,
  captain: Captain,
  keys: readonly string[],
  roleNames: readonly string[],
  flags: AdoptFlags,
  pendingTask = false,
): Promise<
  { crew: CrewThread[]; task: TrackerTask | undefined; role: Role } | { blockers: Blocker[] }
> {
  const { uniqueKeys, role, blockers } = validateAdoptionInputs(
    deps,
    keys,
    roleNames,
    flags,
    pendingTask,
  );
  if (blockers.length > 0) return { blockers };

  let crew: CrewThread[];
  let resolved: ({ task: TrackerTask } | { blocker: Blocker })[];
  try {
    [crew, resolved] = await Promise.all([
      readCrew(deps, captain.threadId),
      Promise.all(uniqueKeys.map((key) => resolveTask(deps, captain, key))),
    ]);
  } catch (error) {
    if (error instanceof TrackerError || error instanceof TasksError)
      return { blockers: [tasksBlocker(error)] };
    throw error;
  }
  const keyBlockers = resolved.flatMap((entry) => ("blocker" in entry ? [entry.blocker] : []));
  if (keyBlockers.length > 0) return { blockers: keyBlockers };
  const first = resolved[0];
  return { crew, task: first !== undefined && "task" in first ? first.task : undefined, role };
}

/**
 * `bb captain dispatch <task> --role <role> --thread <id>`: validate, then
 * bring the thread in. The CLI and the sidebar's Adopt dialog both call this,
 * so both set parent, notifications, the Tasks attachment, the role record and
 * the contract the same way. A refusal throws `Refusal`, which each caller's
 * guard turns into its own output.
 */
export async function adoptThread(
  deps: CommandDeps,
  captain: Captain,
  keys: readonly string[],
  roleNames: readonly string[],
  threadId: string,
  flags: AdoptFlags,
): Promise<{ item: Item; notes: string[] }> {
  const plan = await validateAdoption(deps, captain, keys, roleNames, flags);
  if ("blockers" in plan) throw new Refusal(plan.blockers);
  if (plan.task === undefined) throw new Error("adoption without a unit");
  return await adopt(deps, captain, plan.crew, plan.task, plan.role, threadId, flags);
}

/**
 * Every refusal `adoptThread` would raise for one role, run before its task
 * exists: adoption validation without a key, then the thread's own checks. A
 * caller that creates the task first runs this so a refusal creates nothing.
 */
export async function checkAdoption(
  deps: CommandDeps,
  captain: Captain,
  roleName: string,
  threadId: string,
  /** The Captain the user chose to move the thread from. */
  moveFrom?: string,
): Promise<Blocker[]> {
  const flags: AdoptFlags = {
    again: false,
    dryRun: false,
    baseBranch: undefined,
    rung: undefined,
  };
  const plan = await validateAdoption(deps, captain, [], [roleName], flags, true);
  if ("blockers" in plan) return plan.blockers;
  return adoptionBlockers(deps, captain, await readAdoptee(deps, threadId), null, moveFrom);
}

async function writeAdoptionMetadata(
  deps: CommandDeps,
  captainId: string,
  threadId: string,
  task: TrackerTask,
  role: Role,
): Promise<{ ok: true; previous: PreviousCrew } | { ok: false; detail: string }> {
  try {
    const current = await withDeadline(
      (sig) => deps.bb.sdk.threads.getPluginMetadata({ threadId, signal: sig }),
      SPAWN_SDK_DEADLINE_MS,
    );
    const existing = Object.hasOwn(current, "crew") ? current["crew"] : undefined;
    const previous: PreviousCrew =
      existing === undefined ? { present: false } : { present: true, value: existing };
    await withDeadline(
      (sig) =>
        deps.bb.sdk.threads.updatePluginMetadata({
          threadId,
          set: crewMetadataPayload({
            captainId,
            taskId: task.id,
            taskKey: task.key,
            role,
            rung: null,
            baseBranch: null,
          }),
          signal: sig,
        }),
      SPAWN_SDK_DEADLINE_MS,
    );
    return { ok: true, previous };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, detail: `could not update thread metadata: ${message}` };
  }
}

async function restoreAdoptionMetadata(
  deps: CommandDeps,
  threadId: string,
  previous: PreviousCrew,
): Promise<void> {
  await withDeadline(
    (sig) =>
      deps.bb.sdk.threads.updatePluginMetadata({
        threadId,
        ...(previous.present ? { set: { crew: previous.value } } : { remove: ["crew"] }),
        signal: sig,
      }),
    SPAWN_SDK_DEADLINE_MS,
  ).catch((error: unknown) => {
    deps.bb.log.warn(`adopt metadata rollback for ${threadId} failed: ${(error as Error).message}`);
  });
}

async function attachAndRecordAdoption(
  deps: CommandDeps,
  captain: Captain,
  task: TrackerTask,
  role: Role,
  threadId: string,
): Promise<{ item: Item; notes: string[] } | null> {
  const metaWrite = await writeAdoptionMetadata(deps, captain.threadId, threadId, task, role);
  if (!metaWrite.ok) {
    return {
      item: adoptItem(task.key, role, "failed", {
        thread: threadId,
        detail: metaWrite.detail,
        blockers: [
          {
            reason: metaWrite.detail,
            fix: `rerun bb captain dispatch ${task.key} --role ${ROLE_SPECS[role].label} --thread ${threadId}`,
          },
        ],
      }),
      notes: [],
    };
  }
  try {
    await deps.tasks.attachThread({
      taskId: task.id,
      threadId,
      presetName: ROLE_SPECS[role].label,
    });
  } catch (error) {
    await restoreAdoptionMetadata(deps, threadId, metaWrite.previous);
    if (!(error instanceof TasksError)) throw error;
    return {
      item: adoptItem(task.key, role, "failed", {
        thread: threadId,
        detail: error.message,
        blockers: [
          {
            reason: error.message,
            fix: `rerun bb captain dispatch ${task.key} --thread ${threadId}`,
          },
        ],
      }),
      notes: [],
    };
  }
  const attachedAt = deps.now();
  deps.issues.bind({
    threadId,
    taskId: task.id,
    taskKey: task.key,
    captainId: captain.threadId,
    role,
    rung: null,
    presetName: ROLE_SPECS[role].label,
    liveStatus: null,
    source: "dispatch",
    attachedAt,
    updatedAt: attachedAt,
  });
  recordDispatched(deps, captain, task);
  const prior = deps.store.crewRole(threadId);
  const newCaptain = prior?.captainId !== captain.threadId;
  const newRole = newCaptain || prior?.role !== role;
  // New to this Captain: only rules from now on top its messages. A role change keeps unseen rules.
  deps.store.finishAdoption(
    threadId,
    newRole
      ? {
          threadId,
          captainId: captain.threadId,
          role,
          reportDueSince: null,
          contractSent: false,
          attachedAt,
        }
      : null,
    newCaptain ? deps.store.latestRuleId(captain.threadId) : null,
  );
  if (!newRole) deps.store.markCrewAttached(threadId, attachedAt);
  return null;
}

/**
 * Bring an existing thread into the crew: parent and `stuck`, attached to the
 * task with the role's preset, its role recorded. An active thread gets the
 * contract now; an idle one gets it with its first `tell`, so adopting never
 * starts a turn. Every step converges on a rerun.
 */
async function adopt(
  deps: CommandDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  task: TrackerTask,
  role: Role,
  threadId: string,
  flags: AdoptFlags,
): Promise<{ item: Item; notes: string[] }> {
  const thread = await readAdoptee(deps, threadId);
  const blockers = adoptionBlockers(
    deps,
    captain,
    thread,
    { task: task.key, role: ROLE_SPECS[role].label },
    flags.moveFrom,
  );
  if (blockers.length > 0) throw new Refusal(blockers);
  const other = crewOnTask(crew, task.key, role).find((member) => member.thread.id !== threadId);
  if (other !== undefined && !flags.again) {
    const item = adoptItem(task.key, role, "exists", {
      thread: other.thread.id,
      detail: `already has a live ${ROLE_SPECS[role].label} thread; pass --again to add ${threadId}`,
    });
    return { item, notes: [] };
  }
  if (flags.dryRun) {
    const item = adoptItem(task.key, role, "planned", {
      thread: threadId,
      detail: "bring in: parent, stuck, attach",
    });
    return { item, notes: [] };
  }

  await flags.beforeWrite?.(task);
  deps.store.beginAdoption(threadId, captain.threadId, task);
  if (thread.parentThreadId !== captain.threadId || thread.parentNotifications !== "stuck") {
    await deps.bb.sdk.threads.update({
      threadId,
      parentThreadId: captain.threadId,
      parentNotifications: "stuck",
    });
  }
  const failed = await attachAndRecordAdoption(deps, captain, task, role, threadId);
  if (failed !== null) return failed;
  const notes: string[] = [];
  let contract = deps.store.crewRole(threadId)?.contractSent === true ? "sent" : "on first tell";
  if (contract !== "sent" && isActive(thread.status)) {
    try {
      await steerCrew(deps, captain, threadId, adoptionContract(deps, captain, role, task.key));
      deps.store.setContractSent(threadId);
      deps.store.setReportDue(threadId, deps.now());
      contract = "sent";
    } catch (error) {
      notes.push(`contract not sent: ${(error as Error).message}`);
    }
  }
  const warning = await applyPushLevel(deps.bb, threadId);
  if (warning !== null) notes.push(warning.replace(/^warning:\s*/u, ""));
  const item = adoptItem(task.key, role, "adopted", {
    thread: threadId,
    detail: [`contract ${contract}`, ...notes].join("; "),
  });
  return {
    item: { ...item, data: { ...item.data, contractSent: contract === "sent" } },
    notes: await permissionWarnings(deps, threadId),
  };
}

/**
 * A Captain send names the Captain as sender, so bb treats it as an agent's
 * message and denies the turn's escalations instead of asking; only `full`
 * has none. One warning line for an adopted thread outside `full`; an
 * unreadable mode warns about nothing.
 */
async function permissionWarnings(
  deps: Pick<CommandDeps, "bb">,
  threadId: string,
): Promise<string[]> {
  const mode = await deps.bb.sdk.threads
    .defaultExecutionOptions({ threadId })
    .then((options) => options?.permissionMode ?? null)
    .catch(() => null);
  return mode === null || mode === "full"
    ? []
    : [
        `warning: ${threadId} runs in ${mode} permission mode; Captain tells cannot approve escalations for it`,
      ];
}

/** The IDs and keys of each thread's live task attachments. */
async function liveTasks(
  deps: CommandDeps,
  threadIds: readonly string[],
): Promise<Map<string, Map<string, string>>> {
  const live = new Map<string, Map<string, string>>();
  if (threadIds.length === 0) return live;
  try {
    for (const row of await deps.issues.read(threadIds)) {
      if (!LIVE_STATUSES.has(row.liveStatus)) continue;
      const tasks = live.get(row.threadId) ?? new Map();
      live.set(row.threadId, tasks.set(row.task.id, row.task.key));
    }
  } catch (error) {
    if (!(error instanceof TrackerError)) throw error;
  }
  return live;
}

async function pendingTaskId(
  deps: CommandDeps,
  threadId: string,
  captainId: string,
): Promise<string | null> {
  const pending = deps.store.pendingAdoption(threadId, captainId);
  if (pending === null) return null;
  // A marker written before task IDs were stored can still resolve through a former key.
  return pending.taskId ?? (await deps.tracker.getTaskByKey(pending.taskKey))?.id ?? null;
}

/**
 * The Captain each thread is live crew of on a task, else null. Crew means a
 * role record, which dispatch and adopt write once the thread is attached, or
 * a live attachment to any task in Tasks under a Captain parent, however it
 * was made. A thread whose adopt stopped before the attach has neither, so
 * the dialog can finish it, as a `dispatch --thread` rerun does.
 */
export async function crewOf(
  deps: CommandDeps,
  threadIds: readonly string[],
): Promise<Record<string, string | null>> {
  const crew: Record<string, string | null> = {};
  const unrecorded: string[] = [];
  for (const id of new Set(threadIds)) {
    const captain = deps.registry.get(deps.store.crewRole(id)?.captainId ?? null);
    crew[id] = captain?.threadId ?? null;
    if (captain === null) unrecorded.push(id);
  }
  const attached = await liveTasks(deps, unrecorded);
  await Promise.all(
    [...attached].map(async ([id, tasks]) => {
      const parent = await deps.bb.sdk.threads
        .get({ threadId: id })
        .then((thread) => thread.parentThreadId ?? null)
        .catch(() => null);
      const captain = deps.registry.get(parent);
      if (captain === null) return;
      const pending = await pendingTaskId(deps, id, captain.threadId).catch((error) => {
        if (!(error instanceof TrackerError)) throw error;
        return null;
      });
      if (pending !== null && tasks.size === 1 && tasks.has(pending)) return;
      crew[id] = captain.threadId;
    }),
  );
  return crew;
}

/**
 * Why the menu leaves a thread out: it is a Captain, or its parent Captain's
 * live crew on a task. A pending adoption can reopen the dialog. A retry must
 * target the only attached task, including legacy attempts with no marker.
 */
async function menuBlocker(
  deps: CommandDeps,
  threadId: string,
  parentId: string | null,
  retryOnto?: (live: ReadonlyMap<string, string>) => Promise<string | null>,
  /** The user chose to move the thread away from this Captain, so its crew is no blocker. */
  moveFrom?: string,
): Promise<Blocker | null> {
  if (deps.registry.get(threadId) !== null) {
    return { reason: `${threadId} is a Captain`, fix: "pick a thread that is not a Captain" };
  }
  const parent = deps.registry.get(parentId);
  if (parent === null || parent.threadId === moveFrom) return null;
  if (deps.store.crewRole(threadId)?.captainId !== parent.threadId) {
    const live = (await liveTasks(deps, [threadId])).get(threadId);
    if (live === undefined) return null;
    if (live.size === 1) {
      const target = await tasksRefusal(() =>
        retryOnto === undefined ? pendingTaskId(deps, threadId, parent.threadId) : retryOnto(live),
      );
      if (target !== null && live.has(target)) return null;
    }
  }
  return {
    reason: `${threadId} is already crew of the ${parent.name} Captain`,
    fix: "nothing to do; the Captain's status lists it",
  };
}

export async function adoptOptions(deps: CommandDeps, threadId: string): Promise<AdoptOptions> {
  const thread = await readAdoptee(deps, threadId);
  const menu = await menuBlocker(deps, thread.id, thread.parentThreadId ?? null);
  // A Captain's child, crew or not: adopting into another Captain moves it there.
  const parent = deps.registry.get(thread.parentThreadId ?? null);
  const current = parent !== null && deps.registry.get(thread.id) === null ? parent : null;
  const errors: string[] = [];
  const tasksRead =
    <T>(fallback: T) =>
    (error: unknown): T => {
      if (!(error instanceof TrackerError)) throw error;
      errors.push(error.message);
      return fallback;
    };
  const projects = await deps.tracker.listProjects().catch(tasksRead<TrackerProject[]>([]));
  const byPrefix = new Map(projects.map((project) => [project.prefix, project]));
  const captains = await Promise.all(
    deps.store.liveCaptains().map(async (captain) => {
      const [lists, crew] = await Promise.all([
        Promise.all(
          captain.repos.map((repo) => {
            const project = byPrefix.get(repo.tasksProjectKey);
            if (project === undefined) return [];
            return deps.tracker
              .listOpenTasks({ projectId: project.id, limit: ADOPT_TASKS_PER_REPO })
              .then((page) => page.tasks)
              .catch(tasksRead<TrackerTask[]>([]));
          }),
        ),
        readCrew(deps, captain.threadId).catch(tasksRead<CrewThread[]>([])),
      ]);
      const moving = current !== null && current.threadId !== captain.threadId;
      const blockers = [
        ...(menu === null || moving ? [] : [menu]),
        ...adoptionBlockers(deps, captain, thread, null, moving ? current.threadId : undefined),
      ];
      return {
        id: captain.threadId,
        name: captain.name,
        repos: captain.repos.map((repo) => ({
          key: repo.tasksProjectKey,
          name: byPrefix.get(repo.tasksProjectKey)?.name ?? repo.tasksProjectKey,
          bbProjectId: repo.bbProjectId,
        })),
        tasks: lists.flat().map(({ key, title, status }) => ({
          key,
          title,
          status,
          held: heldRoles(crew, key, thread.id),
        })),
        blockers: dedupe(blockers),
      };
    }),
  );
  return {
    thread: { id: thread.id, title: thread.title ?? "", projectId: thread.projectId },
    captains,
    roles: LADDER_ROLES.map((role) => ({ value: role, label: ROLE_SPECS[role].label })),
    tasksError: errors[0] ?? null,
    current: current === null ? null : { id: current.threadId, name: current.name },
  };
}

/** The roles live threads other than this one hold on the task. */
function heldRoles(crew: readonly CrewThread[], taskKey: string, threadId: string): LadderRole[] {
  const held = new Set(
    crewOnTask(crew, taskKey)
      .filter((member) => member.thread.id !== threadId)
      .map((member) => member.role),
  );
  return LADDER_ROLES.filter((role) => held.has(role));
}

/**
 * Adopt from the dialog. Every refusal check runs before anything is written,
 * a new task included, and adopts of one thread run one at a time, so a
 * refused or retried adopt leaves no extra task. A refusal throws `Refusal`.
 */
export async function adoptFromMenu(
  deps: CommandDeps,
  input: AdoptInput,
): Promise<Extract<AdoptResult, { ok: true }>> {
  const captain = deps.registry.get(input.captainId);
  if (captain === null) {
    throw new Refusal([
      { reason: `${input.captainId} is not a live Captain`, fix: "pick another Captain" },
    ]);
  }
  return await deps.taskGuard(`adopt:${input.threadId}`, async () => {
    const thread = await readAdoptee(deps, input.threadId);
    const { task } = input;
    const from = moveSource(deps, captain, thread, input.moveFrom);
    // The tasks it leaves: detached once the move passes every check, and named to the old Captain.
    const leaving: ReadonlyMap<string, string> =
      from === null
        ? new Map()
        : ((await liveTasks(deps, [thread.id])).get(thread.id) ?? new Map());
    const marked = memo(async () => {
      if (task.kind !== "new") throw new Error("only a new task has a marked task");
      return await markedTask(deps, captain, task.projectKey, task.title, thread.id);
    });
    const menu = await menuBlocker(
      deps,
      thread.id,
      thread.parentThreadId ?? null,
      async (live) => {
        if (task.kind === "new") return (await marked()).earlier?.id ?? null;
        for (const [id, key] of live) if (key === task.key.toUpperCase()) return id;
        return (await deps.tracker.getTaskByKey(task.key))?.id ?? null;
      },
      from?.threadId,
    );
    if (menu !== null) throw new Refusal([menu]);
    const role = ROLE_SPECS[input.role].label;
    let key: string;
    let created = false;
    if (task.kind === "existing") {
      key = task.key;
    } else {
      const blockers = await checkAdoption(deps, captain, role, thread.id, from?.threadId);
      if (blockers.length > 0) throw new Refusal(dedupe(blockers));
      ({ key, created } = await taskFromTitle(
        deps,
        await marked(),
        task.title,
        thread.id,
        captain.threadId,
      ));
    }
    // One start per task at a time, with dispatch: a second adopt onto the
    // same task and role then sees the first one's thread and is refused.
    const { item, notes } = await deps.taskGuard(key.toUpperCase(), () =>
      adoptThread(deps, captain, [key], [role], thread.id, {
        again: false,
        dryRun: false,
        baseBranch: undefined,
        rung: undefined,
        ...(from === null
          ? {}
          : {
              moveFrom: from.threadId,
              beforeWrite: (target: TrackerTask) => detachFrom(deps, thread.id, leaving, target),
            }),
      }),
    );
    if (item.state === "exists") {
      throw new Refusal([
        {
          reason: `${key} already has a live ${role} thread, ${String(item.data?.["thread"])}`,
          fix: "pick another task or role",
        },
      ]);
    }
    if (item.state !== "adopted") {
      throw new Refusal([
        {
          reason: item.detail ?? `${thread.id} was not adopted`,
          fix: "press Adopt again; it continues where this one stopped",
        },
      ]);
    }
    const told = await tellCaptains(deps, {
      captain,
      from,
      thread: thread.id,
      task: key,
      role,
      leaving: [...leaving.values()],
      goal: input.goal?.trim() || null,
    });
    return {
      ok: true,
      task: key,
      created,
      detail: item.detail ?? "",
      warnings: [...notes, ...told],
    };
  });
}

/**
 * Take a moving thread off the tasks it leaves, so the old Captain's task no
 * longer counts it as crew. A failure refuses the move before it writes
 * anything else; a rerun detaches only what is still attached.
 */
async function detachFrom(
  deps: CommandDeps,
  threadId: string,
  leaving: ReadonlyMap<string, string>,
  target: TrackerTask,
): Promise<void> {
  for (const [taskId, key] of leaving) {
    if (taskId === target.id) continue;
    try {
      await deps.tasks.detachThread({ taskId, threadId });
    } catch (error) {
      if (!(error instanceof TasksError)) throw error;
      throw new Refusal([
        {
          reason: `${threadId} could not leave ${key}: ${error.message}`,
          fix: "press Move again; it detaches what is still attached",
        },
      ]);
    }
  }
}

/**
 * The Captain the user chose to move the thread away from, or null when it
 * moves from none. Refused when the dialog's view is out of date: the thread
 * is no longer that Captain's crew, or it already is the target's.
 */
function moveSource(
  deps: CommandDeps,
  captain: Captain,
  thread: Pick<Adoptee, "id" | "parentThreadId">,
  moveFrom: string | undefined,
): Captain | null {
  if (moveFrom === undefined) return null;
  const parent = deps.registry.get(thread.parentThreadId ?? null);
  if (moveFrom === captain.threadId || parent?.threadId !== moveFrom) {
    throw new Refusal([
      {
        reason: `${thread.id} is no longer crew of the Captain the dialog showed`,
        fix: "close the dialog and open Adopt into Captain again",
      },
    ]);
  }
  return parent;
}

/** What a task made from a thread's title carries, so a retry finds it instead of making another. */
const adoptMarker = (threadId: string) => `captain-adopt:${threadId}`;
const ownedAdoptMarker = (threadId: string, captainId: string) =>
  `${adoptMarker(threadId)}:${captainId}`;
const hasAdoptMarker = (task: TrackerTask, marker: string) =>
  task.description?.includes(`<!-- ${marker} -->`) === true;

type Marked = { project: TrackerProject; earlier: TrackerTask | null };

function canReuseMarkedCandidate(
  task: TrackerTask,
  threadId: string,
  captainId: string,
  isPending: boolean,
  priorCaptainId: string | null,
): boolean {
  if (hasAdoptMarker(task, ownedAdoptMarker(threadId, captainId))) return true;
  if (!hasAdoptMarker(task, adoptMarker(threadId))) return false;
  return isPending || priorCaptainId === null || priorCaptainId === captainId;
}

async function findEarlierMarkedTask(
  deps: CommandDeps,
  captainId: string,
  marked: readonly TrackerTask[],
  pendingId: string | null,
  title: string,
  threadId: string,
): Promise<TrackerTask | null> {
  const pending =
    pendingId === null
      ? null
      : (marked.find((task) => task.id === pendingId) ?? (await deps.tracker.getTask(pendingId)));
  const candidates =
    pending === null ? marked : [pending, ...marked.filter((task) => task.id !== pendingId)];
  const priorCaptainId = deps.store.crewRole(threadId)?.captainId ?? null;
  const markedIds = new Set(marked.map((task) => task.id));

  for (const task of candidates) {
    const isPending = task.id === pendingId;
    if (!canReuseMarkedCandidate(task, threadId, captainId, isPending, priorCaptainId)) continue;
    const sameTitle = task.title.trim() === title;
    if (!isPending && !sameTitle) continue;
    const threads = await deps.tasks.taskThreads(task.id);
    if (isPending && threads.some((row) => row.threadId === threadId)) return task;
    const taken = threads.some(
      (row) => row.threadId === threadId || LIVE_STATUSES.has(row.liveStatus),
    );
    if (sameTitle && markedIds.has(task.id) && !taken) return task;
  }
  return null;
}

/**
 * The project for "New task", and the task a failed attempt to adopt this
 * thread with this title left behind, when it is still open and no live thread
 * has it. A Tasks failure is a `Refusal`.
 */
async function markedTask(
  deps: CommandDeps,
  captain: Captain,
  projectKey: string,
  title: string,
  threadId: string,
): Promise<Marked> {
  if (!captain.repos.some((repo) => repo.tasksProjectKey === projectKey)) {
    throw new Refusal([
      {
        reason: `${projectKey} is not one of the ${captain.name} Captain's repos`,
        fix: "pick one of its repos",
      },
    ]);
  }
  return await tasksRefusal(async () => {
    const project = (await deps.tracker.listProjects()).find((each) => each.prefix === projectKey);
    if (project === undefined) {
      throw new Refusal([{ reason: `Tasks has no ${projectKey} project`, fix: "bb tasks list" }]);
    }
    const { tasks: marked } = await deps.tracker.listOpenTasks({
      projectId: project.id,
      limit: RESUME_CANDIDATES,
      search: adoptMarker(threadId),
    });
    const pendingId = await pendingTaskId(deps, threadId, captain.threadId);
    const earlier = await findEarlierMarkedTask(
      deps,
      captain.threadId,
      marked,
      pendingId,
      title,
      threadId,
    );
    return { project, earlier };
  });
}

/** The task for "New task": the earlier attempt's, else a new one. `created` says which. */
async function taskFromTitle(
  deps: CommandDeps,
  { project, earlier }: Marked,
  title: string,
  threadId: string,
  captainId: string,
): Promise<{ key: string; created: boolean }> {
  if (earlier !== null) return { key: earlier.key, created: false };
  const task = await tasksRefusal(() =>
    deps.tracker.createTask({
      projectId: project.id,
      title,
      description: `Brought in from thread ${threadId} through Adopt into Captain.\n\n<!-- ${ownedAdoptMarker(threadId, captainId)} -->`,
      status: "todo",
    }),
  );
  return { key: task.key, created: true };
}

/** How many marked tasks a retry looks through for the one its failed attempt left. */
const RESUME_CANDIDATES = 10;

async function tasksRefusal<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof TrackerError) throw new Refusal([tasksBlocker(error)]);
    throw error;
  }
}

/** One run of `read`, however often it is called. */
function memo<T>(read: () => Promise<T>): () => Promise<T> {
  let once: Promise<T> | undefined;
  return () => (once ??= read());
}

function dedupe(blockers: readonly Blocker[]): Blocker[] {
  const seen = new Set<string>();
  return blockers.filter((blocker) => !seen.has(blocker.reason) && seen.add(blocker.reason));
}

/**
 * After an adopt from the dialog: the user's goal to the Captain that now has
 * the thread, and, after a move, one note to the Captain it left. Each send is
 * best effort; a failed one comes back as a warning, and the adopt stands.
 */
async function tellCaptains(
  deps: CommandDeps,
  sent: {
    captain: Captain;
    from: Captain | null;
    thread: string;
    task: string;
    role: string;
    leaving: readonly string[];
    goal: string | null;
  },
): Promise<string[]> {
  const warnings: string[] = [];
  const { captain, from, thread, task, role, goal } = sent;
  if (from !== null) {
    const left = sent.leaving.filter((key) => key !== task.toUpperCase()).join(", ");
    // A child that was never crew left no task behind: say so, not "detached".
    const text =
      left === ""
        ? deps.files.read("moved-away-child", { thread, target: captain.name, task })
        : deps.files.read("moved-away", { thread, target: captain.name, task, from: left });
    await steer(deps.bb, from.threadId, text, null).catch((error: unknown) =>
      warnings.push(`the ${from.name} Captain was not told: ${(error as Error).message}`),
    );
  }
  if (goal !== null) {
    const text = deps.files.read("adopted-goal", { thread, task, role, goal });
    await steer(deps.bb, captain.threadId, text, null).catch((error: unknown) =>
      warnings.push(`your goal did not reach the Captain: ${(error as Error).message}`),
    );
  }
  return warnings;
}
