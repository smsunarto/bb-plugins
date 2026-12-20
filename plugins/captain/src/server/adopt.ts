import { recordOutcome, requireTask, type CommandDeps } from "./commands/deps.ts";
import { attachReviewer, dispatchRound, roundSeed } from "./rounds.ts";
import { repoKey } from "./store/captains.ts";
import { LADDER_ROLES, type LadderRole } from "../contract/ladder.ts";
import type { AdoptInput, AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import {
  findCaptainRepo,
  crewMetadataPayload,
  parseCrewMetadata,
  crewOnTask,
  isActive,
  LIVE_STATUSES,
  memoOnce,
  readCrew,
  readCrewAndTasks,
  recordDispatched,
  steer,
  steerCrew,
  tasksOrRefuse,
  validateRungAndRoles,
  type CrewThread,
} from "./crew.ts";
import { errorMessage, mapLimit, withDeadline } from "./deadline.ts";
import { Refusal, type Blocker, type Item, refuseWith } from "./output.ts";
import type { Captain } from "./registry.ts";
import { DETACHED } from "./issues.ts";
import { roleOfPreset, ROLE_SPECS, type Role } from "./roles.ts";
import { applyPushLevel, bindCrewIssue, roleContract, SPAWN_SDK_DEADLINE_MS } from "./spawn.ts";
import {
  delegateTask,
  tasksFor,
  TasksError,
  type TasksProject,
  type TasksTask,
} from "./tasks-client.ts";

/**
 * Thread adoption: both `bb captain dispatch --thread` and the thread menu's
 * Adopt into Captain dialog run through `adoptThread` here.
 */

/** How many open tasks each repo offers in the dialog. */
export const ADOPT_TASKS_PER_REPO = 100;

export type AdoptFlags = {
  bbProjectId?: string;
  baseline?: string;
  created?: boolean;
  issue?: string | undefined;
  again: boolean;
  dryRun: boolean;
  baseBranch: string | undefined;
  /** `--rung`: start on this rung, eligible or not; null when it is not a whole number from 1. */
  rung: number | null | undefined;
  /** The Captain the thread is crew of now, when the user chose to move it here. */
  moveFrom?: string;
  menu?: boolean;
  /**
   * Runs once every refusal has passed and before anything is written, such
   * as a move detaching the thread from its old task. A throw stops the adopt.
   */
  beforeWrite?: (task: TasksTask) => Promise<void>;
};

type Adoptee = Awaited<ReturnType<CommandDeps["bb"]["sdk"]["threads"]["get"]>>;

/** What an adopted thread is told: the report contract and its role contract. */
export const adoptionContract = (
  deps: CommandDeps,
  captain: Captain,
  role: Role,
  taskKey: string,
): string =>
  deps.files.read("adopted", {
    captain: JSON.stringify(captain.name),
    role: ROLE_SPECS[role].label,
    task: taskKey,
    report: deps.files.read("report"),
    contract: roleContract(deps, role),
  });

/** The thread to bring in, or a refusal naming it when bb has none. */
export async function readAdoptee(deps: CommandDeps, threadId: string): Promise<Adoptee> {
  try {
    const thread = await deps.bb.sdk.threads.get({ threadId });
    if (deps.store.native && thread.deletedAt != null) throw new Error("deleted");
    return thread;
  } catch (error) {
    refuseWith(`no thread ${threadId}: ${errorMessage(error)}`, "bb thread list");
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
  const { id } = thread;
  const blockers: Blocker[] = [];
  const add = (when: boolean, reason: string, fix: string) => {
    if (when) blockers.push({ reason, fix });
  };
  add(
    thread.originKind !== null,
    `${id} is a fork, and bb never tells a fork's parent about its turns`,
    retry === null
      ? "start a new crew thread for this work instead"
      : `bb captain dispatch ${retry.task} --role ${retry.role} to start a new thread`,
  );
  add(thread.archivedAt !== null, `${id} is archived`, `bb thread unarchive ${id}`);
  add(deps.registry.get(id) !== null, `${id} is a Captain`, "pass a crew thread");
  const parent = deps.registry.get(thread.parentThreadId ?? null);
  add(
    parent !== null && parent.threadId !== captain.threadId && parent.threadId !== moveFrom,
    `${id} is crew of the ${parent?.name} Captain`,
    `Adopt into Captain from the thread's menu moves it in one step, or run bb thread update ${id} --clear-parent-thread first`,
  );
  return blockers;
}

const OK_CREW_STATES = new Set(["started", "exists", "planned", "adopted"]);

export function crewResultItem(
  taskKey: string,
  role: Role,
  state: string,
  extra: {
    thread?: string;
    detail?: string;
    blockers?: Blocker[];
    ok?: boolean;
    data?: Record<string, unknown>;
  } = {},
): Item {
  const label = ROLE_SPECS[role].label;
  return {
    id: taskKey,
    ok: extra.ok ?? OK_CREW_STATES.has(state),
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
      ...extra.data,
    },
    ...(extra.blockers === undefined ? {} : { blockers: extra.blockers }),
  };
}

const DEFAULT_ADOPT_FLAGS: AdoptFlags = {
  again: false,
  dryRun: false,
  baseBranch: undefined,
  rung: undefined,
};

async function validateAdoption(
  deps: CommandDeps,
  captain: Captain,
  keys: readonly string[],
  roleNames: readonly string[],
  flags: AdoptFlags,
  pendingTask = false,
): Promise<
  { blockers: Blocker[] } | { crew: CrewThread[]; task: TasksTask | undefined; role: Role }
> {
  const { roles, uniqueKeys, blockers } = validateRungAndRoles(deps.store, roleNames, flags.rung, {
    keys,
    expectedKeys: pendingTask ? 0 : 1,
    baseBranch: flags.baseBranch,
  });
  if (blockers.length > 0) return { blockers };
  const loaded = await readCrewAndTasks(
    deps,
    captain,
    uniqueKeys,
    flags.issue,
    flags.menu === true,
  );
  return "blockers" in loaded
    ? loaded
    : { crew: loaded.crew, task: loaded.tasks[0], role: roles[0] as Role };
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
  const result = await adopt(deps, captain, plan.crew, plan.task, plan.role, threadId, flags);
  if (result.item.state === "adopted" && !flags.menu)
    await recordOutcome(deps, captain.threadId, "dispatch", deps.now(), plan.task.id, threadId);
  return result;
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
  const plan = await validateAdoption(deps, captain, [], [roleName], DEFAULT_ADOPT_FLAGS, true);
  if ("blockers" in plan) return plan.blockers;
  return adoptionBlockers(deps, captain, await readAdoptee(deps, threadId), null, moveFrom);
}

async function writeAdoptionMetadata(
  deps: CommandDeps,
  captainId: string,
  threadId: string,
  task: TasksTask,
  role: Role,
) {
  const update = (
    patch: Omit<
      Parameters<CommandDeps["bb"]["sdk"]["threads"]["updatePluginMetadata"]>[0],
      "threadId" | "signal"
    >,
  ) =>
    withDeadline(
      (signal) => deps.bb.sdk.threads.updatePluginMetadata({ threadId, ...patch, signal }),
      SPAWN_SDK_DEADLINE_MS,
    );
  try {
    const current = await withDeadline(
      (signal) => deps.bb.sdk.threads.getPluginMetadata({ threadId, signal }),
      SPAWN_SDK_DEADLINE_MS,
    );
    const hasCrew = Object.hasOwn(current, "crew") && current["crew"] !== undefined;
    await update({
      set: crewMetadataPayload({
        captainId,
        taskId: task.id,
        taskKey: task.key,
        ...(deps.native ? { issueId: task.id, issueKey: task.key } : {}),
        role,
        rung: null,
        baseBranch: null,
      }),
    });
    return {
      ok: true as const,
      rollback: () =>
        update(hasCrew ? { set: { crew: current["crew"]! } } : { remove: ["crew"] }).catch(
          (error: unknown) => {
            deps.bb.log.warn(
              `adopt metadata rollback for ${threadId} failed: ${errorMessage(error)}`,
            );
          },
        ),
    };
  } catch (error) {
    return {
      ok: false as const,
      detail: `could not update thread metadata: ${errorMessage(error)}`,
    };
  }
}

// A failed new attach has already changed bb parent. The dialog retries as
// a plain adoption, while the pending target and old role still identify the move.
function interruptedMove(deps: CommandDeps, captain: Captain, threadId: string, taskId: string) {
  if (
    !deps.store.native ||
    deps.store.pendingAdoption(threadId, captain.threadId)?.taskId !== taskId
  )
    return;
  const prior = deps.store.crewRole(threadId);
  return prior?.captainId !== captain.threadId ? prior?.captainId : undefined;
}

async function attachAndRecordAdoption(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  role: Role,
  threadId: string,
  bbProjectId: string,
  moveFrom?: string,
): Promise<{ item: Item; notes: string[] } | null> {
  const fail = (detail: string, fix: string) => ({
    item: crewResultItem(task.key, role, "failed", {
      thread: threadId,
      detail,
      blockers: [{ reason: detail, fix }],
    }),
    notes: [] as string[],
  });
  const metaWrite = await writeAdoptionMetadata(deps, captain.threadId, threadId, task, role);
  if (!metaWrite.ok) {
    return fail(
      metaWrite.detail,
      `rerun bb captain dispatch ${task.key} --role ${ROLE_SPECS[role].label} --thread ${threadId}`,
    );
  }
  try {
    await tasksFor(deps.tasks, captain.threadId).attachThread({
      taskId: task.id,
      threadId,
      presetName: ROLE_SPECS[role].label,
    });
  } catch (error) {
    if (!(deps.store.native && error instanceof TasksError && error.timedOut))
      await metaWrite.rollback();
    if (!(error instanceof TasksError)) throw error;
    return fail(error.message, `rerun bb captain dispatch ${task.key} --thread ${threadId}`);
  }
  deps.store.transaction(() => {
    if (deps.store.native && moveFrom)
      deps.store.retireMovedBindings(threadId, moveFrom, task.id, deps.now());
    const attachedAt = bindCrewIssue(deps, {
      bbProjectId,
      threadId,
      task,
      captainId: captain.threadId,
      role,
      rung: null,
      presetName: ROLE_SPECS[role].label,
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
  });
  return null;
}

async function hasReviewHistory(
  deps: CommandDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  task: TasksTask,
  threadId: string,
): Promise<boolean> {
  const tasks = tasksFor(deps.tasks, captain.threadId);
  const bound = (id: string, priorRole: string | null) =>
    id === threadId || priorRole === "implement";
  const history =
    deps.store
      .threadsOnIssue(task.id, { includeDetached: true })
      .some((row) => bound(row.threadId, row.role)) ||
    crew.some(
      (m) =>
        bound(m.thread.id, m.role) &&
        (m.meta?.taskId === task.id || m.rows.some((row) => row.task.id === task.id)),
    );
  if (history) return true;
  const [links, comments, metadata] = await tasksOrRefuse(() =>
    Promise.all([
      tasks.taskThreads(task.id),
      tasks.listComments(task.id, undefined, []),
      withDeadline(
        (signal) => deps.bb.sdk.threads.getPluginMetadata({ threadId, signal }),
        SPAWN_SDK_DEADLINE_MS,
      ),
    ]),
  );
  const prior = parseCrewMetadata(metadata);
  return (
    comments.length > 0 ||
    links.some(
      (link) => link.threadId === threadId || roleOfPreset(link.presetName ?? "") === "implement",
    ) ||
    prior?.taskId === task.id ||
    prior?.issueId === task.id
  );
}

async function adoptedReview(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  thread: Adoptee,
  flags: AdoptFlags,
) {
  const environmentId = thread.environmentId;
  if (!environmentId)
    refuseWith("Review thread has no checkout", "choose a thread on the review branch");
  const env = await withDeadline(
    (signal) => deps.bb.sdk.environments.get({ environmentId, signal }),
    SPAWN_SDK_DEADLINE_MS,
  );
  const repo = findCaptainRepo(captain, task.key, task.projectId);
  if (
    !repo ||
    !captain.repos.some((r) => r.bbProjectId === thread.projectId) ||
    env.projectId !== thread.projectId
  )
    refuseWith(
      "Review checkout project mismatch",
      "choose a thread and checkout in the same registered project",
    );
  if (!env.branchName || (flags.baseBranch && flags.baseBranch !== env.branchName))
    refuseWith(
      "Review checkout branch missing or mismatched",
      "choose a checkout on the task branch",
    );
  return dispatchRound(
    deps,
    captain,
    task,
    env.branchName,
    flags.baseline ?? null,
    [],
    env.hostId,
    undefined,
    thread.projectId,
  );
}

async function deliverAdoptionContract(
  deps: CommandDeps,
  captain: Captain,
  task: TasksTask,
  thread: Adoptee,
  role: Role,
  round: Awaited<ReturnType<typeof adoptedReview>> | null,
  notes: string[],
) {
  const threadId = thread.id;
  let contract = deps.store.crewRole(threadId)?.contractSent === true ? "sent" : "on first tell";
  if (contract !== "sent" && isActive(thread.status)) {
    try {
      await steerCrew(
        deps,
        captain,
        threadId,
        adoptionContract(deps, captain, role, task.key) +
          (round ? "\n\n" + roundSeed(deps, round) : ""),
      );
      deps.store.setContractSent(threadId);
      deps.store.setReportDue(threadId, deps.now());
      contract = "sent";
    } catch (error) {
      notes.push(`contract not sent: ${errorMessage(error)}`);
    }
  }
  return contract;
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
  task: TasksTask,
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
  if (flags.bbProjectId && flags.bbProjectId !== thread.projectId)
    refuseWith("Checkout project mismatch", "use the adopted thread project");
  // Check before a move can detach the source or change parent or metadata.
  if (role === "review" && (await hasReviewHistory(deps, captain, crew, task, threadId)))
    refuseWith(
      `Review must start fresh because ${task.key} has prior task or Implement history`,
      `bb captain dispatch ${task.key} --role Review`,
    );
  const other = adoptionCrew(crew, task.id, deps.store.native).find(
    (member) => member.role === role && member.thread.id !== threadId,
  );
  if (other !== undefined && !flags.again) {
    return {
      item: crewResultItem(task.key, role, "exists", {
        thread: other.thread.id,
        detail: `already has a live ${ROLE_SPECS[role].label} thread; pass --again to add ${threadId}`,
      }),
      notes: [],
    };
  }
  if (flags.dryRun) {
    return {
      item: crewResultItem(task.key, role, "planned", {
        thread: threadId,
        detail: "bring in: parent, stuck, attach",
      }),
      notes: [],
    };
  }

  const round = role === "review" ? await adoptedReview(deps, captain, task, thread, flags) : null;
  const source = flags.moveFrom ?? interruptedMove(deps, captain, threadId, task.id);
  await flags.beforeWrite?.(task);
  deps.store.beginAdoption(threadId, captain.threadId, task);
  if (thread.parentThreadId !== captain.threadId || thread.parentNotifications !== "stuck") {
    await deps.bb.sdk.threads.update({
      threadId,
      parentThreadId: captain.threadId,
      parentNotifications: "stuck",
    });
  }
  const failed = await attachAndRecordAdoption(
    deps,
    captain,
    task,
    role,
    threadId,
    thread.projectId,
    source,
  );
  if (failed !== null) return failed;
  if (round) attachReviewer(deps, round, threadId);
  const notes: string[] = [];
  const delegationWarning = flags.created
    ? null
    : await delegateTask(tasksFor(deps.tasks, captain.threadId), task, "app");
  const [contract, warning] = await Promise.all([
    deliverAdoptionContract(deps, captain, task, thread, role, round, notes),
    applyPushLevel(deps.bb, threadId),
  ]);
  if (warning !== null) notes.push(warning.replace(/^warning:\s*/u, ""));
  return {
    item: crewResultItem(task.key, role, "adopted", {
      thread: threadId,
      detail: [`contract ${contract}`, ...notes].join("; "),
      data: { contractSent: contract === "sent" },
    }),
    notes: [
      ...(delegationWarning ? [delegationWarning] : []),
      ...(await permissionWarnings(deps, threadId)),
    ],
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
  captainId?: string,
): Promise<Map<string, Map<string, string>>> {
  const live = new Map<string, Map<string, string>>();
  if (threadIds.length === 0) return live;
  const add = (threadId: string, taskId: string, taskKey: string) => {
    const tasks = live.get(threadId) ?? new Map<string, string>();
    live.set(threadId, tasks.set(taskId, taskKey));
  };
  if (deps.store.native) {
    const roles = deps.store.crewRolesFor(threadIds);
    const bindings = deps.store.issueThreadsOf(threadIds);
    await mapLimit([...new Set(threadIds)], 4, async (threadId) => {
      const role = roles.get(threadId);
      if (!role || (captainId && role.captainId !== captainId)) return;
      const thread = await deps.bb.sdk.threads.get({ threadId });
      if (thread.archivedAt != null || thread.deletedAt != null) return;
      for (const b of bindings)
        if (
          b.liveStatus !== DETACHED &&
          b.threadId === threadId &&
          b.captainId === role.captainId &&
          b.role === role.role
        )
          add(threadId, b.taskId, b.taskKey);
    });
    return live;
  }
  try {
    for (const row of await deps.issues.read(threadIds, undefined, undefined, captainId)) {
      if (LIVE_STATUSES.has(row.liveStatus)) add(row.threadId, row.task.id, row.task.key);
    }
  } catch (error) {
    if (!(error instanceof TasksError)) throw error;
  }
  return live;
}

async function pendingTaskId(deps: CommandDeps, threadId: string, captainId: string) {
  const pending = deps.store.pendingAdoption(threadId, captainId);
  if (pending === null) return null;
  // A marker written before task IDs were stored can still resolve through a former key.
  return (
    pending.taskId ??
    (deps.store.native
      ? null
      : ((await tasksFor(deps.tasks, captainId).getTaskByKey(pending.taskKey))?.id ?? null))
  );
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
  const roles = deps.store.crewRolesFor(threadIds);
  if (deps.store.native) {
    const active = await liveTasks(deps, threadIds);
    for (const id of threadIds)
      crew[id] = active.has(id)
        ? (deps.registry.get(roles.get(id)?.captainId ?? null)?.threadId ?? null)
        : null;
    return crew;
  }
  for (const id of new Set(threadIds)) {
    const captain = deps.registry.get(roles.get(id)?.captainId ?? null);
    crew[id] = captain?.threadId ?? null;
    if (captain === null) unrecorded.push(id);
  }
  // v1 can check attachments in one batch. Native reads need the parent Captain first.
  const legacy = deps.tasks.forCaptain ? null : await liveTasks(deps, unrecorded);
  const candidates = legacy ? [...legacy.keys()] : unrecorded;
  const groups = new Map<string, string[]>();
  await mapLimit(candidates, 8, async (id) => {
    if (deps.registry.get(id)) return;
    const parent = await deps.bb.sdk.threads
      .get({ threadId: id })
      .then((t) => t.parentThreadId ?? null)
      .catch(() => null);
    const captain = deps.registry.get(parent);
    if (!captain) return;
    const ids = groups.get(captain.threadId) ?? [];
    ids.push(id);
    groups.set(captain.threadId, ids);
  });
  await mapLimit([...groups], 4, async ([captainId, ids]) => {
    const attached = legacy ?? (await liveTasks(deps, ids, captainId));
    await Promise.all(
      ids.map(async (id) => {
        const tasks = attached.get(id);
        if (!tasks) return;
        const pending = await pendingTaskId(deps, id, captainId).catch((error) => {
          if (!(error instanceof TasksError)) throw error;
          return null;
        });
        if (pending !== null && tasks.size === 1 && tasks.has(pending)) return;
        crew[id] = captainId;
      }),
    );
  });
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
    const live = (await liveTasks(deps, [threadId], parent.threadId)).get(threadId);
    if (live === undefined) return null;
    if (live.size === 1) {
      const target = await tasksOrRefuse(() =>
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
      if (!(error instanceof TasksError)) throw error;
      errors.push(error.message);
      return fallback;
    };
  const projects = await deps.tasks.listProjects().catch(tasksRead<TasksProject[]>([]));

  const captains = await Promise.all(
    deps.store.liveCaptains().map(async (captain) => {
      const projectFor = (repo: Captain["repos"][number]) =>
        projects.find((p) =>
          p.native
            ? p.native.captainId === captain.threadId &&
              p.native.repo.bbProjectId === repo.bbProjectId
            : p.prefix === repoKey(repo),
        );
      const [lists, crew] = await Promise.all([
        Promise.all(
          captain.repos.map((repo) => {
            const project = projectFor(repo);
            return project === undefined
              ? []
              : tasksFor(deps.tasks, captain.threadId)
                  .listOpenTasks({ projectId: project.id, limit: ADOPT_TASKS_PER_REPO })
                  .then((page) => page.tasks)
                  .catch(tasksRead<TasksTask[]>([]));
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
        repos: captain.repos.flatMap((repo) => {
          const key = repoKey(repo);
          return key === null
            ? []
            : [{ key, name: projectFor(repo)?.name ?? key, bbProjectId: repo.bbProjectId }];
        }),
        tasks: lists.flat().map(({ id, key, title, status, url }) => {
          const option = {
            key,
            title,
            status,
            held: heldRoles(crew, id, thread.id, deps.store.native),
          };
          return deps.native ? Object.assign(option, { taskUrl: url ?? null }) : option;
        }),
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

function adoptionCrew(crew: readonly CrewThread[], id: string, native: boolean) {
  if (!native) return crewOnTask(crew, { id });
  // readCrew already listed live bb children. Linear links can disappear independently.
  return crew.filter(
    (m) =>
      m.thread.archivedAt == null &&
      m.thread.deletedAt == null &&
      m.meta?.issueId === id &&
      m.crewRole?.captainId === m.meta.captainId &&
      m.crewRole.role === m.meta.role,
  );
}

/** The roles live threads other than this one hold on the task. */
const heldRoles = (
  crew: readonly CrewThread[],
  taskId: string,
  threadId: string,
  native: boolean,
): LadderRole[] => {
  const held = new Set(
    adoptionCrew(crew, taskId, native)
      .filter((member) => member.thread.id !== threadId)
      .map((member) => member.role),
  );
  return LADDER_ROLES.filter((role) => held.has(role));
};
const createMenuTask = (
  deps: CommandDeps,
  captain: Captain,
  project: TasksProject,
  threadId: string,
  title: string,
) =>
  tasksOrRefuse(() =>
    tasksFor(deps.tasks, captain.threadId).createTask({
      projectId: project.id,
      title,
      ...(deps.store.native ? { adoptThread: threadId } : {}),
      description: `Brought in from thread ${threadId} through Adopt into Captain.${deps.store.native ? "" : `\n\n<!-- ${ownedAdoptMarker(threadId, captain.threadId)} -->`}`,
      status: "todo",
    }),
  );

async function resolveMenuTarget(
  deps: CommandDeps,
  captain: Captain,
  thread: Adoptee,
  input: AdoptInput,
  role: string,
  from: Captain | null,
) {
  const { task } = input;
  let selectedTask =
    deps.native && task.kind === "existing"
      ? await requireTask(deps, captain, task.key)
      : undefined;
  let issue = selectedTask?.id;
  const marked = memoOnce(async () => {
    if (task.kind !== "new") throw new Error("only a new task has a marked task");
    return markedTask(deps, captain, task.projectKey, task.title, thread.id);
  });
  const menu = await menuBlocker(
    deps,
    thread.id,
    thread.parentThreadId ?? null,
    async (live) => {
      if (task.kind === "new") return (await marked()).earlier?.id ?? null;
      if (issue) return issue;
      for (const [id, key] of live) if (key === task.key.toUpperCase()) return id;
      return (await tasksFor(deps.tasks, captain.threadId).getTaskByKey(task.key))?.id ?? null;
    },
    from?.threadId,
  );
  if (menu !== null) throw new Refusal([menu]);
  if (task.kind === "existing") return { key: task.key, issue, selectedTask, created: false };
  const blockers = await checkAdoption(deps, captain, role, thread.id, from?.threadId);
  if (blockers.length > 0) throw new Refusal(dedupe(blockers));
  const { project, earlier } = await marked();
  selectedTask = earlier ?? (await createMenuTask(deps, captain, project, thread.id, task.title));
  if (deps.native) issue = selectedTask.id;
  return { key: selectedTask.key, issue, selectedTask, created: earlier === null };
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
  const captain =
    deps.registry.get(input.captainId) ??
    refuseWith(`${input.captainId} is not a live Captain`, "pick another Captain");
  return await deps.taskGuard(`adopt:${input.threadId}`, async () => {
    const thread = await readAdoptee(deps, input.threadId);
    const from = moveSource(deps, captain, thread, input.moveFrom);
    // The tasks it leaves: detached once the move passes every check, and named to the old Captain.
    const leaving: ReadonlyMap<string, string> =
      from === null
        ? new Map()
        : ((await liveTasks(deps, [thread.id], from.threadId)).get(thread.id) ?? new Map());
    const role = ROLE_SPECS[input.role].label;
    const { key, issue, selectedTask, created } = await resolveMenuTarget(
      deps,
      captain,
      thread,
      input,
      role,
      from,
    );
    // One start per task at a time, with dispatch: a second adopt onto the
    // same task and role then sees the first one's thread and is refused.
    const { item, notes } = await deps.taskGuard(issue ?? key.toUpperCase(), () =>
      adoptThread(deps, captain, [key], [role], thread.id, {
        ...DEFAULT_ADOPT_FLAGS,
        menu: true,
        created,
        issue,
        ...(from === null
          ? {}
          : {
              moveFrom: from.threadId,
              beforeWrite: (target: TasksTask) =>
                detachFrom(deps, from.threadId, thread.id, leaving, target),
            }),
      }),
    );
    if (item.state === "exists")
      refuseWith(
        `${key} already has a live ${role} thread, ${String(item.data?.["thread"])}`,
        "pick another task or role",
      );
    if (item.state !== "adopted")
      refuseWith(
        item.detail ?? `${thread.id} was not adopted`,
        "press Adopt again; it continues where this one stopped",
      );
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
      ...(deps.native ? { taskUrl: selectedTask?.url ?? null } : {}),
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
  captainId: string,
  threadId: string,
  leaving: ReadonlyMap<string, string>,
  target: TasksTask,
): Promise<void> {
  const tasks = tasksFor(deps.tasks, captainId);
  for (const [taskId, key] of leaving) {
    if (taskId === target.id) continue;
    try {
      await tasks.detachThread({ taskId, threadId });
    } catch (error) {
      if (!(error instanceof TasksError)) throw error;
      refuseWith(
        `${threadId} could not leave ${key}: ${error.message}`,
        "press Move again; it detaches what is still attached",
      );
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
    refuseWith(
      `${thread.id} is no longer crew of the Captain the dialog showed`,
      "close the dialog and open Adopt into Captain again",
    );
  }
  return parent;
}

/** What a task made from a thread's title carries, so a retry finds it instead of making another. */
const adoptMarker = (threadId: string) => `captain-adopt:${threadId}`;
const ownedAdoptMarker = (threadId: string, captainId: string) =>
  `${adoptMarker(threadId)}:${captainId}`;

const canReuseMarked = (
  task: TasksTask,
  threadId: string,
  captainId: string,
  isPending: boolean,
  priorCaptainId: string | null,
) => {
  const has = (marker: string) => task.description?.includes(`<!-- ${marker} -->`) === true;
  return (
    has(ownedAdoptMarker(threadId, captainId)) ||
    (has(adoptMarker(threadId)) &&
      (isPending || priorCaptainId === null || priorCaptainId === captainId))
  );
};

async function findEarlierMarkedTask(
  deps: CommandDeps,
  captainId: string,
  marked: readonly TasksTask[],
  pendingId: string | null,
  title: string,
  threadId: string,
): Promise<TasksTask | null> {
  const tasks = tasksFor(deps.tasks, captainId);
  const pending =
    pendingId === null
      ? null
      : (marked.find((task) => task.id === pendingId) ?? (await tasks.getTask(pendingId)));
  const candidates =
    pending === null ? marked : [pending, ...marked.filter((task) => task.id !== pendingId)];
  const priorCaptainId = deps.store.crewRole(threadId)?.captainId ?? null;
  const markedIds = new Set(marked.map((task) => task.id));

  for (const task of candidates) {
    const isPending = task.id === pendingId;
    const sameTitle = task.title.trim() === title;
    if (!canReuseMarked(task, threadId, captainId, isPending, priorCaptainId)) continue;
    if (!isPending && !sameTitle) continue;
    const threads = await tasks.taskThreads(task.id);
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
): Promise<{ project: TasksProject; earlier: TasksTask | null }> {
  if (deps.native && captain.repos.filter((repo) => repo.linearTeamKey === projectKey).length !== 1)
    refuseWith("Unbound or ambiguous repo " + projectKey, "pick a uniquely bound repo");
  if (!captain.repos.some((repo) => repoKey(repo) === projectKey)) {
    refuseWith(
      `${projectKey} is not one of the ${captain.name} Captain's repos`,
      "pick one of its repos",
    );
  }
  return await tasksOrRefuse(async () => {
    const tasks = tasksFor(deps.tasks, captain.threadId);
    const project = (await tasks.listProjects()).find((each) => each.prefix === projectKey);
    if (!project && deps.store.native)
      refuseWith(`No bound team ${projectKey}`, "bb captain repo list");
    if (project === undefined) refuseWith(`Tasks has no ${projectKey} project`, "bb tasks list");
    const pendingId = await pendingTaskId(deps, threadId, captain.threadId);
    if (deps.store.native) {
      const earlier = pendingId ? await tasks.getTask(pendingId) : null;
      if (earlier && earlier.projectId !== project.id)
        refuseWith("pending adoption in another team", "finish that adoption first");
      return { project, earlier };
    }
    const { tasks: marked } = await tasks.listOpenTasks({
      projectId: project.id,
      limit: RESUME_CANDIDATES,
      search: adoptMarker(threadId),
    });
    return {
      project,
      earlier: await findEarlierMarkedTask(
        deps,
        captain.threadId,
        marked,
        pendingId,
        title,
        threadId,
      ),
    };
  });
}

/** How many marked tasks a retry looks through for the one its failed attempt left. */
const RESUME_CANDIDATES = 10;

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
  const sendOrWarn = (threadId: string, text: string, prefix: string) =>
    steer(deps.bb, threadId, text, null).catch((error: unknown) => {
      warnings.push(`${prefix}: ${errorMessage(error)}`);
    });
  const { task, from, thread, role, goal } = sent;
  if (from !== null) {
    const left = sent.leaving.filter((key) => key !== task.toUpperCase()).join(", ");
    // A child that was never crew left no task behind: say so, not "detached".
    const text =
      left === ""
        ? deps.files.read("moved-away-child", { thread, target: sent.captain.name, task })
        : deps.files.read("moved-away", { thread, target: sent.captain.name, task, from: left });
    await sendOrWarn(from.threadId, text, `the ${from.name} Captain was not told`);
  }
  if (goal !== null) {
    await sendOrWarn(
      sent.captain.threadId,
      deps.files.read("adopted-goal", { thread, task, role, goal }),
      "your goal did not reach the Captain",
    );
  }
  return warnings;
}
