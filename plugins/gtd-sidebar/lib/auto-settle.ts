/**
 * Server-side auto-settle rule, bounded background sweep service, and
 * server-side Next Action classification.
 *
 * Only a thread the user has truly left settles: read, idle for the configured
 * days, with nothing asked and no pull request open, and the same for every
 * thread that archives with it. Whatever can't be read keeps the thread. A
 * merged pull request or a 🚀 title settles nothing: that is the user's click.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { asksUser, pullRequestsIn, type PullRequestRef } from "./last-reply.ts";
import { ownsOpenPullRequest } from "./open-pull-requests.ts";
import { stayOpenReason } from "./long-lived.ts";
import { pickNextActionThreadId } from "./inbox.ts";
import type { AutoSettleBehavior } from "./rpc-contract.ts";
import { resolveShelf, type ThreadLifecycleRow } from "./lifecycle.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const BUSY_STATUSES = new Set(["active", "pending", "starting", "stopping"]);
const BUSY_RUNTIME_STATUSES = new Set([
  "active",
  "pending",
  "starting",
  "stopping",
  "provisioning",
  "waiting-for-host",
]);
const SLOPCOP_PLUGIN_ID = "slopcop";

/** Interval between background auto-settle sweeps. */
export const AUTO_SETTLE_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Short startup delay so plugin load does no extra work synchronously. */
export const AUTO_SETTLE_INITIAL_DELAY_MS = 30_000;
/** Bounds per sweep so large accounts or slow plugins never stall the server. */
const MAX_SWEEP_PAGES = 5;
const PAGE_LIMIT = 200;
const MAX_ARCHIVE_PER_SWEEP = 25;
/** Families whose replies and pull requests one sweep reads. */
const MAX_FAMILY_CHECKS_PER_SWEEP = 25;
/**
 * How long a family found with something open is left alone. Days go by before
 * a thread is idle, so a few hours' delay costs nothing, and without it a full
 * list of open threads would use up every sweep's checks.
 */
export const HELD_RECHECK_MS = 6 * 60 * 60_000;
const INTERACTION_READ_BATCH_SIZE = 10;
const BB_READ_TIMEOUT_MS = 5_000;

/** Normalized thread shape read from `threads.sidebarPage` or fallback `threads.list`. */
export interface SweepThread {
  id: string;
  title: string | null;
  parentThreadId: string | null;
  originKind: string | null;
  originPluginId: string | null;
  pinnedAt: number | null;
  archivedAt: number | null;
  deletedAt: number | null;
  visibility: string;
  status: string;
  runtimeDisplayStatus: string | null;
  queuedWork: string;
  hasPendingInteraction: boolean | null;
  isWorkingActivity: boolean;
  createdAt: number;
  updatedAt: number;
  latestAttentionAt: number;
  /** Null when the user marked it unread, or has never opened it. */
  lastReadAt: number | null;
  statusChangedAt: number | null;
}

export interface AutoSettleConfig {
  idleDays: number;
}

/** Why a thread keeps itself, and any family it is in, in the list. */
export type KeepReason =
  | "gone"
  | "hidden"
  | "pinned"
  | "working"
  | "failed"
  | "waiting on the user"
  | "stays open"
  | "snoozed"
  | "opted out"
  | "recent"
  | "unread"
  | "asks the user"
  | "open pull request"
  | "unreadable";

/**
 * Parses `autoSettleIdleDays` (string or number). Returns `0` (disabled) for
 * non-positive, empty, or invalid inputs so misconfiguration never archives
 * active work.
 */
export function parseAutoSettleIdleDays(value: unknown): number {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return 0;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

/** True when the thread is currently working or running anything. */
export function isSweepThreadWorking(thread: SweepThread): boolean {
  if (BUSY_STATUSES.has(thread.status)) return true;
  if (
    thread.runtimeDisplayStatus !== null &&
    BUSY_RUNTIME_STATUSES.has(thread.runtimeDisplayStatus)
  )
    return true;
  if (thread.isWorkingActivity) return true;
  if (thread.queuedWork === "waiting") return true;
  return false;
}

/** True when a snooze row currently parks `thread` at `now`. */
export function isThreadSnoozed(
  row: ThreadLifecycleRow | undefined,
  latestAttentionAt: number,
  now: number,
): boolean {
  if (row === undefined) return false;
  return row.snoozedUntil > now && latestAttentionAt <= row.snoozedAt;
}

export interface KeepContext {
  now: number;
  idleDays: number;
  snoozeByThreadId: ReadonlyMap<string, ThreadLifecycleRow>;
  autoSettleBehaviorByThreadId: ReadonlyMap<string, AutoSettleBehavior>;
}

/**
 * Why bb's own row keeps the thread, or null when the row alone doesn't. The
 * last reply and pull requests are read apart, for the few threads that pass.
 */
export function rowKeepReason(thread: SweepThread, context: KeepContext): KeepReason | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return "gone";
  if (thread.visibility === "hidden") return "hidden";
  if (thread.pinnedAt !== null) return "pinned";
  if (isSweepThreadWorking(thread)) return "working";
  // The last turn broke off, so the thread's last reply is not its last word.
  if (thread.status !== "idle") return "failed";
  // Unknown (null) keeps the thread too.
  if (thread.hasPendingInteraction !== false) return "waiting on the user";
  if (stayOpenReason(thread) !== null) return "stays open";
  if (
    isThreadSnoozed(context.snoozeByThreadId.get(thread.id), thread.latestAttentionAt, context.now)
  )
    return "snoozed";
  if (context.autoSettleBehaviorByThreadId.get(thread.id) === "never") return "opted out";
  const activity = Math.max(
    thread.updatedAt,
    thread.latestAttentionAt,
    thread.statusChangedAt ?? 0,
    thread.createdAt,
  );
  if (!(context.idleDays > 0 && context.now - activity >= context.idleDays * DAY_MS))
    return "recent";
  // bb's own unread rule, as the sidebar's dot draws it.
  if ((thread.lastReadAt ?? 0) < thread.latestAttentionAt) return "unread";
  return null;
}

/**
 * The families whose rows keep nothing open, by the thread at their top. A
 * family settles whole or not at all: a finished subthread stays with a parent
 * that isn't. A fork is a family of its own, and so is a crew thread, since the
 * Captain above it always stays open. A thread whose parent isn't listed waits.
 */
export function abandonedFamilies(threads: readonly SweepThread[], context: KeepContext): string[] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const children = new Map<string, SweepThread[]>();
  const tops: SweepThread[] = [];
  for (const thread of threads) {
    const parentId = thread.originKind === "fork" ? null : thread.parentThreadId;
    const parent = parentId === null ? undefined : byId.get(parentId);
    if (parentId === null || (parent && stayOpenReason(parent) !== null)) {
      tops.push(thread);
    } else {
      children.set(parentId, [...(children.get(parentId) ?? []), thread]);
    }
  }
  const isAbandoned = (thread: SweepThread): boolean =>
    rowKeepReason(thread, context) === null && (children.get(thread.id) ?? []).every(isAbandoned);
  return tops.filter(isAbandoned).map((thread) => thread.id);
}

/**
 * Classifies server-side Next Action thread IDs in descending arrival order
 * (matching `lib/inbox-tree.ts`), then selects the next thread after
 * `excludeThreadId`.
 */
export function selectNextActionThread(
  threads: readonly SweepThread[],
  context: {
    now: number;
    snoozeByThreadId: ReadonlyMap<string, ThreadLifecycleRow>;
    automationIds: ReadonlySet<string>;
    excludeThreadId?: string;
  },
): string | null {
  const nextActionThreads = threads.filter((thread) => {
    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
    if (thread.visibility === "hidden") return false;
    if (thread.pinnedAt !== null) return false;
    if (stayOpenReason(thread) !== null) return false;
    const needsUser = thread.hasPendingInteraction === true;
    const isWorking = isSweepThreadWorking(thread);
    if (
      resolveShelf(
        context.snoozeByThreadId.get(thread.id),
        {
          hasPendingInteraction: needsUser,
          isWorking,
          latestAttentionAt: thread.latestAttentionAt,
        },
        context.now,
      ) === "snoozed"
    )
      return false;
    // SlopCop and Automation roots stay off Next Action unless awaiting user input.
    if (
      !needsUser &&
      thread.parentThreadId === null &&
      (context.automationIds.has(thread.id) || thread.originPluginId === SLOPCOP_PLUGIN_ID)
    ) {
      return false;
    }
    if (!needsUser && isWorking) return false;
    return true;
  });

  nextActionThreads.sort(
    (a, b) =>
      b.latestAttentionAt - a.latestAttentionAt ||
      b.createdAt - a.createdAt ||
      a.id.localeCompare(b.id),
  );

  return pickNextActionThreadId(
    nextActionThreads.map((t) => t.id),
    context.excludeThreadId,
  );
}

type ThreadRow = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["list"]>>[number];

function sweepThread(t: ThreadRow): SweepThread {
  return {
    id: t.id,
    title: t.title,
    parentThreadId: t.parentThreadId,
    originKind: t.originKind,
    originPluginId: t.originPluginId,
    pinnedAt: t.pinnedAt,
    archivedAt: t.archivedAt,
    deletedAt: t.deletedAt,
    visibility: t.visibility,
    status: t.status,
    runtimeDisplayStatus: t.runtime?.displayStatus ?? null,
    queuedWork: t.queuedWork ?? "none",
    hasPendingInteraction:
      typeof t.hasPendingInteraction === "boolean" ? t.hasPendingInteraction : null,
    isWorkingActivity:
      t.activity !== undefined
        ? t.activity.activeWorkflowCount > 0 ||
          t.activity.activeBackgroundAgentCount > 0 ||
          t.activity.activeBackgroundCommandCount > 0 ||
          t.activity.activePlanModeCount > 0
        : false,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    latestAttentionAt: t.latestAttentionAt,
    lastReadAt: t.lastReadAt,
    statusChangedAt: typeof t.statusChangedAt === "number" ? t.statusChangedAt : null,
  };
}

async function readSidebarPages(threadsApi: BbPluginApi["sdk"]["threads"], signal?: AbortSignal) {
  const results: SweepThread[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
    if (signal?.aborted) break;
    const response = await threadsApi.sidebarPage({
      ...(cursor === undefined ? {} : { cursor }),
      limit: PAGE_LIMIT,
      ...(signal ? { signal } : {}),
    });
    for (const thread of response.threads) results.push(sweepThread(thread));
    if (!response.nextCursor) break;
    cursor = response.nextCursor;
  }
  return results;
}

/** Reads active visible threads via `sidebarPage` (preferred) or `threads.list` fallback. */
export async function fetchActiveSweepThreads(
  bb: BbPluginApi,
  signal?: AbortSignal,
): Promise<SweepThread[]> {
  const threadsApi = bb.sdk.threads;
  if (typeof threadsApi.sidebarPage === "function") {
    try {
      return await readSidebarPages(threadsApi, signal);
    } catch {
      // Fall back to `threads.list` when a test host omits `sidebarPage`.
    }
  }

  const results: SweepThread[] = [];
  for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
    if (signal?.aborted) break;
    const rows = await threadsApi.list({
      archived: false,
      limit: PAGE_LIMIT,
      offset: page * PAGE_LIMIT,
      ...(signal ? { signal } : {}),
    });
    for (const thread of rows) results.push(sweepThread(thread));
    if (rows.length < PAGE_LIMIT) break;
  }

  await resolvePendingInteractions(bb, results, signal);
  return results;
}

async function resolvePendingInteractions(
  bb: BbPluginApi,
  results: SweepThread[],
  signal?: AbortSignal,
) {
  const threadsApi = bb.sdk.threads;
  if (results.length > 0 && typeof threadsApi.interactions?.list === "function") {
    const unknown = results.filter((thread) => thread.hasPendingInteraction === null);
    for (let i = 0; i < unknown.length; i += INTERACTION_READ_BATCH_SIZE) {
      if (signal?.aborted) break;
      await Promise.all(
        unknown.slice(i, i + INTERACTION_READ_BATCH_SIZE).map(async (thread) => {
          if (signal?.aborted) return;
          try {
            const list = await threadsApi.interactions.list({ threadId: thread.id });
            if (Array.isArray(list)) thread.hasPendingInteraction = list.length > 0;
          } catch {
            // Leave `null` so eligibility fails closed.
          }
        }),
      );
    }
  }
}

function boundedSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(BB_READ_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

export interface AutoSettleSweepResult {
  settled: string[];
  /** Families that passed on their rows and were kept for what they leave open. */
  kept: { threadId: string; reason: KeepReason }[];
}

export interface AutoSettleServiceDeps {
  bb: BbPluginApi;
  readConfig: () => Promise<AutoSettleConfig>;
  readSnoozes: () => readonly ThreadLifecycleRow[];
  readAutoSettleOverrides: () => ReadonlyMap<string, AutoSettleBehavior>;
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
}

export function createAutoSettleService(deps: AutoSettleServiceDeps) {
  const { bb } = deps;
  const now = deps.now ?? Date.now;
  const initialDelayMs = deps.initialDelayMs ?? AUTO_SETTLE_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? AUTO_SETTLE_SWEEP_INTERVAL_MS;
  let stopped = false;
  /** When each family found with something open may be read again. */
  const recheckAt = new Map<string, number>();

  const keepContext = async (): Promise<KeepContext> => ({
    now: now(),
    idleDays: (await deps.readConfig()).idleDays,
    snoozeByThreadId: new Map(deps.readSnoozes().map((row) => [row.threadId, row])),
    autoSettleBehaviorByThreadId: deps.readAutoSettleOverrides(),
  });

  async function sweep(signal?: AbortSignal): Promise<AutoSettleSweepResult> {
    const result: AutoSettleSweepResult = { settled: [], kept: [] };
    const done = () => signal?.aborted === true || stopped;
    if (done()) return result;
    const context = await keepContext();
    if (context.idleDays <= 0) return result;
    const threads = await fetchActiveSweepThreads(bb, signal);
    for (const [threadId, at] of recheckAt) if (at <= context.now) recheckAt.delete(threadId);

    const archived = new Set<string>();
    let checks = 0;
    for (const threadId of abandonedFamilies(threads, context)) {
      const budget = MAX_ARCHIVE_PER_SWEEP - archived.size;
      if (done() || budget <= 0 || checks >= MAX_FAMILY_CHECKS_PER_SWEEP) break;
      if (archived.has(threadId) || recheckAt.has(threadId)) continue;
      const ids = await familyIds(threadId, signal).catch(() => null);
      // A family larger than what is left of the budget waits for a later sweep.
      if (ids !== null && ids.length > budget) continue;
      checks++;
      const reason = ids === null ? "unreadable" : await familyKeepReason(threadId, ids, signal);
      if (done()) break;
      if (reason !== null) {
        recheckAt.set(threadId, context.now + HELD_RECHECK_MS);
        result.kept.push({ threadId, reason });
        continue;
      }
      try {
        const { archivedThreadIds } = await bb.sdk.threads.archive({ threadId });
        for (const id of archivedThreadIds) archived.add(id);
        if (!archived.has(threadId)) continue;
        result.settled.push(threadId);
        bb.log.info(
          `Auto-settled thread ${threadId} and ${archivedThreadIds.length - 1} under it, idle for ${context.idleDays} days`,
        );
      } catch (error) {
        bb.log.warn(`Auto-settle could not archive thread ${threadId}: ${String(error)}`);
      }
    }
    return result;
  }

  /** The thread and every thread bb would archive with it. */
  async function familyIds(threadId: string, signal?: AbortSignal): Promise<string[] | null> {
    const cascade = await bb.sdk.threads.experimental_listCascade({
      threadIds: [threadId],
      action: "archive",
      signal: boundedSignal(signal),
    });
    const family = cascade.threads.find((row) => row.threadId === threadId);
    return family ? [...new Set([threadId, ...family.cascadeThreadIds])] : null;
  }

  /** What any thread of the family leaves open, or null when nothing does. */
  async function familyKeepReason(
    threadId: string,
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<KeepReason | null> {
    try {
      const open = await openWork(ids, signal);
      if (open !== null) return open;
      // Those reads can take a minute, and an earlier family's archive came
      // before them. A new turn, a new child or a change of settings since the
      // list was read shows in the family and its rows.
      const family = await familyIds(threadId, signal);
      if (
        family === null ||
        family.length !== ids.length ||
        !family.every((id) => ids.includes(id))
      )
        return "recent";
      return await rowsKeepReason(ids, signal);
    } catch (error) {
      if (!signal?.aborted && !stopped)
        bb.log.info(
          `Auto-settle kept thread ${threadId}, which it could not check: ${String(error)}`,
        );
      return "unreadable";
    }
  }

  /** Why the threads' rows, as bb has them now, keep them. */
  async function rowsKeepReason(ids: readonly string[], signal?: AbortSignal) {
    const rows = await bb.sdk.threads.list({
      threadIds: ids,
      archived: false,
      limit: ids.length,
      signal: boundedSignal(signal),
    });
    const threads = rows.map(sweepThread);
    if (threads.some((thread) => thread.hasPendingInteraction === null))
      await resolvePendingInteractions(bb, threads, signal);
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const context = await keepContext();
    for (const id of ids) {
      const thread = byId.get(id);
      const reason = thread ? rowKeepReason(thread, context) : "gone";
      if (reason !== null) return reason;
    }
    return null;
  }

  /** What the threads' last replies and pull requests leave open. Throws when one can't be read. */
  async function openWork(
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<KeepReason | null> {
    const named: PullRequestRef[] = [];
    for (const threadId of ids) {
      const { output } = await bb.sdk.threads.output({ threadId, signal: boundedSignal(signal) });
      if (!output) throw new Error(`${threadId}'s last turn left no reply`);
      if (asksUser(output)) return "asks the user";
      const { refs, unnamed } = pullRequestsIn(output);
      if (unnamed)
        throw new Error(`${threadId}'s reply shows work whose pull request it does not name`);
      named.push(...refs);
    }
    return (await ownsOpenPullRequest(bb, ids, named, signal)) ? "open pull request" : null;
  }

  return {
    sweep,
    service: {
      start(signal: AbortSignal): Promise<void> {
        stopped = false;
        return new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let inFlight: Promise<void> = Promise.resolve();
          const tick = () => {
            if (signal.aborted || stopped) return;
            inFlight = sweep(signal)
              .then(() => undefined)
              .catch((error: unknown) => {
                if (!signal.aborted && !stopped) {
                  bb.log.warn(`Auto-settle sweep failed: ${String(error)}`);
                }
              })
              .finally(() => {
                if (!signal.aborted && !stopped) {
                  timer = setTimeout(tick, intervalMs);
                }
              });
          };
          const finish = () => {
            stopped = true;
            if (timer !== undefined) clearTimeout(timer);
            void inFlight.finally(resolve);
          };
          if (signal.aborted) {
            finish();
            return;
          }
          signal.addEventListener("abort", finish, { once: true });
          timer = setTimeout(tick, initialDelayMs);
        });
      },
    },
  };
}
