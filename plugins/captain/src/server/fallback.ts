import { recoverReviewer } from "./rounds.ts";
import { roleSources } from "./role-settings.ts";
import { rungLabel, type LadderRole } from "../contract/ladder.ts";
import type { CheckDeps } from "./check.ts";
import {
  crewOnTask,
  findCaptainRepo,
  joinCrew,
  memoOnce,
  readCrew,
  steer,
  type CrewMetadata,
  type CrewThread,
  type ListedThread,
} from "./crew.ts";
import { errorMessage, withDeadline } from "./deadline.ts";
import {
  pickRung,
  readPool,
  readRetryDecision,
  roleLadder,
  rungOfPresetName,
  rungPresetName,
} from "./ladder.ts";
import type { Captain } from "./registry.ts";
import { resolveRoleDefaults, ROLE_SPECS } from "./roles.ts";
import {
  createCheckReader,
  FALLBACK_CHECK_BUDGET_MS,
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
import { isStopped } from "./stopped.ts";
import { NOTICE, type Fallback } from "./store.ts";
import type { CrewRow } from "./issues.ts";
import { tasksFor, type TasksTask } from "./tasks-client.ts";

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
export const hasFallbackCandidates = (
  deps: CheckDeps,
  captain: Captain,
  threads: readonly ListedThread[],
  metaByThread: ReadonlyMap<string, CrewMetadata>,
): boolean =>
  deps.store.openFallbacks(captain.threadId).length > 0 ||
  threads.some((thread) => isCandidate(deps, captain, thread, metaByThread.get(thread.id) ?? null));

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
  const failed = new Set(
    threads.filter((thread) =>
      isCandidate(deps, captain, thread, metaByThread.get(thread.id) ?? null),
    ),
  );
  if (failed.size === 0 && deps.store.openFallbacks(captain.threadId).length === 0) return;

  const rows =
    sharedRows ??
    (await deps.issues.read(
      threads.map((thread) => thread.id),
      undefined,
      signal,
      captain.threadId,
    ));
  signal?.throwIfAborted();
  const crew = joinCrew(deps, threads, rows, metaByThread);
  const pass = { deps, captain, reads: passReads(deps, signal, options), now, signal };
  for (const member of crew.filter((entry) => failed.has(entry.thread))) {
    signal?.throwIfAborted();
    const verdict = await judge(deps, member, now, signal);
    if (verdict.kind === "wait") continue;
    if (verdict.kind === "no") {
      signal?.throwIfAborted();
      if (member.thread.status === "error")
        deps.store.noticeFirstSeen(
          NOTICE.noFallback(member.thread.id, member.thread.updatedAt),
          now,
        );
      else deps.store.setAgyJudgedAt(member.thread.id, member.thread.updatedAt);
      continue;
    }
    await open(pass, member, verdict.turnSeq);
  }

  signal?.throwIfAborted();
  const lines = await advanceOpenFallbacks(pass, crew);
  if (lines.length > 0) await sendFallbackWakes(pass, lines);
  signal?.throwIfAborted();
}

type FallbackPass = {
  deps: CheckDeps;
  captain: Captain;
  reads: ReturnType<typeof passReads>;
  now: number;
  signal?: AbortSignal;
};
type WakeEntry = { key: string; failedThreadId: string; line: string };

function releaseClaimedNotices(deps: CheckDeps, lines: readonly WakeEntry[], now: number): void {
  for (const entry of lines)
    try {
      deps.store.releaseNotice(entry.key, now);
    } catch {
      // The plugin database may already be closed when a reload aborts the pass.
    }
}

async function advanceOpenFallbacks(
  pass: FallbackPass,
  passCrew: readonly CrewThread[],
): Promise<WakeEntry[]> {
  const { deps, captain, now, signal } = pass;
  const lines: WakeEntry[] = [];
  try {
    for (const fallback of deps.store.openFallbacks(captain.threadId)) {
      signal?.throwIfAborted();
      await deps.taskGuard(deps.store.native ? fallback.taskId : fallback.taskKey, (waited) =>
        advance(pass, fallback, waited ? null : passCrew),
      );
      signal?.throwIfAborted();
      const after = deps.store.fallback(fallback.failedThreadId);
      const line = after === null ? null : wakeLine(deps, after);
      const key = NOTICE.fallbackWake(fallback.failedThreadId);
      // Claimed first, so a pass that overlaps one past its deadline sends no second line.
      if (line !== null && deps.store.claimNotice(key, now))
        lines.push({ key, failedThreadId: fallback.failedThreadId, line });
      signal?.throwIfAborted();
    }
    return lines;
  } catch (error) {
    if (signal?.aborted) releaseClaimedNotices(deps, lines, now);
    throw error;
  }
}

async function sendFallbackWakes(pass: FallbackPass, lines: readonly WakeEntry[]): Promise<void> {
  const { deps, captain, now, signal } = pass;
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
    deps.bb.log.warn(`fallback wake for ${captain.threadId} not sent: ${errorMessage(error)}`);
  }
}

/** What one pass reads at most once, on first need, for every fallback it opens or advances. */
const passReads = (deps: CheckDeps, signal?: AbortSignal, options?: FallbackOptions) => ({
  pool: memoOnce(() => readPool(deps.bb)),
  /** Role settings, including v1 presets before import. */
  presets: memoOnce(() => roleSources(deps)),
  /** Tasks' projects; rejects when Tasks does not answer. */
  projects: memoOnce(() => deps.tasks.listProjects()),
  /** Machines, projects and provider lists, shared by every failed thread in the pass. */
  checks: createCheckReader(deps.bb, {
    signal,
    totalBudgetMs: options?.totalBudgetMs ?? FALLBACK_CHECK_BUDGET_MS,
    healthDeadlineMs: options?.healthDeadlineMs ?? FALLBACK_HEALTH_DEADLINE_MS,
    deadlineMs: options?.deadlineMs,
  }),
});

/**
 * Providers that run the Antigravity CLI (`agy`). When its account quota is
 * spent, agy ends the turn normally with its notice as the last assistant
 * text: bb records no `provider/error` and leaves the thread idle. Observed on
 * `antigravity`, the first-class provider. `acp-antigravity` is an assumption:
 * the same agy over ACP, never seen hitting its quota, and it may report a
 * JSON-RPC error instead, which reaches the errored-thread path.
 */
const AGY_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "acp-antigravity"]);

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
  const errored = thread.status === "error";
  if (
    !errored &&
    (thread.status !== "idle" ||
      thread.stopped !== false ||
      thread.hasPendingInteraction ||
      !AGY_PROVIDERS.has(thread.providerId) ||
      deps.store.agyJudgedAt(thread.id) === thread.updatedAt)
  )
    return false;
  if (
    deps.store.fallback(thread.id) !== null ||
    deps.store.noticeSeenAt(NOTICE.noFallback(thread.id, thread.updatedAt)) !== null
  )
    return false;
  const role = deps.store.crewRole(thread.id);
  if (role !== null) return role.captainId === captain.threadId && role.reportDueSince !== null;
  return !deps.store.hasCrewRow(thread.id) && meta !== null && meta.captainId === captain.threadId;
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

const listLatestEvents = (
  deps: CheckDeps,
  threadId: string,
  types: Parameters<CheckDeps["bb"]["sdk"]["threads"]["events"]["list"]>[0]["types"],
  limit: string,
  signal?: AbortSignal,
) =>
  withDeadline(
    (sig) =>
      deps.bb.sdk.threads.events.list({ threadId, types, order: "desc", limit, signal: sig }),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  );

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
  if (due === null || (member.rows[0] !== undefined && reportedSince(member, due)))
    return verdict("no");
  // Never poison an unattached thread with `noFallback`: wait for reconcile when metadata is absent.
  if (member.rows[0] === undefined && member.meta === null) return verdict("wait");
  // No failed request, so nothing for provider-retry to decide: an agy quota turn falls back now.
  if (member.thread.status !== "error") return judgeAgyTurn(deps, member.thread.id, signal);
  const [event] = await listLatestEvents(deps, member.thread.id, ["provider/error"], "1", signal);
  if (event === undefined || !isRateLimit(event.data)) return verdict("no");
  const decision = await withDeadline(
    () => readRetryDecision(deps.bb, member.thread.id),
    SPAWN_SDK_DEADLINE_MS,
    signal,
  );
  if (decision && decision.observedAt >= event.createdAt - DECISION_SLACK_MS)
    // A queued retry is bb's to run; if it fails again the thread updates and is judged anew.
    return verdict(decision.decision.kind === "retry" ? "no" : "fallback");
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
  const last = text
    .split("\n")
    .map((line) => line.trim())
    .findLast(Boolean);
  return last !== undefined && AGY_QUOTA_NOTICE.test(last);
}

/**
 * An idle agy thread's verdict: `fallback` when its last `turn/completed`
 * ended on agy's quota notice as its final item (read newest first, with no
 * other turn's end between them) and no closed fallback already answered it.
 */
async function judgeAgyTurn(
  deps: CheckDeps,
  threadId: string,
  signal?: AbortSignal,
): Promise<Verdict> {
  const [turn, item] = await listLatestEvents(
    deps,
    threadId,
    ["turn/completed", "item/completed"],
    "2",
    signal,
  );
  if (turn?.type !== "turn/completed") return verdict("no");
  // An interrupted or empty last turn has no item: the second event read is the turn before's end.
  if (item?.type !== "item/completed") return verdict("no", turn.seq);
  const completed = (item.data as { item?: { type?: unknown; text?: unknown } }).item;
  const quota =
    completed?.type === "agentMessage" &&
    typeof completed.text === "string" &&
    endsOnAgyQuotaNotice(completed.text);
  const floor = deps.store.agyFloorSeq(threadId);
  // A turn a closed fallback already answered is never judged again.
  return verdict(quota && (floor === null || turn.seq > floor) ? "fallback" : "no", turn.seq);
}

type OwnershipCheck = { kind: "ok" } | { kind: "wait" } | { kind: "refused" };

function refuseFallbackOwnership(
  { deps, now, signal }: FallbackPass,
  member: CrewThread,
  reason: string,
): OwnershipCheck {
  deps.bb.log.warn(`fallback for ${member.thread.id} refused: ${reason}`);
  signal?.throwIfAborted();
  deps.store.noticeFirstSeen(NOTICE.noFallback(member.thread.id, member.thread.updatedAt), now);
  return { kind: "refused" };
}

function recordFallbackRow(
  { deps, captain, now }: FallbackPass,
  member: CrewThread,
  binding: CandidateBinding,
  taskKey: string,
  heldSeq: number | null,
  target: { toRung: number | null; toLabel: string | null; skipped: string[] },
): void {
  const fromSpec = roleLadder(deps.store, binding.role).rungs[binding.from - 1];
  deps.store.openFallback({
    bbProjectId: member.thread.projectId,
    failedThreadId: member.thread.id,
    captainId: captain.threadId,
    taskId: binding.taskId,
    taskKey,
    role: binding.role,
    fromRung: binding.from,
    fromLabel: fromSpec ? rungLabel(fromSpec) : binding.fromPresetName,
    ...target,
    baseBranch: binding.baseBranch,
    createdAt: now,
    heldSeq,
  });
}

async function checkTrackerOwnership(
  pass: FallbackPass,
  member: CrewThread,
  task: { key: string; projectId?: string },
): Promise<OwnershipCheck> {
  const { deps, captain, reads, signal } = pass;
  const repo = findCaptainRepo(captain, task.key, task.projectId);
  if (!repo)
    return refuseFallbackOwnership(pass, member, `${task.key} is not in this Captain's repos`);
  const projects = await reads.projects().catch((error: unknown) => {
    if (signal?.aborted) throw error;
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: Tasks projects not read (${errorMessage(error)})`,
    );
    return null;
  });
  if (!projects) return { kind: "wait" };
  const check = checkOwnedProject(repo, task, projects);
  return check.ok ? { kind: "ok" } : refuseFallbackOwnership(pass, member, check.reason);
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

function candidateBinding(member: CrewThread, native: boolean): CandidateBinding | null {
  const role = member.crewRole?.role ?? member.meta?.role ?? null;
  if (role === null) return null;
  const row = native ? undefined : member.rows[0];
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
  pass: FallbackPass,
  member: CrewThread,
  binding: CandidateBinding,
  heldSeq: number | null,
): Promise<{ kind: "ok"; taskKey: string; projectId: string | undefined } | { kind: "stop" }> {
  const { deps, captain, signal } = pass;
  const repo = deps.store.native ? undefined : findCaptainRepo(captain, binding.taskKey);
  if (!deps.store.native && repo === undefined) {
    refuseFallbackOwnership(pass, member, `${binding.taskKey} is not in this Captain's repos`);
    return { kind: "stop" };
  }
  let task: TasksTask | null;
  try {
    task = await tasksFor(deps.tasks, captain.threadId, repo?.bbProjectId).getTask(binding.taskId);
  } catch (error) {
    if (signal?.aborted) throw error;
    deps.bb.log.warn(
      `fallback for ${member.thread.id} waits for the next pass: task not read (${errorMessage(error)})`,
    );
    return { kind: "stop" };
  }
  signal?.throwIfAborted();
  if (task === null) {
    recordFallbackRow(pass, member, binding, binding.taskKey, heldSeq, {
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
async function open(pass: FallbackPass, member: CrewThread, heldSeq: number | null): Promise<void> {
  const { deps, reads, now, signal } = pass;
  const binding = candidateBinding(member, deps.store.native);
  if (binding === null) return;
  if (!pass.captain.repos.some((r) => r.bbProjectId === member.thread.projectId)) {
    refuseFallbackOwnership(
      pass,
      member,
      "Unregistered checkout project " + member.thread.projectId,
    );
    return;
  }
  let { taskKey, projectId } = binding;
  if (deps.store.native || member.rows[0] === undefined) {
    const resolved = await resolveUnattachedTask(pass, member, binding, heldSeq);
    if (resolved.kind !== "ok") return;
    ({ taskKey, projectId } = resolved);
  }
  const ownership = await checkTrackerOwnership(pass, member, { key: taskKey, projectId });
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
        bbProjectId: member.thread.projectId,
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
  recordFallbackRow(pass, member, binding, taskKey, heldSeq, {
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
  return (
    crewOnTask(crew, { id: fallback.taskId }, role).find(
      (member) => member.thread.id !== fallback.failedThreadId && isAfterFailure(member),
    ) ??
    crew.find(
      (member) =>
        member.thread.id !== fallback.failedThreadId &&
        member.thread.status !== "error" &&
        isNeverAttachedCrew(deps, captainId, member.thread.id, member.meta) &&
        member.meta?.taskId === fallback.taskId &&
        member.meta.role === role &&
        isAfterFailure(member),
    )
  );
}

async function fallbackTask({ deps, captain }: FallbackPass, fallback: Fallback) {
  const nativeTask = deps.store.native
    ? await deps.tasks.forCaptain?.(captain.threadId).getTask(fallback.taskId)
    : undefined;
  if (deps.store.native && !nativeTask) throw new Error("Missing native fallback issue");
  if (findCaptainRepo(captain, fallback.taskKey, nativeTask?.projectId) === undefined)
    throw new Error(`${fallback.taskKey} is not in this Captain's repos`);
  if (
    fallback.bbProjectId != null &&
    !captain.repos.some((r) => r.bbProjectId === fallback.bbProjectId)
  )
    throw new Error("Unregistered fallback project " + fallback.bbProjectId);
  return nativeTask;
}
async function fallbackRung({ deps, reads }: FallbackPass, fallback: Fallback, role: LadderRole) {
  const toRung = fallback.toRung;
  if (toRung === null) throw new Error("fallback without a target rung");
  const spec = roleLadder(deps.store, role).rungs[toRung - 1];
  if (spec === undefined) throw new Error(`${role} has no rung ${toRung} now`);
  const presets = await reads.presets();
  if (fallback.bbProjectId != null) {
    const check = await reads.checks.rungCheck({
      role,
      rung: toRung,
      providerId: spec.providerId,
      presets,
      bbProjectId: fallback.bbProjectId,
      rungPresetName: (n) => rungPresetName(role, n),
    });
    if (check.unread || check.refusal)
      throw new Error(check.refusal?.reason ?? "Cannot check fallback project");
  }
  const defaults = resolveRoleDefaults(role, presets, rungPresetName(role, toRung));
  return { spec, defaults, toRung };
}

async function restartOrRetryFallback(
  pass: FallbackPass,
  fallback: Fallback,
  role: LadderRole,
  passCrew: readonly CrewThread[] | null,
): Promise<string | null> {
  const { deps, captain, reads, signal } = pass;
  const nativeTask = await fallbackTask(pass, fallback);
  const crew = passCrew ?? (await readCrew(deps, captain.threadId, signal));
  const failed = crew.find((member) => member.thread.id === fallback.failedThreadId);
  const stopped = failed
    ? (failed.thread.stopped ?? (await isStopped(deps.bb, failed.thread)))
    : false;
  if (stopped === undefined) throw new Error("not known whether the user stopped it");
  if (stopped) {
    // The user ran it again and stopped it: it is theirs, and a later rate limit is judged anew.
    deps.store.dropFallback(fallback.failedThreadId);
    return null;
  }
  const existing = findExistingFallbackRestart(deps, captain.threadId, crew, fallback, role);
  if (
    fallback.bbProjectId != null &&
    existing &&
    existing.thread.projectId !== fallback.bbProjectId
  )
    throw new Error("Replacement checkout does not match failed thread");
  if (existing !== undefined) {
    const notes =
      existing.meta === null
        ? [await applyPushLevel(deps.bb, existing.thread.id, signal)].filter(
            (n): n is string => n !== null,
          )
        : isNeverAttachedCrew(deps, captain.threadId, existing.thread.id, existing.meta)
          ? await reconcileCrewMember(deps, captain, existing, {
              listProjects: reads.projects,
              signal,
            })
          : [];
    for (const note of notes) deps.bb.log.info(note);
    if (role === "review")
      recoverReviewer(
        deps,
        captain.threadId,
        fallback.taskId,
        fallback.failedThreadId,
        existing.thread.id,
      );
    return existing.thread.id;
  }
  const { spec, defaults, toRung } = await fallbackRung(pass, fallback, role);
  signal?.throwIfAborted();
  const started = await spawnCrew(deps, captain, {
    bbProjectId: fallback.bbProjectId ?? undefined,
    taskId: fallback.taskId,
    taskKey: nativeTask?.key ?? fallback.taskKey,
    ...(nativeTask ? { task: nativeTask } : {}),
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
  pass: FallbackPass,
  fallback: Fallback,
  passCrew: readonly CrewThread[] | null,
): Promise<void> {
  const { deps, signal } = pass;
  if (fallback.toRung === null) return;
  const role = fallback.role as LadderRole;
  try {
    if (fallback.newThreadId === null) {
      const threadId = await restartOrRetryFallback(pass, fallback, role, passCrew);
      signal?.throwIfAborted();
      if (threadId === null) return;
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
      `fallback for ${fallback.failedThreadId} paused, next pass retries: ${errorMessage(error)}`,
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
