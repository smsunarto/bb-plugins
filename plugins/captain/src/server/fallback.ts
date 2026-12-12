import { rungLabel, type LadderRole } from "../contract/ladder.ts";
import type { CheckDeps } from "./check.ts";
import {
  crewOnTask,
  joinCrew,
  readCrew,
  steer,
  taskPrefix,
  type CrewMetadata,
  type CrewThread,
  type ListedThread,
} from "./crew.ts";
import { withDeadline } from "./deadline.ts";
import {
  pickRung,
  readPool,
  readRetryDecision,
  roleLadder,
  rungOfPresetName,
  rungPresetName,
  type PoolView,
} from "./ladder.ts";
import type { Captain } from "./registry.ts";
import { resolveRoleDefaults, ROLE_SPECS } from "./roles.ts";
import {
  createCheckReader,
  FALLBACK_CHECK_BUDGET_MS,
  type CheckReader,
  type CheckReaderOptions,
} from "./rung-checks.ts";
import {
  applyPushLevel,
  checkOwnedProject,
  isNeverAttachedCrew,
  reconcileCrewMember,
  SPAWN_SDK_DEADLINE_MS,
  spawnCrew,
  SpawnError,
} from "./spawn.ts";
import { reportedSince } from "./status.ts";
import { NOTICE, type Fallback } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import type { TasksPreset, TasksProject, TasksTask } from "./tasks-client.ts";

/** Rate-limit fallback: restarts failed/quota-hit crew threads on the next eligible ladder rung. */

export const RETRY_GRACE_MS = 2 * 60_000;
const DECISION_SLACK_MS = 5_000;
export const FALLBACK_HEALTH_DEADLINE_MS = 3_000;

export type FallbackOptions = Pick<
  CheckReaderOptions,
  "deadlineMs" | "healthDeadlineMs" | "totalBudgetMs"
> & {
  holdReadDeadlineMs?: number;
  holdReadsBudgetMs?: number;
};

const sdkTimeout = <T>(run: (sig: AbortSignal) => Promise<T>, signal?: AbortSignal) =>
  withDeadline(run, SPAWN_SDK_DEADLINE_MS, signal);

/** True when this Captain has a failed candidate or an open fallback to advance. */
export function hasFallbackCandidates(
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  metaByThread: ReadonlyMap<string, CrewMetadata>,
): boolean {
  return (
    deps.store.openFallbacks(captain.threadId).length > 0 ||
    threads.some((thread) =>
      isCandidate(deps, captain, thread, metaByThread.get(thread.id) ?? null),
    )
  );
}

export async function runFallbacks(
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  now: number,
  metaByThread: ReadonlyMap<string, CrewMetadata>,
  signal?: AbortSignal,
  options?: FallbackOptions,
  sharedRows?: readonly CrewRow[],
): Promise<void> {
  signal?.throwIfAborted();
  const failed = threads.filter((thread) =>
    isCandidate(deps, captain, thread, metaByThread.get(thread.id) ?? null),
  );
  if (failed.length === 0 && deps.store.openFallbacks(captain.threadId).length === 0) return;

  const rows =
    sharedRows ??
    (await deps.issues.read(
      threads.map((thread) => thread.id),
      undefined,
      signal,
    ));
  signal?.throwIfAborted();
  const crew = joinCrew(deps, threads, rows, metaByThread);
  const reads = passReads(deps, signal, options);
  for (const member of crew.filter((entry) => failed.includes(entry.thread))) {
    signal?.throwIfAborted();
    const verdict = await judge(deps, member, now, signal);
    if (verdict.kind === "wait") continue;
    if (verdict.kind === "no") {
      signal?.throwIfAborted();
      if (member.thread.status === "error") {
        deps.store.noticeFirstSeen(
          NOTICE.noFallback(member.thread.id, member.thread.updatedAt),
          now,
        );
      } else {
        deps.store.setAgyJudgedAt(member.thread.id, member.thread.updatedAt);
      }
      continue;
    }
    await open(deps, captain, member, reads, now, verdict.turnSeq, signal);
  }

  signal?.throwIfAborted();
  const lines = await advanceOpenFallbacks(deps, captain, crew, reads, now, signal);
  if (lines.length === 0) {
    signal?.throwIfAborted();
    return;
  }
  await sendFallbackWakes(deps, captain, lines, now, signal);
  signal?.throwIfAborted();
}

type WakeEntry = { key: string; failedThreadId: string; line: string };

function releaseClaimedNotices(deps: CheckDeps, lines: readonly WakeEntry[], now: number): void {
  for (const entry of lines) {
    try {
      deps.store.releaseNotice(entry.key, now);
    } catch {
      // The plugin database may already be closed when a reload aborts the pass.
    }
  }
}

async function advanceOpenFallbacks(
  deps: CheckDeps,
  captain: Captain,
  passCrew: readonly CrewThread[],
  reads: Reads,
  now: number,
  signal?: AbortSignal,
): Promise<WakeEntry[]> {
  const lines: WakeEntry[] = [];
  try {
    for (const fallback of deps.store.openFallbacks(captain.threadId)) {
      signal?.throwIfAborted();
      await deps.taskGuard(fallback.taskKey, (waited) =>
        advance(deps, captain, fallback, waited ? null : passCrew, reads, signal),
      );
      signal?.throwIfAborted();
      const after = deps.store.fallback(fallback.failedThreadId);
      const line = after === null ? null : wakeLine(deps, after);
      const key = NOTICE.fallbackWake(fallback.failedThreadId);
      // Claimed first, so a pass that overlaps one past its deadline sends no second line.
      if (line !== null && deps.store.claimNotice(key, now)) {
        lines.push({ key, failedThreadId: fallback.failedThreadId, line });
      }
      signal?.throwIfAborted();
    }
    return lines;
  } catch (error) {
    if (signal?.aborted) releaseClaimedNotices(deps, lines, now);
    throw error;
  }
}

async function sendFallbackWakes(
  deps: CheckDeps,
  captain: Captain,
  lines: readonly WakeEntry[],
  now: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    releaseClaimedNotices(deps, lines, now);
    signal.throwIfAborted();
  }
  try {
    await sdkTimeout(
      () => steer(deps.bb, captain.threadId, lines.map((entry) => entry.line).join("\n"), null),
      signal,
    );
    signal?.throwIfAborted();
    for (const entry of lines) deps.store.setFallbackWoke(entry.failedThreadId, deps.now());
  } catch (error) {
    releaseClaimedNotices(deps, lines, now);
    if (signal?.aborted) throw error;
    deps.bb.log.warn(`fallback wake for ${captain.threadId} not sent: ${(error as Error).message}`);
  }
}

type Reads = {
  pool: () => Promise<PoolView | null>;
  presets: () => Promise<TasksPreset[]>;
  projects: () => Promise<TasksProject[]>;
  checks: CheckReader;
};

function passReads(deps: CheckDeps, signal?: AbortSignal, options?: FallbackOptions): Reads {
  let pool: Promise<PoolView | null> | undefined;
  let presets: Promise<TasksPreset[]> | undefined;
  let projects: Promise<TasksProject[]> | undefined;
  return {
    pool: () => (pool ??= readPool(deps.bb)),
    presets: () => (presets ??= deps.tasks.listPresets()),
    projects: () => (projects ??= deps.tasks.listProjects()),
    checks: createCheckReader(deps.bb, {
      signal,
      totalBudgetMs: options?.totalBudgetMs ?? FALLBACK_CHECK_BUDGET_MS,
      healthDeadlineMs: options?.healthDeadlineMs ?? FALLBACK_HEALTH_DEADLINE_MS,
      ...(options?.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    }),
  };
}

const AGY_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "acp-antigravity"]);

function mayHaveHitLimit(thread: ListedThread): boolean {
  return (
    thread.status === "error" ||
    (thread.status === "idle" &&
      !thread.hasPendingInteraction &&
      AGY_PROVIDERS.has(thread.providerId))
  );
}

function isCandidate(
  deps: CheckDeps,
  captain: Captain,
  thread: ListedThread,
  meta: CrewMetadata | null,
): boolean {
  if (!mayHaveHitLimit(thread)) return false;
  if (thread.status !== "error" && deps.store.agyJudgedAt(thread.id) === thread.updatedAt) {
    return false;
  }
  if (
    deps.store.fallback(thread.id) !== null ||
    deps.store.noticeSeenAt(NOTICE.noFallback(thread.id, thread.updatedAt)) !== null
  ) {
    return false;
  }
  const role = deps.store.crewRole(thread.id);
  if (role !== null) return role.captainId === captain.threadId && role.reportDueSince !== null;
  return !deps.store.hasCrewRow(thread.id) && meta !== null && meta.captainId === captain.threadId;
}

type Verdict = { kind: "fallback" | "no" | "wait"; turnSeq: number | null };

const verdict = (kind: Verdict["kind"], turnSeq: number | null = null): Verdict => ({
  kind,
  turnSeq,
});

async function judge(
  deps: CheckDeps,
  member: CrewThread,
  now: number,
  signal?: AbortSignal,
): Promise<Verdict> {
  const due =
    member.crewRole?.reportDueSince ?? (member.meta === null ? null : member.thread.createdAt);
  if (due === null) return verdict("no");
  if (member.rows[0] !== undefined && reportedSince(member, due)) return verdict("no");
  // Never poison an unattached thread with `noFallback`: wait for reconcile when metadata is absent.
  if (member.rows[0] === undefined && member.meta === null) return verdict("wait");
  if (member.thread.status !== "error") return judgeAgyTurn(deps, member.thread.id, signal);
  const [event] = await sdkTimeout(
    (sig) =>
      deps.bb.sdk.threads.events.list({
        threadId: member.thread.id,
        types: ["provider/error"],
        order: "desc",
        limit: "1",
        signal: sig,
      }),
    signal,
  );
  if (event === undefined || !isRateLimit(event.data)) return verdict("no");
  const decision = await sdkTimeout(() => readRetryDecision(deps.bb, member.thread.id), signal);
  if (decision != null && decision.observedAt >= event.createdAt - DECISION_SLACK_MS) {
    return verdict(decision.decision.kind === "retry" ? "no" : "fallback");
  }
  return verdict(now - event.createdAt >= RETRY_GRACE_MS ? "fallback" : "wait");
}

const QUOTA_TEXT =
  /RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|exhausted your (?:quota|capacity)|out of quota|quota (?:exceeded|reached)|rate.?limit|Too Many Requests/iu;

export function isRateLimit(data: unknown): boolean {
  const error = data as {
    detail?: unknown;
    message?: unknown;
    errorInfo?: { category?: unknown; httpStatusCode?: unknown } | null;
  };
  const info = error.errorInfo ?? null;
  if (info?.category === "rate-limit" || info?.httpStatusCode === 429) return true;
  const text = `${String(error.detail ?? "")} ${String(error.message ?? "")}`;
  if (/No Account Pooler account is currently eligible|\b429\b/u.test(text)) return true;
  return info === null && QUOTA_TEXT.test(text);
}

const AGY_QUOTA_NOTICE = /^⚠ Individual quota reached\./u;

export function endsOnAgyQuotaNotice(text: string): boolean {
  const last = text.split("\n").findLast((line) => line.trim() !== "");
  return last !== undefined && AGY_QUOTA_NOTICE.test(last.trim());
}

async function judgeAgyTurn(
  deps: CheckDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const [turn, item] = await sdkTimeout(
    (sig) =>
      deps.bb.sdk.threads.events.list({
        threadId,
        types: ["turn/completed", "item/completed"],
        order: "desc",
        limit: "2",
        signal: sig,
      }),
    signal,
  );
  const seq = turn?.type === "turn/completed" ? turn.seq : null;
  const completed =
    seq !== null && item?.type === "item/completed"
      ? (item.data as { item?: { type?: unknown; text?: unknown } }).item
      : undefined;
  const quota =
    completed?.type === "agentMessage" &&
    typeof completed.text === "string" &&
    endsOnAgyQuotaNotice(completed.text);
  const floor = deps.store.agyFloorSeq(threadId);
  const fresh = seq !== null && (floor === null || seq > floor);
  return verdict(quota && fresh ? "fallback" : "no", seq);
}

type OwnershipCheck = { kind: "ok"; bbProjectId: string } | { kind: "wait" } | { kind: "refused" };

function refuseFallbackOwnership(
  deps: CheckDeps,
  member: CrewThread,
  reason: string,
  now: number,
  signal?: AbortSignal,
): OwnershipCheck {
  deps.bb.log.warn(`fallback for ${member.thread.id} refused: ${reason}`);
  signal?.throwIfAborted();
  deps.store.noticeFirstSeen(NOTICE.noFallback(member.thread.id, member.thread.updatedAt), now);
  return { kind: "refused" };
}

function findCaptainRepo(captain: Captain, taskKey: string) {
  return captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(taskKey));
}

function recordFallbackRow(
  deps: CheckDeps,
  captain: Captain,
  member: CrewThread,
  binding: CandidateBinding,
  taskKey: string,
  now: number,
  heldSeq: number | null,
  target: { toRung: number | null; toLabel: string | null; skipped: string[] },
): void {
  const fromSpec = roleLadder(deps.store, binding.role).rungs[binding.from - 1];
  deps.store.openFallback({
    failedThreadId: member.thread.id,
    captainId: captain.threadId,
    taskId: binding.taskId,
    taskKey,
    role: binding.role,
    fromRung: binding.from,
    fromLabel: fromSpec === undefined ? binding.fromPresetName : rungLabel(fromSpec),
    ...target,
    baseBranch: binding.baseBranch,
    createdAt: now,
    heldSeq,
  });
}

async function ownedBbProjectId(
  deps: CheckDeps,
  captain: Captain,
  member: CrewThread,
  task: { key: string; projectId?: string },
  reads: Reads,
  now: number,
  signal?: AbortSignal,
): Promise<OwnershipCheck> {
  const repo = findCaptainRepo(captain, task.key);
  if (repo === undefined) {
    return refuseFallbackOwnership(
      deps,
      member,
      `${task.key} is not in this Captain's repos`,
      now,
      signal,
    );
  }
  const projects = await reads.projects().catch((error: unknown) => {
    if (signal?.aborted) throw error;
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: Tasks projects not read (${(error as Error).message})`,
    );
    return null;
  });
  if (projects === null) return { kind: "wait" };
  const check = checkOwnedProject(repo, task, projects);
  if (!check.ok) {
    return refuseFallbackOwnership(deps, member, check.reason, now, signal);
  }
  return { kind: "ok", bbProjectId: check.linkedBbProjectId };
}

type CandidateBinding = {
  role: LadderRole;
  taskId: string;
  taskKey: string;
  projectId: string | undefined;
  from: number;
  baseBranch: string | null;
  fromPresetName: string;
};

function candidateBinding(member: CrewThread): CandidateBinding | null {
  const role = member.crewRole?.role ?? member.meta?.role ?? null;
  if (role === null) return null;
  const row = member.rows[0];
  const taskId = row?.task.id ?? member.meta?.taskId;
  const taskKey = row?.task.key ?? member.meta?.taskKey;
  if (taskId === undefined || taskKey === undefined) return null;
  // Never let untrusted pluginMetadata override spawn-written crew_roles fields.
  const fallbackRung = row === undefined ? 1 : rungOfPresetName(row.presetName);
  const from =
    member.crewRole !== null
      ? (member.crewRole.rung ?? fallbackRung)
      : (member.meta?.rung ?? fallbackRung);
  const baseBranch =
    member.crewRole !== null ? member.crewRole.baseBranch : (member.meta?.baseBranch ?? null);
  return {
    role,
    taskId,
    taskKey,
    projectId: row?.task.projectId,
    from,
    baseBranch,
    fromPresetName: row?.presetName ?? rungPresetName(role, from),
  };
}

async function resolveUnattachedTask(
  deps: CheckDeps,
  captain: Captain,
  member: CrewThread,
  binding: CandidateBinding,
  now: number,
  heldSeq: number | null,
  signal?: AbortSignal,
): Promise<{ kind: "ok"; taskKey: string; projectId: string | undefined } | { kind: "stop" }> {
  if (findCaptainRepo(captain, binding.taskKey) === undefined) {
    refuseFallbackOwnership(
      deps,
      member,
      `${binding.taskKey} is not in this Captain's repos`,
      now,
      signal,
    );
    return { kind: "stop" };
  }
  let task: TasksTask | null;
  try {
    task = await deps.tasks.getTask(binding.taskId);
  } catch (error) {
    if (signal?.aborted) throw error;
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: task not read (${(error as Error).message})`,
    );
    return { kind: "stop" };
  }
  signal?.throwIfAborted();
  if (task === null) {
    recordFallbackRow(deps, captain, member, binding, binding.taskKey, now, heldSeq, {
      toRung: null,
      toLabel: null,
      skipped: ["task not found"],
    });
    return { kind: "stop" };
  }
  // Use the tracker's authoritative task key and project, not untrusted metadata.
  return { kind: "ok", taskKey: task.key, projectId: task.projectId };
}

/**
 * Record the failed thread's fallback: the next eligible rung, or none. When
 * a candidate rung's check cannot be read, nothing is recorded: the thread
 * stays a candidate and the next pass picks again, so an unread check never
 * pins the fallback to a rung bb would refuse. Rungs at or before `from`, and
 * past the one picked, are never read. `heldSeq`, set for an idle agy quota
 * turn, holds the thread as failed until it runs again.
 */
async function open(
  deps: CheckDeps,
  captain: Captain,
  member: CrewThread,
  reads: Reads,
  now: number,
  heldSeq: number | null,
  signal?: AbortSignal,
): Promise<void> {
  const binding = candidateBinding(member);
  if (binding === null) return;
  let taskKey = binding.taskKey;
  let projectId = binding.projectId;
  if (member.rows[0] === undefined) {
    const resolved = await resolveUnattachedTask(
      deps,
      captain,
      member,
      binding,
      now,
      heldSeq,
      signal,
    );
    if (resolved.kind !== "ok") return;
    taskKey = resolved.taskKey;
    projectId = resolved.projectId;
  }
  const ownership = await ownedBbProjectId(
    deps,
    captain,
    member,
    { key: taskKey, projectId },
    reads,
    now,
    signal,
  );
  if (ownership.kind !== "ok") return;
  const { role, from } = binding;
  const ladder = roleLadder(deps.store, role).rungs;
  const presets = await reads.presets().catch(() => null);
  // Only rungs after `from` are read, in order, until one can start.
  const choice = await pickRung(ladder, await reads.pool(), now, {
    after: from,
    waitOnUnread: true,
    check: (rung, spec) =>
      reads.checks.rungCheck({
        role,
        rung,
        providerId: spec.providerId,
        presets,
        bbProjectId: ownership.bbProjectId,
        rungPresetName: (n) => rungPresetName(role, n),
      }),
  });
  if (choice.rung === null && choice.waiting) {
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: a candidate rung's checks were not read`,
    );
    return;
  }
  signal?.throwIfAborted();
  recordFallbackRow(deps, captain, member, binding, taskKey, now, heldSeq, {
    toRung: choice.rung,
    toLabel: choice.rung === null ? null : rungLabel(choice.spec),
    skipped: choice.skipped,
  });
}

function findExistingFallbackRestart(
  deps: CheckDeps,
  captainId: string,
  crew: readonly CrewThread[],
  fallback: Fallback,
  role: LadderRole,
): CrewThread | undefined {
  // 1. Exact restart thread stamped with `restarts === fallback.failedThreadId` (live or errored before attach).
  const exact = crew.find(
    (member) =>
      member.thread.id !== fallback.failedThreadId &&
      member.meta?.captainId === captainId &&
      member.meta.restarts === fallback.failedThreadId &&
      member.meta.taskId === fallback.taskId &&
      member.meta.role === role,
  );
  if (exact !== undefined) return exact;

  // 2. A newer live thread started after the failure (e.g. Captain manually dispatched `--again`),
  // never an older abandoned thread from before the failed thread ran.
  const failedMember = crew.find((member) => member.thread.id === fallback.failedThreadId);
  const isAfterFailure = (member: CrewThread): boolean => {
    if (failedMember === undefined) return true;
    if (member.thread.createdAt < failedMember.thread.updatedAt) return false;
    return (
      member.thread.createdAt > failedMember.thread.createdAt ||
      member.meta?.rung === fallback.toRung
    );
  };
  const attached = crewOnTask(crew, fallback.taskKey, role).find(
    (member) => member.thread.id !== fallback.failedThreadId && isAfterFailure(member),
  );
  if (attached !== undefined) return attached;
  return crew.find(
    (member) =>
      member.thread.id !== fallback.failedThreadId &&
      member.thread.status !== "error" &&
      isNeverAttachedCrew(deps, captainId, member.thread.id, member.meta) &&
      member.meta?.taskId === fallback.taskId &&
      member.meta.role === role &&
      isAfterFailure(member),
  );
}

async function reconcileExistingRestart(
  deps: CheckDeps,
  captain: Captain,
  existing: CrewThread,
  reads: Reads,
  signal?: AbortSignal,
): Promise<string> {
  if (existing.meta === null) {
    const pushNote = await applyPushLevel(deps.bb, existing.thread.id, signal);
    if (pushNote !== null) deps.bb.log.info(pushNote);
    return existing.thread.id;
  }
  if (isNeverAttachedCrew(deps, captain.threadId, existing.thread.id, existing.meta)) {
    const notes = await reconcileCrewMember(deps, captain, existing, {
      listProjects: reads.projects,
      signal,
    });
    for (const note of notes) deps.bb.log.info(note);
  }
  return existing.thread.id;
}

async function restartOrRetryFallback(
  deps: CheckDeps,
  captain: Captain,
  fallback: Fallback,
  role: LadderRole,
  passCrew: readonly CrewThread[] | null,
  reads: Reads,
  signal?: AbortSignal,
): Promise<string> {
  if (findCaptainRepo(captain, fallback.taskKey) === undefined) {
    throw new Error(`${fallback.taskKey} is not in this Captain's repos`);
  }
  const crew = passCrew ?? (await readCrew(deps, captain.threadId, signal));
  const existing = findExistingFallbackRestart(deps, captain.threadId, crew, fallback, role);
  if (existing !== undefined) {
    return reconcileExistingRestart(deps, captain, existing, reads, signal);
  }
  const toRung = fallback.toRung;
  if (toRung === null) throw new Error("fallback without a target rung");
  const spec = roleLadder(deps.store, role).rungs[toRung - 1];
  if (spec === undefined) throw new Error(`${role} has no rung ${toRung} now`);
  const defaults = resolveRoleDefaults(role, await reads.presets(), rungPresetName(role, toRung));
  signal?.throwIfAborted();
  const started = await spawnCrew(deps, captain, {
    taskId: fallback.taskId,
    taskKey: fallback.taskKey,
    role,
    rung: toRung,
    spec,
    defaults,
    baseBranch: fallback.baseBranch ?? undefined,
    known: new Set(crew.map((member) => member.thread.id)),
    restarts: fallback.failedThreadId,
    cache: reads.checks,
    listProjects: reads.projects,
    signal,
  });
  for (const note of started.notes) deps.bb.log.info(note);
  return started.threadId;
}

/**
 * One step closer to the wake: start the new thread (or reconcile one already
 * created by an earlier pass), then archive the failed one.
 */
async function advance(
  deps: CheckDeps,
  captain: Captain,
  fallback: Fallback,
  passCrew: readonly CrewThread[] | null,
  reads: Reads,
  signal?: AbortSignal,
): Promise<void> {
  if (fallback.toRung === null) return;
  const role = fallback.role as LadderRole;
  try {
    if (fallback.newThreadId === null) {
      const threadId = await restartOrRetryFallback(
        deps,
        captain,
        fallback,
        role,
        passCrew,
        reads,
        signal,
      );
      signal?.throwIfAborted();
      deps.store.setFallbackThread(fallback.failedThreadId, threadId);
    }
    if (!fallback.archived) {
      await sdkTimeout(
        (sig) => deps.bb.sdk.threads.archive({ threadId: fallback.failedThreadId, signal: sig }),
        signal,
      );
      signal?.throwIfAborted();
      deps.store.setFallbackArchived(fallback.failedThreadId);
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error instanceof SpawnError && error.code === "task_not_found") {
      deps.store.closeFallbackBlocked(fallback.failedThreadId, "task not found");
      return;
    }
    // Tasks or bb paused this fallback; keep what is done so earlier claimed wakes still send.
    deps.bb.log.warn(
      `fallback for ${fallback.failedThreadId} paused, next pass retries: ${(error as Error).message}`,
    );
  }
}

/** The Captain's wake line once the fallback is done, or null while it is not. */
function wakeLine(deps: CheckDeps, fallback: Fallback): string | null {
  const vars = {
    task: fallback.taskKey,
    role: ROLE_SPECS[fallback.role].label,
    failed: fallback.failedThreadId,
    from: fallback.fromRung,
    fromLabel: fallback.fromLabel,
    skipped: fallback.skipped.length === 0 ? "" : ` Skipped ${fallback.skipped.join("; ")}.`,
  };
  if (fallback.toRung === null) return deps.files.read("fallback-blocked", vars);
  if (fallback.newThreadId === null || !fallback.archived) return null;
  return deps.files.read("fallback-restarted", {
    ...vars,
    to: fallback.toRung,
    toLabel: fallback.toLabel ?? "",
    thread: fallback.newThreadId,
  });
}
