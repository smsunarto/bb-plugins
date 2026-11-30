import { LADDER_ROLES, rungLabel, type LadderRole } from "../contract/ladder.ts";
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
import type { TasksPreset } from "./tasks-client.ts";
import type { TrackerProject, TrackerTask } from "./tracker.ts";

/**
 * The rate-limit fallback, one step of the background check. A crew thread
 * that hit a provider rate limit before it reported is restarted on the next
 * eligible rung of its role's ladder: a new thread on the same task and role,
 * so the same brief, then the old one archived, then one wake line. A hit is
 * either an errored thread whose `provider/error` is a rate limit, or an idle
 * agy thread whose last turn ended on agy's quota notice, which bb records as
 * a normal turn. Each such thread gets one `fallbacks` row, and every pass
 * advances the open rows from what they record, so a pass cut off at its
 * deadline is finished by the next. Rungs only climb, so it cannot loop: after
 * the last rung the Captain is woken as blocked and nothing restarts. An idle
 * agy thread kept that way stays held as failed until it runs again.
 */

/**
 * With no answer from bb's provider-retry on the failed request, wait this
 * long after the error before restarting: provider-retry decides within
 * seconds, and a retry it queues must not race a restart.
 */
export const RETRY_GRACE_MS = 2 * 60_000;
/** A provider-retry decision observed this long before the error event still belongs to it. */
const DECISION_SLACK_MS = 5_000;

/** Per-probe cap during a background fallback pass; `FALLBACK_CHECK_BUDGET_MS` caps the pass total. */
export const FALLBACK_HEALTH_DEADLINE_MS = 3_000;

export type FallbackOptions = Pick<
  CheckReaderOptions,
  "deadlineMs" | "healthDeadlineMs" | "totalBudgetMs"
> & {
  /** Per-read cap of a fallback hold check; `HOLD_READ_DEADLINE_MS` by default. */
  holdReadDeadlineMs?: number;
  /** Cap on all of a pass's hold checks; `HOLD_READS_BUDGET_MS` by default. */
  holdReadsBudgetMs?: number;
};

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
    await withDeadline(
      () => steer(deps.bb, captain.threadId, lines.map((entry) => entry.line).join("\n"), null),
      SPAWN_SDK_DEADLINE_MS,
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

/** What one pass reads at most once, on first need, for every fallback it opens or advances. */
type Reads = {
  pool: () => Promise<PoolView | null>;
  /** Tasks' presets; rejects when Tasks does not answer. */
  presets: () => Promise<TasksPreset[]>;
  /** Tasks' projects; rejects when Tasks does not answer. */
  projects: () => Promise<TrackerProject[]>;
  /** Machines, projects and provider lists, shared by every failed thread in the pass. */
  checks: CheckReader;
};

function passReads(deps: CheckDeps, signal?: AbortSignal, options?: FallbackOptions): Reads {
  let pool: Promise<PoolView | null> | undefined;
  let presets: Promise<TasksPreset[]> | undefined;
  let projects: Promise<TrackerProject[]> | undefined;
  return {
    pool: () => (pool ??= readPool(deps.bb)),
    presets: () => (presets ??= deps.tasks.listPresets()),
    projects: () => (projects ??= deps.tracker.listProjects()),
    checks: createCheckReader(deps.bb, {
      signal,
      totalBudgetMs: options?.totalBudgetMs ?? FALLBACK_CHECK_BUDGET_MS,
      healthDeadlineMs: options?.healthDeadlineMs ?? FALLBACK_HEALTH_DEADLINE_MS,
      ...(options?.deadlineMs === undefined ? {} : { deadlineMs: options.deadlineMs }),
    }),
  };
}

/**
 * Providers that run the Antigravity CLI (`agy`). When its account quota is
 * spent, agy ends the turn normally with its notice as the last assistant
 * text: bb records no `provider/error` and leaves the thread idle. Observed on
 * `antigravity`, the first-class provider. `acp-antigravity` is an assumption:
 * the same agy over ACP, never seen hitting its quota, and it may report a
 * JSON-RPC error instead, which reaches the errored-thread path.
 */
const AGY_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "acp-antigravity"]);

/** A thread that ended in a failure fallback may answer: an error, or an idle agy thread. */
function mayHaveHitLimit(thread: ListedThread): boolean {
  if (thread.status === "error") return true;
  return (
    thread.status === "idle" &&
    !thread.hasPendingInteraction &&
    AGY_PROVIDERS.has(thread.providerId)
  );
}

/**
 * A crew thread of a laddered role that owes a report and may have hit a
 * rate limit, not judged yet: an errored thread once per `updatedAt`, an idle
 * agy thread again only after its `updatedAt` moved.
 */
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
  if (role !== null) {
    return (
      role.captainId === captain.threadId &&
      (LADDER_ROLES as readonly string[]).includes(role.role) &&
      role.reportDueSince !== null
    );
  }
  if (deps.store.hasCrewRow(thread.id) || meta === null || meta.captainId !== captain.threadId) {
    return false;
  }
  return (LADDER_ROLES as readonly string[]).includes(meta.role);
}

/**
 * `turnSeq` is the idle agy thread's last `turn/completed` seq, read for its
 * verdict: the turn a fallback holds. Null for an errored thread or when no
 * turn was read.
 */
type Verdict = { kind: "fallback" | "no" | "wait"; turnSeq: number | null };

const verdict = (kind: Verdict["kind"], turnSeq: number | null = null): Verdict => ({
  kind,
  turnSeq,
});

/**
 * `fallback` for a rate limit bb will not retry itself, or for an idle agy
 * thread whose last turn ended on agy's quota notice; `no` for anything else,
 * judged once per thread update; `wait` while
 * provider-retry may still decide or while an unattached legacy thread waits
 * for its attach.
 */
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
  // No failed request, so nothing for provider-retry to decide: an agy quota turn falls back now.
  if (member.thread.status !== "error") return judgeAgyTurn(deps, member.thread.id, signal);
  const [event] = await withDeadline(
    (sig) =>
      deps.bb.sdk.threads.events.list({
        threadId: member.thread.id,
        types: ["provider/error"],
        order: "desc",
        limit: "1",
        signal: sig,
      }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  );
  if (event === undefined || !isRateLimit(event.data)) return verdict("no");
  const decision = await withDeadline(
    () => readRetryDecision(deps.bb, member.thread.id),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  );
  if (
    decision !== undefined &&
    decision !== null &&
    decision.observedAt >= event.createdAt - DECISION_SLACK_MS
  ) {
    // A queued retry is bb's to run; if it fails again the thread updates and is judged anew.
    return verdict(decision.decision.kind === "retry" ? "no" : "fallback");
  }
  return verdict(now - event.createdAt >= RETRY_GRACE_MS ? "fallback" : "wait");
}

/**
 * Quota and rate-limit wording an agent puts in its error text. ACP agents
 * such as Antigravity report errors as text only: bb records them as
 * `{ message: "Provider error", detail }` with no `errorInfo`. The phrases are
 * the Antigravity CLI's (`agy`) own quota messages and Google API statuses, not
 * a bare "quota": a crash's detail carries agy's stderr, which logs `/quota`.
 */
const QUOTA_TEXT =
  /RESOURCE_EXHAUSTED|MODEL_CAPACITY_EXHAUSTED|exhausted your (?:quota|capacity)|out of quota|quota (?:exceeded|reached)|rate.?limit|Too Many Requests/iu;

/** A provider error that is a rate limit or an exhausted Account Pooler. */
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
  // A provider that classified its error said what it was; only unclassified text is read for quota.
  return info === null && QUOTA_TEXT.test(text);
}

/**
 * agy's notice when the account's quota is spent, as bb recorded it on
 * 2026-11-28/29 on every Antigravity quota turn: "⚠ Individual quota reached.
 * Please upgrade your subscription to increase your limits. Resets in 3h13m19s."
 */
const AGY_QUOTA_NOTICE = /^⚠ Individual quota reached\./u;

/**
 * Whether an assistant message ends on agy's quota notice. agy appends the
 * notice to whatever the agent streamed in that message, so only the last
 * line counts; the same words quoted inside prose do not.
 */
export function endsOnAgyQuotaNotice(text: string): boolean {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  const last = lines.at(-1);
  return last !== undefined && AGY_QUOTA_NOTICE.test(last.trim());
}

/** An idle agy thread's verdict: `fallback` when its last turn ended on the quota notice. */
async function judgeAgyTurn(
  deps: CheckDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const last = await lastAgyTurn(deps, threadId, signal);
  const floor = deps.store.agyFloorSeq(threadId);
  // A turn a closed fallback already answered is never judged again.
  const fresh = last.seq !== null && (floor === null || last.seq > floor);
  return verdict(last.quota && fresh ? "fallback" : "no", last.seq);
}

/**
 * The thread's last `turn/completed` seq, and whether that turn ended on
 * agy's quota notice as its final item: read newest first, the item must come
 * right before the turn's end, with no other turn's end between them.
 */
async function lastAgyTurn(
  deps: CheckDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<{ seq: number | null; quota: boolean }> {
  const [turn, item] = await withDeadline(
    (sig) =>
      deps.bb.sdk.threads.events.list({
        threadId,
        types: ["turn/completed", "item/completed"],
        order: "desc",
        limit: "2",
        signal: sig,
      }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  );
  if (turn?.type !== "turn/completed") return { seq: null, quota: false };
  const seq = turn.seq;
  // An interrupted or empty last turn has no item: the second event read is the turn before's end.
  if (item?.type !== "item/completed") return { seq, quota: false };
  const completed = (item.data as { item?: { type?: unknown; text?: unknown } }).item;
  const quota =
    completed?.type === "agentMessage" &&
    typeof completed.text === "string" &&
    endsOnAgyQuotaNotice(completed.text);
  return { seq, quota };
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

async function ownedBbProjectId(
  deps: CheckDeps,
  captain: Captain,
  member: CrewThread,
  task: { key: string; projectId?: string },
  reads: Reads,
  now: number,
  signal?: AbortSignal,
): Promise<OwnershipCheck> {
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(task.key));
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
  if (role === null || !(LADDER_ROLES as readonly string[]).includes(role)) return null;
  const ladderRole = role as LadderRole;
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
    role: ladderRole,
    taskId,
    taskKey,
    projectId: row?.task.projectId,
    from,
    baseBranch,
    fromPresetName: row?.presetName ?? rungPresetName(ladderRole, from),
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
  const repo = captain.repos.find((entry) => entry.tasksProjectKey === taskPrefix(binding.taskKey));
  if (repo === undefined) {
    refuseFallbackOwnership(
      deps,
      member,
      `${binding.taskKey} is not in this Captain's repos`,
      now,
      signal,
    );
    return { kind: "stop" };
  }
  let task: TrackerTask | null;
  try {
    task = await deps.tracker.getTask(binding.taskId);
  } catch (error) {
    if (signal?.aborted) throw error;
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: task not read (${(error as Error).message})`,
    );
    return { kind: "stop" };
  }
  signal?.throwIfAborted();
  if (task === null) {
    const ladder = roleLadder(deps.store, binding.role).rungs;
    const fromSpec = ladder[binding.from - 1];
    deps.store.openFallback({
      failedThreadId: member.thread.id,
      captainId: captain.threadId,
      taskId: binding.taskId,
      taskKey: binding.taskKey,
      role: binding.role,
      fromRung: binding.from,
      fromLabel: fromSpec === undefined ? binding.fromPresetName : rungLabel(fromSpec),
      toRung: null,
      toLabel: null,
      baseBranch: binding.baseBranch,
      skipped: ["task not found"],
      createdAt: now,
      heldSeq,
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
  const { role, taskId, from, baseBranch, fromPresetName } = binding;
  const ladder = roleLadder(deps.store, role).rungs;
  const presets = await reads.presets().catch(() => null);
  const fromSpec = ladder[from - 1];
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
  deps.store.openFallback({
    failedThreadId: member.thread.id,
    captainId: captain.threadId,
    taskId,
    taskKey,
    role,
    fromRung: from,
    fromLabel: fromSpec === undefined ? fromPresetName : rungLabel(fromSpec),
    toRung: choice.rung,
    toLabel: choice.rung === null ? null : rungLabel(choice.spec),
    baseBranch,
    skipped: choice.skipped,
    createdAt: now,
    heldSeq,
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
  const repo = captain.repos.find(
    (entry) => entry.tasksProjectKey === taskPrefix(fallback.taskKey),
  );
  if (repo === undefined) {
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
      await withDeadline(
        (sig) => deps.bb.sdk.threads.archive({ threadId: fallback.failedThreadId, signal: sig }),
        SPAWN_SDK_DEADLINE_MS,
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
