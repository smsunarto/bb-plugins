import { problem } from "./native-snapshots.ts";
import { projectId as nativeProjectId, unwrap } from "./native-bindings.ts";
import { faultOf, type TasksClientV2 } from "./tasks-v2.ts";
import { contract } from "./tasks-v2-contract.ts";
import { z } from "zod";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { type CrewState, crewTag } from "../contract/rpc.ts";
import type { SecretRequestRef, SudoRequestRef } from "../contract/queue.ts";
import { stripUnsafeText } from "../contract/link.ts";
import { PLAN_MAX_BYTES } from "../contract/ask-answer.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { createKeyedLock, mapLimit, withDeadline } from "./deadline.ts";
import { roleLadder } from "./ladder.ts";
import {
  CONTINUE_TOKEN,
  isQueuedContinue,
  readStopped,
  withStopped,
  type ListedThread,
} from "./stopped.ts";
import { Refusal, refuseWith, type Blocker } from "./output.ts";
import type { Captain } from "./registry.ts";
import { parseDispatchRoles, parseRole, ROLE_SPECS, type Role } from "./roles.ts";
import { NOTICE, type CrewRole, type CrewRule } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { TasksError, tasksFor, type TasksTask } from "./tasks-client.ts";

/**
 * A Captain's crew is bb's children of the Captain thread, nothing more. This
 * module reads them once and joins their task rows (`issues.ts`), Captain's
 * plugin metadata, and Captain's role record, so every command derives from
 * the same shape.
 */

/** Authoritative crew binding stored on the thread itself under Captain's `pluginMetadata.crew`. */
export type CrewMetadata = {
  captainId: string;
  issueId?: string | undefined;
  issueKey?: string | undefined;
  taskId: string;
  taskKey: string;
  role: Role;
  rung: number | null;
  baseBranch: string | null;
  /** Set on rate-limit fallback restarts so reconcile/fallback matches the restart thread. */
  restarts?: string;
  /** The `crew_starts` row of the spawn that made this thread; absent on an adopted one. */
  start?: string;
};

export type { ListedThread };

export const CREW_TASK_KEY = /^[A-Z][A-Z0-9]*-\d+$/u;

const nonEmptyTrimmed = z.string().trim().min(1);
const trimmedStr = <F>(fallback: F) =>
  z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : fallback));
const crewMetadataSchema = z.object({
  captainId: nonEmptyTrimmed.startsWith("thr_"),
  issueId: z.uuid().optional(),
  issueKey: nonEmptyTrimmed.regex(CREW_TASK_KEY).optional(),
  taskId: nonEmptyTrimmed,
  taskKey: nonEmptyTrimmed.regex(CREW_TASK_KEY),
  role: z.unknown().transform((v) => parseRole(v)),
  rung: z
    .unknown()
    .optional()
    .transform((v) => (typeof v === "number" && Number.isInteger(v) && v >= 1 ? v : null)),
  baseBranch: trimmedStr(null),
  restarts: trimmedStr(undefined),
  start: trimmedStr(undefined),
});

/** Parse Captain's `pluginMetadata.crew` object, or null when absent or invalid. */
export function parseCrewMetadata(meta: Record<string, unknown> | undefined): CrewMetadata | null {
  const parsed = crewMetadataSchema.safeParse(meta?.["crew"]);
  if (!parsed.success || parsed.data.role === null) return null;
  const { restarts, start, role, ...rest } = parsed.data;
  return {
    ...rest,
    role,
    ...(restarts === undefined ? {} : { restarts }),
    ...(start === undefined ? {} : { start }),
  };
}

/** Build the `pluginMetadata` payload written on crew spawn or adoption. */
export const crewMetadataPayload = ({
  restarts,
  start,
  ...rest
}: CrewMetadata): { crew: CrewMetadata } => ({
  crew: {
    ...rest,
    ...(restarts === undefined ? {} : { restarts }),
    ...(start === undefined ? {} : { start }),
  },
});

/** Run `read` at most once and share its promise with every caller. */
export function memoOnce<T>(read: () => Promise<T>): () => Promise<T> {
  let once: Promise<T> | undefined;
  return () => (once ??= read());
}

/** The Captain repo a task belongs to: by its project, else by the team its key names. */
export const findCaptainRepo = (
  captain: Pick<Captain, "repos" | "threadId">,
  taskKey: string,
  projectId?: string,
) => {
  if (projectId)
    return captain.repos.find(
      (repo) => nativeProjectId({ captainId: captain.threadId, repo }) === projectId,
    );
  const matches = captain.repos.filter((entry) => entry.linearTeamKey === taskPrefix(taskKey));
  return matches.length > 1 ? undefined : matches[0];
};

export type CrewThread = {
  thread: ListedThread;
  /** Captain's `crew_roles` row, the authoritative role and report-due record. */
  crewRole: CrewRole | null;
  /** The thread's own `pluginMetadata.crew` binding, when stamped by spawn or adoption. */
  meta: CrewMetadata | null;
  /** The row's role, else metadata's role. */
  role: Role | null;
  /** The thread's task attachments, latest first. */
  rows: CrewRow[];
  /**
   * When a background-check pass first saw the thread idle with background
   * commands running under its current report-due mark; the 30-minute
   * command allowance counts from here.
   */
  commandSeenAt: number | null;
  /**
   * A rate-limit fallback holds the thread: it ended idle on an agy quota turn
   * and has not run since. It reads as failed, like an errored thread.
   */
  held: boolean;
};

const PAGE = 200;
const CREW_READ_DEADLINE_MS = 10_000;

/** A Captain's live children, each marked when the user stopped it (`stopped.ts`). */
export const listCrew = async (
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  signal?: AbortSignal,
): Promise<ListedThread[]> =>
  withStopped(bb, captainId, await listChildren(bb, captainId, false, signal), signal);

/** A Captain's children. Fetch small crews in one call. For a full page, pin membership before
 * reading the rest so changes in list order cannot shift a child past an offset. */
export async function listChildren(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  archived: boolean,
  signal?: AbortSignal,
): Promise<ListedThread[]> {
  const read = (threadIds?: string[]) =>
    withDeadline(
      (sig) =>
        bb.sdk.threads.list({
          parentThreadId: captainId,
          archived,
          includeHidden: true,
          limit: PAGE,
          offset: 0,
          ...(threadIds ? { threadIds } : {}),
          signal: sig,
        }),
      CREW_READ_DEADLINE_MS,
      signal,
    );
  const first = await read();
  if (first.length < PAGE) return first;
  const { threads } = await withDeadline(
    (sig) =>
      bb.sdk.threads.experimental_listDescendants({
        threadIds: [captainId],
        includeArchived: archived,
        includeHidden: true,
        signal: sig,
      }),
    CREW_READ_DEADLINE_MS,
    signal,
  );
  const family = threads.find((row) => row.threadId === captainId);
  if (!family) throw new Error(`Could not confirm the children of ${captainId}`);
  const remaining = new Set(family.descendantIds);
  const children = first.filter((row) => remaining.delete(row.id));
  const ids = [...remaining];
  // The SDK applies the direct-parent and archive filters to these ids too.
  const batches = Array.from({ length: Math.ceil(ids.length / PAGE) }, (_, index) =>
    ids.slice(index * PAGE, (index + 1) * PAGE),
  );
  const pages = await mapLimit(batches, 3, read, signal);
  signal?.throwIfAborted();
  for (const page of pages) {
    for (const row of page) if (remaining.delete(row.id)) children.push(row);
  }
  return children;
}

/** Batch-read Captain's `pluginMetadata.crew` for `threadIds`, ignoring threads stamped for another Captain. */
export async function listCrewMetadata(
  bb: Pick<BbPluginApi, "sdk">,
  captainId: string,
  threadIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, CrewMetadata>> {
  const byThread = new Map<string, CrewMetadata>();
  for (const row of await rawCrewMetadata(bb, threadIds, signal)) {
    const parsed = parseCrewMetadata(row.metadata);
    if (parsed !== null && parsed.captainId === captainId) byThread.set(row.threadId, parsed);
  }
  return byThread;
}

export async function rawCrewMetadata(
  bb: Pick<BbPluginApi, "sdk">,
  threadIds: readonly string[],
  signal?: AbortSignal,
) {
  const rows = [];
  for (let start = 0; start < threadIds.length; start += PAGE) {
    signal?.throwIfAborted();
    const slice = threadIds.slice(start, start + PAGE);
    const { threads } = await withDeadline(
      (sig) =>
        bb.sdk.threads.experimental_listPluginMetadata({
          threadIds: slice,
          signal: sig,
        }),
      CREW_READ_DEADLINE_MS,
      signal,
    );
    rows.push(...threads);
  }
  return rows;
}

/** Join threads with their task rows, Captain metadata, and role. Threads on no task keep empty `rows`. */
export function joinCrew(
  deps: Pick<CommandDeps, "store">,
  threads: readonly ListedThread[],
  rows: readonly CrewRow[],
  metaByThread: ReadonlyMap<string, CrewMetadata> = new Map(),
): CrewThread[] {
  if (threads.length === 0) return [];
  const ids = threads.map((thread) => thread.id);
  const roles = deps.store.crewRolesFor(ids);
  const held = new Set(
    deps.store
      .heldFallbacks(ids)
      .filter((row) => !row.holdReleased)
      .map((row) => row.failedThreadId),
  );
  const commands = [...roles].flatMap(([id, r]) =>
    r?.reportDueSince != null ? [NOTICE.command(id, r.reportDueSince)] : [],
  );
  const seen = deps.store.noticeTimes(commands);
  const byThread = new Map<string, CrewRow[]>();
  for (const row of rows) {
    const list = byThread.get(row.threadId);
    if (list) list.push(row);
    else byThread.set(row.threadId, [row]);
  }
  return threads.map((thread) => {
    const own = (byThread.get(thread.id) ?? []).sort((a, b) =>
      b.attachedAt.localeCompare(a.attachedAt),
    );
    const crewRole = roles.get(thread.id) ?? null;
    const stamp = metaByThread.get(thread.id);
    // A stamp without an issue names a task from before Linear, which this crew no longer works.
    const meta =
      stamp?.issueId && stamp.issueKey
        ? { ...stamp, taskId: stamp.issueId, taskKey: stamp.issueKey }
        : null;
    const due = crewRole?.reportDueSince ?? null;
    const fallbackRole = roles.has(thread.id) ? null : (meta?.role ?? null);
    return {
      thread,
      crewRole,
      meta,
      role: crewRole?.role ?? fallbackRole,
      rows: own,
      commandSeenAt: due === null ? null : (seen.get(NOTICE.command(thread.id, due)) ?? null),
      held: held.has(thread.id),
    };
  });
}

/** The Captain's live crew: one `threads.list` walk, plus the crew rows and metadata in parallel. */
export async function readCrew(
  deps: Pick<CommandDeps, "store" | "issues"> & { bb: Pick<BbPluginApi, "sdk"> },
  captainId: string,
  signal?: AbortSignal,
): Promise<CrewThread[]> {
  const threads = await listCrew(deps.bb, captainId, signal);
  const ids = threads.map((thread) => thread.id);
  const [rows, metaByThread] = await Promise.all([
    deps.issues.read(ids, captainId, signal),
    listCrewMetadata(deps.bb, captainId, ids, signal),
  ]);
  return joinCrew(deps, threads, rows, metaByThread);
}

/** Live statuses of a thread still at work on its task, as Tasks names them. */
export const LIVE_STATUSES: ReadonlySet<string> = new Set(["starting", "working", "idle"]);

/**
 * Live crew threads on a task, optionally with one role, latest attached
 * first. A thread a fallback holds is not live; `includeErrored` takes it
 * back as resumable, as it does an errored thread.
 */
export function crewOnTask(
  crew: readonly CrewThread[],
  target: { id: string },
  role?: Role,
  { includeErrored = false }: { includeErrored?: boolean } = {},
): (CrewThread & { row: CrewRow })[] {
  return crew
    .flatMap((member) => {
      const row = member.rows.find((entry) => entry.task.id === target.id);
      if (row === undefined) return [];
      const resumable =
        includeErrored &&
        ((row.liveStatus === "failed" && member.thread.status === "error") || member.held);
      return ((LIVE_STATUSES.has(row.liveStatus) || row.liveStatus === "unknown") &&
        !member.held) ||
        resumable
        ? [{ ...member, row }]
        : [];
    })
    .filter((member) => role === undefined || member.role === role)
    .sort((a, b) => b.row.attachedAt.localeCompare(a.row.attachedAt));
}

/** How to point the Tasks plugin at Linear, for a bb where that was never done. */
const LINEAR_FIX =
  "connect Linear with bb linear install (bb linear status shows what is missing), then run bb plugin enable scott-tasks and bb plugin config scott-tasks set backend linear";

const NEEDS = "Captain keeps tasks in Linear";

/** What somebody has to do before Captain can reach Linear, or null when that is not the cause. */
function setupBlocker(error: TasksError): Blocker | null {
  const fault = faultOf(error.cause);
  if (fault === "missing")
    return {
      reason: `${NEEDS}, and the Tasks plugin (scott-tasks) is not installed`,
      fix: `install scott-tasks from the marketplace Captain came from, ${LINEAR_FIX}`,
    };
  if (fault === "stopped")
    return {
      reason: `${NEEDS}, and the Tasks plugin (scott-tasks) is not running`,
      fix: "run bb plugin enable scott-tasks, or bb plugin reload scott-tasks if bb plugin list shows it enabled, then retry",
    };
  if (fault === "not_linear")
    return {
      reason: `${NEEDS}, and the Tasks plugin (scott-tasks) is not set to Linear`,
      fix: LINEAR_FIX,
    };
  if (problem(error) === "unauthorized")
    return {
      reason: `${NEEDS}, and Linear refuses bb access (${causeMessage(error)})`,
      fix: "run bb linear install and allow the repo's team; if that changes nothing, rebind the repo with bb captain repo bind",
    };
  if (fault === "restarted" || (problem(error) !== "incompatible" && fault !== "version"))
    return null;
  return {
    reason: `${NEEDS}, and the Tasks plugin (scott-tasks) does not match this Captain: ${causeMessage(error)}`,
    fix: "run bb plugin reload scott-tasks and bb plugin reload captain",
  };
}

const causeMessage = ({ cause, message }: TasksError) =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : message;

/** Failures that pass on their own, in words. */
const OUTAGES: Partial<Record<string, string>> = {
  warming: "bb is still loading its tasks",
  rate_limited: "Linear is limiting how often bb may ask",
  offline: "bb cannot connect to it",
  timeout: "it did not answer in time",
  unavailable: "the Tasks plugin did not answer",
  incompatible: "the Tasks plugin just restarted",
  aborted: "the Tasks plugin cut the call off",
  changed: "its data moved while bb read it",
};

/** Whether a Tasks failure passes on its own, so the same call later works. */
export const isPassing = (error: TasksError): boolean =>
  error.timedOut || (setupBlocker(error) === null && Object.hasOwn(OUTAGES, problem(error) ?? ""));

const CHECK_PLUGINS =
  "if it goes on, check with bb plugin list that scott-tasks and linear-agent run, and that scott-tasks has backend linear";

function tasksFix(error: TasksError): string {
  switch (problem(error)) {
    case "scope_mismatch":
      return "check the Linear team grant and rebind with bb captain repo bind";
    case "wrong_team":
      return "bind the correct Linear team with bb captain repo bind";
    case "invalid_state_map":
      return "fix the Linear team workflow states and retry";
    case undefined:
      return "correct what it names, then retry";
    case "unbound":
      return "check the repo's Linear team with bb captain repo list, and bind one with bb captain repo bind <project> --team <team>";
    default:
      return "retry shortly; bb linear status shows whether Linear answers";
  }
}

/** A Tasks failure as a blocker, for commands that refuse rather than half-act. */
export function tasksBlocker(error: TasksError): Blocker {
  if (error.timedOut)
    return {
      reason: error.message,
      fix: "check whether the operation completed before retrying shortly",
    };
  const setup = setupBlocker(error);
  if (setup !== null) return setup;
  const code = problem(error);
  const outage = code === undefined ? undefined : OUTAGES[code];
  if (outage === undefined) return { reason: error.message, fix: tasksFix(error) };
  const delay = (error.cause as { retryAfterMs?: unknown }).retryAfterMs;
  const retry = typeof delay === "number" ? `retry after ${delay} ms` : "retry shortly";
  return {
    reason: `Captain cannot reach Linear right now: ${outage} (${causeMessage(error)})`,
    // Tasks answers the same for good when the plugin it reads Linear through is off.
    fix: code === "unavailable" ? `${retry}; ${CHECK_PLUGINS}` : retry,
  };
}

/** What keeps Captain from its tasks in Linear and how to fix it, or null when nothing does. */
export async function linearProblem(client: TasksClientV2): Promise<Blocker | null> {
  try {
    const { items } = unwrap(
      await client.listTeams(contract.listTeams.input.parse({ bbProjectId: "captain", limit: 1 })),
    );
    return items.length > 0
      ? null
      : {
          reason: `${NEEDS}, and Linear grants bb no team`,
          fix: "run bb linear install and allow at least one team",
        };
  } catch (error) {
    if (error instanceof TasksError) return tasksBlocker(error);
    throw error;
  }
}

/** Run a Tasks read; a Tasks failure becomes a whole-command refusal. */
export async function tasksOrRefuse<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof TasksError) throw new Refusal([tasksBlocker(error)]);
    throw error;
  }
}

/** A task key's project prefix: keys are `<PREFIX>-<number>` and prefixes hold no dash. */
export const taskPrefix = (key: string): string => key.slice(0, key.lastIndexOf("-"));

/** A text's first non-blank line, trimmed; empty when it has none. */
export const firstLine = (text: string): string =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean) ?? "";

/** Record that the Captain dispatched crew on a task; a task may have several owners. */
export const recordDispatched = (
  deps: Pick<CommandDeps, "store" | "now">,
  captain: Pick<Captain, "threadId">,
  task: Pick<TasksTask, "id" | "key">,
): void =>
  deps.store.recordTaskOwner({
    captainId: captain.threadId,
    taskId: task.id,
    taskKey: task.key,
    source: "dispatched",
    at: deps.now(),
  });

/** Record the Captain as owner of a crew thread's tasks when a crew role row is written outside dispatch. */
export const recordCrewTasks = (
  deps: Pick<CommandDeps, "store" | "now">,
  captainId: string,
  rows: readonly { task: Pick<TasksTask, "id" | "key"> }[],
): void => {
  for (const row of rows) recordDispatched(deps, { threadId: captainId }, row.task);
};

/**
 * Resolve a task key the Captain may act on: it exists and lives in one of the
 * Captain's repos' Tasks projects. Keys are case-insensitive.
 */
export function ownerRoute(owner: Pick<Captain, "name" | "threadId">): Blocker {
  return {
    reason: "Owned by Captain " + owner.name,
    fix: `bb thread tell ${owner.threadId} --mode steer --message "<handoff>"`,
  };
}
/**
 * The refusal for a team none of a Captain's repos is bound to, with the command that binds it.
 * Null when no Captain ever had the team, so the project is not known.
 */
export function unboundTeam(
  store: Pick<CommandDeps["store"], "projectsOfTeam">,
  captain: Pick<Captain, "name" | "threadId" | "repos">,
  team: string,
): Blocker | null {
  const known = store.projectsOfTeam(team);
  if (known.length === 0) return null;
  const id = known.length === 1 ? known[0]! : `<${known.join("|")}>`;
  const add = captain.repos.some((repo) => repo.bbProjectId === id) ? "bind" : "add";
  return {
    reason: `no repo of the ${captain.name} Captain is bound to Linear team ${team}`,
    fix: `bb captain repo ${add} ${id} --team ${team} --captain ${captain.threadId}`,
  };
}

export async function resolveTask(
  deps: Pick<CommandDeps, "tasks" | "store">,
  captain: Captain,
  address: string,
  issue?: string,
  allowTransfer = false,
): Promise<{ task: TasksTask } | { blocker: Blocker }> {
  const fail = (reason: string, fix: string) => ({ blocker: { reason, fix } });
  const key = address.trim().toUpperCase();
  const client = tasksFor(deps.tasks, captain.threadId);
  if (issue !== undefined && (!z.uuid().safeParse(issue).success || issue !== issue.toLowerCase()))
    return fail("invalid --issue UUID", "use the canonical issue UUID");
  if (!key && issue === undefined)
    return fail("missing task", "provide a task key or --issue <uuid>");
  const team = taskPrefix(key);
  const read = issue !== undefined ? client.getTask(issue) : client.getTaskByKey(key);
  const task = await read.catch((error: unknown) => {
    // Read after the failure: the lookup itself may have learned a renamed team's key.
    const isBound = captain.repos.some((repo) => repo.linearTeamKey === team);
    const blocker =
      error instanceof TasksError && problem(error) === "unbound" && !isBound
        ? unboundTeam(deps.store, captain, team)
        : null;
    if (blocker) return blocker;
    throw error;
  });
  if (task !== null && "fix" in task) return { blocker: task };
  if (issue !== undefined && (!task || task.id !== issue || (key && task.key !== key)))
    return fail("key and --issue do not match", "use the current identifier");
  if (task === null)
    return fail(`no task ${key}`, "bb captain repo list, then bb tasks list --project <team>");
  const elsewhere = allowTransfer ? null : ownedElsewhere(deps.store, captain.threadId, task.id);
  return elsewhere ? { blocker: elsewhere } : { task };
}

/** The refusal to work on a task that another live Captain owns, else null. */
export function ownedElsewhere(
  store: Pick<CommandDeps["store"], "ownsTask" | "liveCaptains">,
  captainId: string,
  taskId: string,
): Blocker | null {
  if (store.ownsTask(captainId, taskId)) return null;
  const owner = store.liveCaptains().find((c) => store.ownsTask(c.threadId, taskId));
  return owner ? ownerRoute(owner) : null;
}

/** Validate `--rung`, `--role`, ladder bounds, and optional `--thread` adoption constraints. */
export function validateRungAndRoles(
  store: CommandDeps["store"],
  roleNames: readonly string[],
  rung: number | null | undefined,
  thread?: { keys: readonly string[]; expectedKeys: number; baseBranch: string | undefined },
): { roles: Role[]; forced: number | undefined; uniqueKeys: string[]; blockers: Blocker[] } {
  const blockers: Blocker[] = [];
  const check = (when: boolean, reason: string, fix: string) => {
    if (when) blockers.push({ reason, fix });
  };
  check(rung === null, "--rung takes a whole number from 1", "pass --rung 1, 2, ...");
  check(
    thread !== undefined && rung !== undefined,
    "--rung picks a new thread's model; a thread brought in with --thread keeps its own",
    "drop --rung",
  );
  const { roles, blockers: roleBlockers } = parseDispatchRoles(roleNames);
  blockers.push(...roleBlockers);
  const uniqueKeys =
    thread === undefined ? [] : [...new Set(thread.keys.map((key) => key.trim().toUpperCase()))];
  if (thread !== undefined) {
    check(
      uniqueKeys.length !== thread.expectedKeys || roles.length > 1,
      "--thread brings one thread in for one task and one role",
      "pass one task key and one --role with --thread",
    );
    check(
      thread.baseBranch !== undefined,
      "--base-branch applies to a new thread, not one brought in with --thread",
      "drop --base-branch",
    );
  }
  const forced = rung ?? undefined;
  for (const role of roles) {
    const { rungs } = roleLadder(store, role);
    check(
      forced !== undefined && forced > rungs.length,
      `${ROLE_SPECS[role].label}'s ladder has ${rungs.length} rung${rungs.length === 1 ? "" : "s"}, not ${forced}`,
      `pass --rung 1 to ${rungs.length}, or add a rung in Captain settings`,
    );
  }
  return { roles, forced, uniqueKeys, blockers };
}

/** Read a Captain's crew and resolve every task key in parallel, turning `TasksError` into a blocker. */
export async function readCrewAndTasks(
  deps: Pick<CommandDeps, "bb" | "store" | "issues" | "tasks">,
  captain: Captain,
  uniqueKeys: readonly string[],
  issue?: string,
  allowTransfer = false,
): Promise<{ crew: CrewThread[]; tasks: TasksTask[] } | { blockers: Blocker[] }> {
  try {
    const resolved = await Promise.all(
      uniqueKeys.map((key) => resolveTask(deps, captain, key, issue, allowTransfer)),
    );
    const keyBlockers = resolved.flatMap((entry) => ("blocker" in entry ? [entry.blocker] : []));
    if (keyBlockers.length > 0) return { blockers: keyBlockers };
    return {
      crew: await readCrew(deps, captain.threadId),
      tasks: resolved.flatMap((entry) => ("task" in entry ? [entry.task] : [])),
    };
  } catch (error) {
    if (error instanceof TasksError) return { blockers: [tasksBlocker(error)] };
    throw error;
  }
}

/**
 * Send one message into a thread, steering a running turn or starting one.
 * `senderThreadId` is the thread the message speaks for: bb then marks it
 * `[bb message from thread:<id>]` and the timeline attributes it to that
 * thread, as `bb thread tell` does. `null` sends it as the user's own, for
 * wakes into the Captain thread itself.
 */
export async function steer(
  bb: Pick<BbPluginApi, "sdk">,
  threadId: string,
  text: string,
  senderThreadId: string | null,
): Promise<{ queued: boolean }> {
  const result = await bb.sdk.threads.send({
    threadId,
    input: [{ type: "text", text, mentions: [] }],
    mode: "steer-if-active",
    // bb's schema takes a string or no key; it rejects null.
    ...(senderThreadId === null ? {} : { senderThreadId }),
  });
  return { queued: result.delivery === "queued" };
}

/** A rule as one CREW.md list item; later lines indent under the dash. */
export const ruleLine = (text: string): string => `- ${text.replace(/\n/gu, "\n  ")}`;

/**
 * Send a crew thread one message topped with every CREW.md rule it has not
 * received: a running session keeps the instructions it started with, so a
 * rule added since reaches it only this way. The rules are marked received
 * only after the send succeeds. `told` is a rule the body itself carries, so
 * the top block leaves it out. The message goes out from the Captain thread,
 * or as the user's own with `asUser`. `asContinue` opens it with the marker of
 * a Continue, and puts the rules below the body.
 * Resolves to how many rules the block carried, and whether bb queued the message.
 */
export async function steerCrew(
  deps: Pick<CommandDeps, "bb" | "store" | "files">,
  captain: Pick<Captain, "threadId" | "name">,
  threadId: string,
  body: string,
  options: { told?: CrewRule | undefined; asUser?: boolean; asContinue?: boolean } = {},
): Promise<{ rules: number; queued: boolean }> {
  const { told, asUser = false, asContinue = false } = options;
  const unseen = deps.store
    .unseenRules(captain.threadId, threadId)
    .filter((rule) => rule.id !== told?.id);
  const rules =
    unseen.length === 0
      ? []
      : [
          deps.files.read("rules-unseen", {
            captain: JSON.stringify(captain.name),
            rules: unseen.map((rule) => ruleLine(rule.text)).join("\n"),
          }),
        ];
  const parts = asContinue ? [`${CONTINUE_TOKEN} ${body}`, ...rules] : [...rules, body];
  const text = parts.join("\n\n---\n\n");
  const { queued } = await steer(deps.bb, threadId, text, asUser ? null : captain.threadId);
  // The highest id this send carried, not the newest now: a rule added meanwhile stays unseen.
  deps.store.markRulesSeen(threadId, Math.max(told?.id ?? 0, ...unseen.map((rule) => rule.id)));
  return { rules: unseen.length, queued };
}

/**
 * A message sent now owes a report from now, which the lists show: the refresh its send made may
 * have read them before this. Crew with no record yet starts one from `member`.
 */
export function markReportDue(
  deps: Pick<CommandDeps, "bb" | "store" | "now">,
  captainId: string,
  threadId: string,
  member?: CrewThread,
): void {
  writeReportDue(deps, captainId, threadId, member);
  deps.bb.rpc.experimental_invalidate([crewTag(captainId)]);
}

function writeReportDue(
  deps: Pick<CommandDeps, "store" | "now">,
  captainId: string,
  threadId: string,
  member: CrewThread | undefined,
): void {
  const now = deps.now();
  const role = member?.role ?? null;
  if (deps.store.crewRole(threadId) !== null || member === undefined || role === null) {
    deps.store.setReportDue(threadId, now);
    return;
  }
  const wrote = deps.store.transaction(() => {
    const inserted = deps.store.backfillCrewRole({
      threadId,
      captainId,
      role,
      reportDueSince: now,
      contractSent: true,
    });
    // A report posted before backfill already used the initial obligation.
    deps.store.setReportDue(threadId, now);
    return inserted;
  });
  // Crew attached outside dispatch: its tasks are this Captain's, as a dispatch's are.
  // A pending adoption records its task itself once the attach succeeds.
  if (wrote) recordCrewTasks(deps, captainId, member.rows);
}

const continues = createKeyedLock();
/** `queued`: bb holds it, as while the stop settles or the machine is away. `already`: not stopped now. */
export type Continued = "continued" | "queued" | "already";

/**
 * Start a stopped crew thread again with one message, past `holdStopped`. One
 * at a time per thread: a second press, from this window or another, finds the
 * first one queued or the thread asked for a turn, and sends nothing.
 */
export function continueStopped(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "now">,
  captain: Pick<Captain, "threadId" | "name">,
  threadId: string,
  { message = "", member, asUser }: { message?: string; member?: CrewThread; asUser?: boolean },
): Promise<{ state: Continued; sent: boolean }> {
  return continues(threadId, async () => {
    // The queue first: a message leaves it only for the turn the event log then shows.
    const rows = await withDeadline(
      (signal) => deps.bb.sdk.threads.queuedMessages.list({ threadId, signal }),
      CREW_READ_DEADLINE_MS,
    );
    if (rows.some(isQueuedContinue)) return { state: "queued", sent: false };
    if (!(await readStopped(deps.bb, threadId))) return { state: "already", sent: false };
    const body = message || deps.files.read("continue");
    const { queued } = await steerCrew(deps, captain, threadId, body, { asUser, asContinue: true });
    markReportDue(deps, captain.threadId, threadId, member);
    return { state: queued ? "queued" : "continued", sent: true };
  });
}

/** The user's Continue on a crew thread they stopped. */
export async function continueCrew(
  deps: Pick<CommandDeps, "bb" | "store" | "files" | "registry" | "now" | "issues">,
  threadId: string,
): Promise<{ state: Continued }> {
  const thread = await withDeadline(
    (signal) => deps.bb.sdk.threads.get({ threadId, signal }),
    CREW_READ_DEADLINE_MS,
  );
  const captain = deps.registry.get(thread.parentThreadId ?? "");
  if (captain === null || thread.archivedAt !== null)
    refuseWith(`${threadId} is not live crew`, "open it and send it a message");
  // Only crew with no record yet needs its task and preset read, to start one.
  const member =
    deps.store.crewRole(threadId) === null
      ? (await readCrew(deps, captain.threadId)).find((m) => m.thread.id === threadId)
      : undefined;
  const { state } = await continueStopped(deps, captain, threadId, { member, asUser: true });
  return { state };
}

/** bb statuses of a thread with a turn running or about to run. */
const ACTIVE_THREAD_STATUSES = new Set(["active", "starting", "pending", "stopping"]);
export const isActive = (status: string): boolean => ACTIVE_THREAD_STATUSES.has(status);

/** A crew thread's live UI state: errored, waiting on input, stopped by the user, working, or idle. */
export const crewThreadState = (
  thread: Pick<ListedThread, "status" | "hasPendingInteraction" | "stopped">,
): CrewState =>
  thread.status === "error"
    ? "errored"
    : thread.hasPendingInteraction
      ? "needs-input"
      : thread.stopped
        ? "stopped"
        : isActive(thread.status)
          ? "working"
          : "idle";

type Interaction = Awaited<
  ReturnType<BbPluginApi["sdk"]["threads"]["interactions"]["list"]>
>[number];

/** One pending interaction of a blocked thread, as status and the banner show it. */
export type Pending = {
  id: string;
  kind: string;
  note: string;
  createdAt: number;
  /** Set for a `bb secret request` form: its variable names and purpose, never a value. */
  secret?: SecretRequestRef;
  /** Set for a `bb secret sudo` approval: its command, machine and purpose, never the password. */
  sudo?: SudoRequestRef;
  /** Set for a plan-mode request: the plan's Markdown, cut to `PLAN_MAX_BYTES`. */
  plan?: string;
};

/** Plugins whose forms are `bb secret request` and `bb secret sudo`: scott-secrets and bb's builtin. */
const SECRET_PLUGINS: ReadonlySet<string> = new Set(["scott-secrets", "secrets"]);
const SECRET_RENDERER = "secret-request";
const SUDO_RENDERER = "sudo-request";
const SUDO_COMMAND_MAX = 400;
const SUDO_HOST_MAX = 200;
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
/** A request names at most this many variables on the banner; the form shows all. */
const SECRET_NAMES_MAX = 20;
const SECRET_PURPOSE_MAX = 300;
const SECRET_PATH_MAX = 4_000;

/**
 * What a pending secret request asks for, read from its form data: only each
 * field's `name`, the request's `purpose`, and the dotenv `path` it writes,
 * which a secret step matches on. Nothing else in the payload is
 * read, and a pending form holds no value; the values arrive only in the
 * resolution, which this never touches. Null for any other interaction.
 */
export function secretRequestOf(interaction: unknown): SecretRequestRef | null {
  const data = secretsFormData(interaction, SECRET_RENDERER) as {
    fields?: unknown;
    purpose?: unknown;
    destination?: { path?: unknown } | null;
  } | null;
  if (data === null) return null;
  const fields = Array.isArray(data.fields) ? (data.fields as unknown[]) : [];
  const valid = fields
    .map((field) => (field as { name?: unknown } | null)?.name)
    .filter((name): name is string => typeof name === "string" && VARIABLE_NAME.test(name));
  const names = valid.slice(0, SECRET_NAMES_MAX);
  if (names.length === 0) return null;
  const path = data.destination?.path;
  return {
    names,
    // Every field, valid name or not: a secret step binds only a one-field request.
    count: fields.length,
    purpose: oneLine(data.purpose, SECRET_PURPOSE_MAX),
    ...(typeof path === "string" && path !== "" && path.length <= SECRET_PATH_MAX ? { path } : {}),
  };
}

/**
 * What a pending sudo approval runs, read from its form data: only `argv`,
 * `host` and `purpose`. The password arrives only in the resolution, which
 * this never touches. Null for any other interaction.
 */
export function sudoRequestOf(interaction: unknown): SudoRequestRef | null {
  const data = secretsFormData(interaction, SUDO_RENDERER) as {
    argv?: unknown;
    host?: unknown;
    purpose?: unknown;
  } | null;
  if (data === null || !Array.isArray(data.argv)) return null;
  const argv = (data.argv as unknown[]).filter((arg): arg is string => typeof arg === "string");
  const command = oneLine(argv.join(" "), SUDO_COMMAND_MAX);
  if (command === null) return null;
  return {
    command,
    host: oneLine(data.host, SUDO_HOST_MAX),
    purpose: oneLine(data.purpose, SECRET_PURPOSE_MAX),
  };
}

/**
 * The plan a pending plan-mode request asks the user to approve: bb's
 * approval with a `plan` subject, whose `plan` is the Markdown, kept as given. Cut to
 * `PLAN_MAX_BYTES` at a line, with a note that the form holds the rest, so
 * every queue read stays small. Null for any other interaction.
 */
export function planReviewOf(interaction: unknown): string | null {
  const { payload } = interaction as {
    payload?: { kind?: unknown; subject?: { kind?: unknown; plan?: unknown } };
  };
  if (payload?.kind !== "approval" || payload.subject?.kind !== "plan") return null;
  // The Markdown as bb gives it: leading spaces can be an indented code block.
  const plan = typeof payload.subject.plan === "string" ? payload.subject.plan : "";
  if (plan.trim() === "") return null;
  if (Buffer.byteLength(plan) <= PLAN_MAX_BYTES) return plan;
  const cut = Buffer.from(plan).subarray(0, PLAN_MAX_BYTES).toString("utf8");
  const atLine = cut.lastIndexOf("\n");
  return `${(atLine > 0 ? cut.slice(0, atLine) : cut).replace(/\uFFFD$/u, "")}\n\n*The rest of the plan is in the thread's form.*`;
}

/** A pending form's data when the secrets plugin's `rendererId` renderer asks it; null otherwise. */
function secretsFormData(interaction: unknown, rendererId: string): unknown {
  const { origin, payload } = interaction as {
    origin?: { kind?: unknown; pluginId?: unknown; rendererId?: unknown };
    payload?: { data?: unknown };
  };
  return origin?.kind === "plugin" &&
    typeof origin.pluginId === "string" &&
    SECRET_PLUGINS.has(origin.pluginId) &&
    origin.rendererId === rendererId
    ? (payload?.data ?? {})
    : null;
}

/** A string as one trimmed line of at most `max` characters, unsafe characters blanked; null when empty. */
function oneLine(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const line = stripUnsafeText(value, " ").replace(/\s+/gu, " ").trim();
  return line ? line.slice(0, max) : null;
}

/** How long one thread's pending-interaction list may take before the read moves on without it. */
export const INTERACTIONS_READ_MS = 4_000;

function toPendingInteraction(interaction: Interaction): Pending {
  const secret = secretRequestOf(interaction);
  const sudo = sudoRequestOf(interaction);
  const plan = planReviewOf(interaction);
  return {
    id: interaction.id,
    kind: (interaction.payload as { kind: string }).kind,
    note: describeInteraction(interaction),
    createdAt: interaction.createdAt,
    ...(secret === null ? {} : { secret }),
    ...(sudo === null ? {} : { sudo }),
    ...(plan === null ? {} : { plan }),
  };
}

/**
 * Pending interactions of the blocked threads, one call each, in parallel.
 * Each call ends within `INTERACTIONS_READ_MS` or when `signal` aborts, so a
 * thread whose list hangs reads as unreadable and holds no other thread back.
 */
export async function readInteractions(
  deps: Pick<CommandDeps, "bb" | "now">,
  threadIds: readonly string[],
  signal?: AbortSignal,
): Promise<Map<string, Pending[]>> {
  return new Map(
    await Promise.all(
      threadIds.map(async (threadId): Promise<[string, Pending[]]> => {
        try {
          const list = await withDeadline(
            (sig) => deps.bb.sdk.threads.interactions.list({ threadId, signal: sig }),
            INTERACTIONS_READ_MS,
            signal,
          );
          return [
            threadId,
            list
              .filter((interaction) => interaction.status === "pending")
              .map(toPendingInteraction),
          ];
        } catch (error) {
          return [
            threadId,
            [
              {
                id: threadId,
                kind: "unknown",
                note: `interactions unreadable: ${(error as Error).message}`,
                createdAt: deps.now(),
              },
            ],
          ];
        }
      }),
    ),
  );
}

/** One short line for a pending interaction, such as `approval: command` or a form's title. */
export function describeInteraction(interaction: Interaction): string {
  const payload = interaction.payload as {
    kind: string;
    title?: unknown;
    subject?: { kind?: unknown };
  };
  if (payload.kind === "approval" && typeof payload.subject?.kind === "string")
    return `approval: ${payload.subject.kind.replace(/_/gu, " ")}`;
  if (typeof payload.title === "string" && payload.title.trim() !== "") return payload.title.trim();
  return payload.kind.replace(/_/gu, " ");
}
