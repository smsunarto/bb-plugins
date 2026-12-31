import { recordOutcome, requireTask, type CommandDeps } from "./commands/deps.ts";
import { attachReviewer, dispatchRound, roundSeed } from "./rounds.ts";
import { LADDER_ROLES, type LadderRole } from "../core/ladder.ts";
import type { AdoptInput, AdoptOptions, AdoptResult } from "../contract/rpc.ts";
import {
  findCaptainRepo,
  crewMetadataPayload,
  parseCrewMetadata,
  isActive,
  isPassing,
  markReportDue,
  readCrew,
  readCrewAndTasks,
  recordDispatched,
  steer,
  steerCrew,
  tasksBlocker,
  tasksOrRefuse,
  validateRungAndRoles,
  type CrewThread,
} from "./crew.ts";
import { errorMessage } from "../core/errors.ts";
import { mapLimit, withDeadline } from "./deadline.ts";
import { Refusal, type Blocker, type Item, refuseWith } from "./output.ts";
import { rungPresetName } from "./ladder.ts";
import type { Captain } from "./registry.ts";
import { DETACHED } from "./issues.ts";
import { roleOfPreset, ROLE_SPECS, type Role } from "../core/roles.ts";
import {
  applyPushLevel,
  reconcileCrewMember,
  roleContract,
  SPAWN_SDK_DEADLINE_MS,
  type LinkResult,
} from "./spawn.ts";
import { bindCrewIssue, crewBindings, openStart, settleTask } from "./starts.ts";
import type { CrewStart } from "./store/starts.ts";
import { stopBlocker } from "./stopped.ts";
import {
  delegateTask,
  tasksFor,
  TasksError,
  type TasksProject,
  type TasksTask,
} from "./tasks-client.ts";
import { call, readOnce } from "./effects.ts";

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
    if (thread.deletedAt != null) throw new Error("deleted");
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

const OK_CREW_STATES = new Set(["started", "starting", "exists", "planned", "adopted"]);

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
      pending: [],
      ...extra.data,
    },
    ...(extra.blockers === undefined ? {} : { blockers: extra.blockers }),
  };
}

const NOT_AGAIN = "Captain finishes it, do not dispatch again";

/** What a start still waits for, as text and as `--json` data. */
export function pendingPart(
  taskKey: string,
  steps: readonly ("thread" | "link" | "status")[],
  error: Error,
) {
  const { reason, fix } =
    error instanceof TasksError ? tasksBlocker(error) : { reason: error.message, fix: null };
  const what = {
    thread: "thread",
    link: `link to ${taskKey}`,
    status: `status of ${taskKey}`,
  }[steps[0]!];
  // Captain's next try cannot help before somebody clears a fault that does not pass.
  const lasting = error instanceof TasksError && !isPassing(error) && fix ? `; first ${fix}` : "";
  return {
    detail: `${what} pending: ${reason}${lasting}; ${NOT_AGAIN}`,
    data: { pending: [...steps], pendingReason: reason },
  };
}

/** A crew thread that runs. What Linear has not confirmed is pending, never a failure. */
export function runningItem(
  taskKey: string,
  role: Role,
  state: "started" | "exists",
  thread: string,
  unfinished: LinkResult["unfinished"],
  extra: { detail?: string; data?: Record<string, unknown> } = {},
): Item {
  const pending = unfinished && pendingPart(taskKey, unfinished.steps, unfinished.error);
  const detail = [extra.detail, pending?.detail].filter(Boolean).join("; ");
  return crewResultItem(taskKey, role, state, {
    thread,
    ...(detail ? { detail } : {}),
    data: { ...extra.data, ...pending?.data },
  });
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
  const loaded = await deps.run(
    readCrewAndTasks(deps, captain, uniqueKeys, flags.issue, flags.menu === true),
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
  const revision = deps.taskGuard.revision();
  const plan = await validateAdoption(deps, captain, keys, roleNames, flags);
  if ("blockers" in plan) throw new Refusal(plan.blockers);
  if (plan.task === undefined) throw new Error("adoption without a unit");
  const read = { crew: plan.crew, revision };
  const result = await adopt(deps, captain, read, plan.task, plan.role, threadId, flags);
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
  const thread = await readAdoptee(deps, threadId);
  const start = await startOf(deps, threadId);
  return [
    ...adoptionBlockers(deps, captain, thread, null, moveFrom),
    ...(start ? [stillStarting(threadId, start)] : []),
  ];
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
        issueId: task.id,
        issueKey: task.key,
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
  if (pendingTaskId(deps, threadId, captain.threadId) !== taskId) return;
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
    if (!(error instanceof TasksError && error.timedOut)) await metaWrite.rollback();
    if (!(error instanceof TasksError)) throw error;
    return fail(error.message, `rerun bb captain dispatch ${task.key} --thread ${threadId}`);
  }
  deps.store.transaction(() => {
    if (moveFrom) deps.store.retireMovedBindings(threadId, moveFrom, task.id, deps.now());
    const attachedAt = bindCrewIssue(deps, {
      bbProjectId,
      threadId,
      task,
      captainId: captain.threadId,
      role,
      rung: null,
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
  const [links, comments, metadata] = await deps.run(
    tasksOrRefuse(
      call(() =>
        Promise.all([
          tasks.taskThreads(task.id),
          tasks.listComments(task.id, undefined, []),
          withDeadline(
            (signal) => deps.bb.sdk.threads.getPluginMetadata({ threadId, signal }),
            SPAWN_SDK_DEADLINE_MS,
          ),
        ]),
      ),
    ),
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
      await deps.run(
        steerCrew(
          deps,
          captain,
          threadId,
          adoptionContract(deps, captain, role, task.key) +
            (round ? "\n\n" + roundSeed(deps, round) : ""),
        ),
      );
      deps.store.setContractSent(threadId);
      markReportDue(deps, captain.threadId, threadId);
      contract = "sent";
    } catch (error) {
      notes.push(`contract not sent: ${errorMessage(error)}`);
    }
  }
  return contract;
}

/** The start bb made this thread for, while that is open, whichever Captain asked. */
async function startOf({ bb, store, wakeCheck }: CommandDeps, threadId: string) {
  if (store.crewStarts().length === 0) return null;
  const metadata = await withDeadline(
    (signal) => bb.sdk.threads.getPluginMetadata({ threadId, signal }),
    SPAWN_SDK_DEADLINE_MS,
  ).catch((error: unknown) =>
    refuseWith(`bb cannot confirm ${threadId} right now: ${errorMessage(error)}`, "rerun shortly"),
  );
  const id = parseCrewMetadata(metadata)?.start;
  const start = id === undefined ? null : store.crewStart(id);
  if (start) wakeCheck();
  return start;
}

const stillStarting = (threadId: string, { role, taskKey }: CrewStart): Blocker => ({
  reason: `bb is still starting ${threadId} as the ${ROLE_SPECS[role].label} thread for ${taskKey}`,
  fix: "retry shortly, or pass another thread",
});

/**
 * `--thread` on a thread dispatch started for this very task and role: finish
 * its start as a rerun of dispatch does, instead of adopting it, which would
 * drop its rung. While bb may still start a thread for them, no other is brought
 * in beside it. Null for any other thread, by Captain's own record, and for a
 * Review that is under way, which adopting then refuses.
 */
async function finishOwnCrew(
  deps: CommandDeps,
  captain: Captain,
  crew: readonly CrewThread[],
  task: TasksTask,
  role: Role,
  threadId: string,
  { again, dryRun }: AdoptFlags,
): Promise<{ item: Item; notes: string[] } | null> {
  const { store } = deps;
  const { threadId: captainId } = captain;
  const mine = await startOf(deps, threadId);
  if (mine && (mine.captainId !== captainId || mine.taskId !== task.id || mine.role !== role))
    throw new Refusal([stillStarting(threadId, mine)]);
  const open = mine || !again ? openStart(deps, captainId, task.id, role) : null;
  if (open) {
    deps.wakeCheck();
    const extra = pendingPart(task.key, ["thread", "link", "status"], open);
    return { item: crewResultItem(task.key, role, "starting", extra), notes: [] };
  }
  const member = crew.find((entry) => entry.thread.id === threadId);
  if (!member || store.pendingAdoption(threadId, captainId) !== null) return null;
  const own = crewBindings(store, captainId, threadId).find((bound) => bound.taskId === task.id);
  if (!own || own.role !== role || own.rung === null) return null;
  const done = own.attachedAt !== null;
  // Detached since: adopting is how it comes back.
  if (done && (role === "review" || !member.rows.some((row) => row.task.id === task.id)))
    return null;
  const held = await deps.run(stopBlocker(deps.bb, member.thread));
  if (held !== null) throw new Refusal([held]);
  const { notes, unfinished } =
    done || dryRun
      ? { notes: [], unfinished: null }
      : await deps.run(
          reconcileCrewMember(deps, captain, member, {
            knownTasks: new Map([[task.id, task]]),
          }),
        );
  if (unfinished) deps.wakeCheck();
  return {
    item: runningItem(task.key, role, "exists", threadId, unfinished, {
      data: { preset: rungPresetName(role, own.rung), rung: own.rung },
    }),
    notes,
  };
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
  /** The crew, and the task guard's revision before it was read. */
  { crew, revision }: { crew: readonly CrewThread[]; revision: number },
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
  const finish = async () => {
    const settled =
      !flags.dryRun && (await deps.run(settleTask(deps, captain.threadId, task.id, [role])));
    // As in dispatch: a start that ended since the read can have made a crew thread.
    if (settled || deps.taskGuard.revision() !== revision)
      crew = await deps.run(tasksOrRefuse(readCrew(deps, captain.threadId)));
    return finishOwnCrew(deps, captain, crew, task, role, threadId, flags);
  };
  // The menu holds the task's lock already.
  const own = await (flags.menu ? finish() : deps.run(deps.taskGuard(task.id, () => call(finish))));
  if (own !== null) return own;
  // Check before a move can detach the source or change parent or metadata.
  if (role === "review" && (await hasReviewHistory(deps, captain, crew, task, threadId)))
    refuseWith(
      `Review must start fresh because ${task.key} has prior task or Implement history`,
      `bb captain dispatch ${task.key} --role Review`,
    );
  const other = adoptionCrew(crew, task.id).find(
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
    deps.run(applyPushLevel(deps.bb, threadId)),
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

/** The IDs and keys of the tasks each thread holds a crew role on. */
async function liveTasks(
  deps: CommandDeps,
  threadIds: readonly string[],
  captainId?: string,
): Promise<Map<string, Map<string, string>>> {
  const live = new Map<string, Map<string, string>>();
  if (threadIds.length === 0) return live;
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
      ) {
        const tasks = live.get(threadId) ?? new Map<string, string>();
        live.set(threadId, tasks.set(b.taskId, b.taskKey));
      }
  });
  return live;
}

const pendingTaskId = (deps: CommandDeps, threadId: string, captainId: string) =>
  deps.store.pendingAdoption(threadId, captainId)?.taskId ?? null;

/**
 * The Captain each thread is live crew of on a task, else null. Crew means a
 * role record, which dispatch and adopt write once the thread is attached. A
 * thread whose adopt stopped before the attach has none, so the dialog can
 * finish it, as a `dispatch --thread` rerun does.
 */
export async function crewOf(
  deps: CommandDeps,
  threadIds: readonly string[],
): Promise<Record<string, string | null>> {
  const roles = deps.store.crewRolesFor(threadIds);
  const active = await liveTasks(deps, threadIds);
  return Object.fromEntries(
    threadIds.map((id) => [
      id,
      active.has(id)
        ? (deps.registry.get(roles.get(id)?.captainId ?? null)?.threadId ?? null)
        : null,
    ]),
  );
}

/**
 * Why the menu leaves a thread out: it is a Captain, or its parent Captain's
 * live crew on a task. A pending adoption can reopen the dialog. A retry must
 * target the only attached task, including older attempts with no marker.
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
      const target = await deps.run(
        tasksOrRefuse(
          call(async () =>
            retryOnto === undefined
              ? pendingTaskId(deps, threadId, parent.threadId)
              : retryOnto(live),
          ),
        ),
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
  let loading = false;
  const tasksRead =
    <T>(fallback: T, stillLoading: (error: unknown) => boolean = () => false) =>
    (error: unknown): T => {
      if (!(error instanceof TasksError)) throw error;
      if (stillLoading(error)) {
        loading = true;
        return fallback;
      }
      errors.push(error.message);
      return fallback;
    };
  const projects = await deps.tasks.listProjects().catch(tasksRead<TasksProject[]>([]));

  const live = deps.store.liveCaptains().map((captain) => ({
    captain,
    client: tasksFor(deps.tasks, captain.threadId),
    projectFor: (repo: Captain["repos"][number]) =>
      projects.find(
        (p) =>
          p.native.captainId === captain.threadId && p.native.repo.bbProjectId === repo.bbProjectId,
      ),
  }));
  const lists = await Promise.all(
    live.map(({ captain, client, projectFor }) =>
      Promise.all(
        captain.repos.map(async (repo) => {
          const project = projectFor(repo);
          if (project === undefined) return [];
          return client
            .listOpenTasks({ projectId: project.id, limit: ADOPT_TASKS_PER_REPO })
            .then((page) => page.tasks)
            .catch(tasksRead<TasksTask[]>([], (e) => deps.tasks.stillLoading(project.id, e)));
        }),
      ),
    ),
  );
  // The dialog waits while tasks load and reads this again, so the crew's Linear read waits too.
  const listed = !loading;
  // Tasks has had its minute when a list failed; the crew does not get another.
  const outage = errors.length > 0;

  const captains = await Promise.all(
    live.map(async ({ captain, client, projectFor }, index) => {
      const crew = listed
        ? await deps
            .run(readCrew(deps, captain.threadId))
            .catch(tasksRead<CrewThread[]>([], (e) => !outage && client.crewLoading(e)))
        : [];
      const moving = current !== null && current.threadId !== captain.threadId;
      const blockers = [
        ...(menu === null || moving ? [] : [menu]),
        ...adoptionBlockers(deps, captain, thread, null, moving ? current.threadId : undefined),
      ];
      return {
        id: captain.threadId,
        name: captain.name,
        repos: captain.repos.flatMap((repo) => {
          const key = repo.linearTeamKey;
          return key === null
            ? []
            : [{ key, name: projectFor(repo)?.name ?? key, bbProjectId: repo.bbProjectId }];
        }),
        tasks: lists[index]!.flat().map(({ id, key, title, status, url }) => {
          return {
            key,
            title,
            status,
            held: heldRoles(crew, id, thread.id),
            taskUrl: url ?? null,
          };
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
    ...(loading ? { loading: true as const } : {}),
    current: current === null ? null : { id: current.threadId, name: current.name },
  };
}

function adoptionCrew(crew: readonly CrewThread[], id: string) {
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
const heldRoles = (crew: readonly CrewThread[], taskId: string, threadId: string): LadderRole[] => {
  const held = new Set(
    adoptionCrew(crew, taskId)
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
  deps.run(
    tasksOrRefuse(
      call(() =>
        tasksFor(deps.tasks, captain.threadId).createTask({
          projectId: project.id,
          title,
          adoptThread: threadId,
          description: `Brought in from thread ${threadId} through Adopt into Captain.`,
          status: "todo",
        }),
      ),
    ),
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
    task.kind === "existing" ? await requireTask(deps, captain, task.key) : undefined;
  let issue = selectedTask?.id;
  const target = readOnce(
    call(async () => {
      if (task.kind !== "new") throw new Error("only a new task has a target team");
      return newTaskTarget(deps, captain, task.projectKey, thread.id);
    }),
  );
  const menu = await menuBlocker(
    deps,
    thread.id,
    thread.parentThreadId ?? null,
    async (live) => {
      if (task.kind === "new") return (await deps.run(target)).earlier?.id ?? null;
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
  const { project, earlier } = await deps.run(target);
  selectedTask = earlier ?? (await createMenuTask(deps, captain, project, thread.id, task.title));
  issue = selectedTask.id;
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
  return await deps.run(
    deps.taskGuard(`adopt:${input.threadId}`, () =>
      call(async () => {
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
        const { item, notes } = await deps.run(
          deps.taskGuard(issue ?? key.toUpperCase(), () =>
            call(() =>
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
            ),
          ),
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
          taskUrl: selectedTask?.url ?? null,
          created,
          detail: item.detail ?? "",
          warnings: [...notes, ...told],
        };
      }),
    ),
  );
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

/**
 * The project for "New task", and the task a failed attempt to adopt this
 * thread left behind. A Tasks failure is a `Refusal`.
 */
async function newTaskTarget(
  deps: CommandDeps,
  captain: Captain,
  projectKey: string,
  threadId: string,
): Promise<{ project: TasksProject; earlier: TasksTask | null }> {
  if (captain.repos.filter((repo) => repo.linearTeamKey === projectKey).length !== 1)
    refuseWith("Unbound or ambiguous repo " + projectKey, "pick a uniquely bound repo");
  return await deps.run(
    tasksOrRefuse(
      call(async () => {
        const tasks = tasksFor(deps.tasks, captain.threadId);
        const project = (await tasks.listProjects()).find((each) => each.prefix === projectKey);
        if (!project) refuseWith(`No bound team ${projectKey}`, "bb captain repo list");
        const pendingId = pendingTaskId(deps, threadId, captain.threadId);
        const earlier = pendingId ? await tasks.getTask(pendingId) : null;
        if (earlier && earlier.projectId !== project.id)
          refuseWith("pending adoption in another team", "finish that adoption first");
        return { project, earlier };
      }),
    ),
  );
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
  const sendOrWarn = (threadId: string, text: string, prefix: string) =>
    deps.run(steer(deps.bb, threadId, text, null)).catch((error: unknown) => {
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
