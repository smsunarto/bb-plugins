/**
 * Server-side auto-settle rule, bounded background sweep service, and
 * server-side Next Action classification.
 *
 * Only a thread the user has truly left settles: read, idle for the configured
 * days, with nothing asked, no change shown and no pull request open, and the
 * same for every thread that archives with it. Whatever can't be read keeps the thread. A
 * merged pull request or a 🚀 title settles nothing: that is the user's click.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { replyKeepReason } from "./last-reply.ts";
import { ownsOpenPullRequest, watchesPullRequest, within } from "./open-pull-requests.ts";
import { stayOpenReason } from "./long-lived.ts";
import { pickNextActionThreadId } from "./inbox.ts";
import type { AutoSettleBehavior } from "./rpc-contract.ts";
import { resolveShelf, type ThreadLifecycleRow } from "./lifecycle.ts";
import { queuedTurns, readWorkers, waitingWork } from "./waiting-work.ts";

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
/** Shorter than the interval, so families held up by one machine leave time for the rest. */
export const SWEEP_DEADLINE_MS = 4 * 60_000;
/** Threads of a family read at once. */
const READS_AT_ONCE = 5;
/** Families whose replies and pull requests one sweep reads. */
const MAX_FAMILY_CHECKS_PER_SWEEP = 25;
/**
 * How long a family found with something open is left alone. Days go by before
 * a thread is idle, so a few hours' delay costs nothing, and without it a full
 * list of open threads would use up every sweep's checks.
 */
export const HELD_RECHECK_MS = 6 * 60 * 60_000;
const BB_READ_TIMEOUT_MS = 5_000;

/** Normalized thread shape read from `threads.sidebarPage` or fallback `threads.list`. */
export interface SweepThread {
  providerId?: string;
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
  hasBackgroundCommand: boolean;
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
  | "blocked"
  | "opted out"
  | "recent"
  | "unread"
  | "asks the user"
  | "shows a change"
  | "open pull request"
  | "too large"
  | "changed"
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

/** A command keeps its thread out of automatic archival even after the agent finishes. */
export function isSweepThreadWorking(thread: SweepThread): boolean {
  return thread.hasBackgroundCommand || isAgentWorking(thread);
}

function isAgentWorking(thread: SweepThread): boolean {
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
  /** The threads that marked themselves blocked. */
  blockedIds: ReadonlySet<string>;
  /** The threads that wait for a hidden worker, or for a slot under bb's limit. */
  waitingIds: ReadonlySet<string>;
}

/**
 * Why bb's own row keeps the thread, or null when the row alone doesn't. The
 * last reply and pull requests are read apart, for the few threads that pass.
 */
export function rowKeepReason(thread: SweepThread, context: KeepContext): KeepReason | null {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return "gone";
  if (thread.providerId === "devin-cloud") return "opted out";
  if (thread.visibility === "hidden") return "hidden";
  if (thread.pinnedAt !== null) return "pinned";
  if (isSweepThreadWorking(thread) || context.waitingIds.has(thread.id)) return "working";
  // The last turn or a queued one broke off, so the last reply is not the last
  // word. A state this build doesn't know counts as one.
  if (
    thread.status !== "idle" ||
    thread.runtimeDisplayStatus !== "idle" ||
    thread.queuedWork !== "none"
  )
    return "failed";
  // Unknown (null) keeps the thread too.
  if (thread.hasPendingInteraction !== false) return "waiting on the user";
  if (stayOpenReason(thread) !== null) return "stays open";
  if (
    isThreadSnoozed(context.snoozeByThreadId.get(thread.id), thread.latestAttentionAt, context.now)
  )
    return "snoozed";
  if (context.blockedIds.has(thread.id)) return "blocked";
  if (context.autoSettleBehaviorByThreadId.get(thread.id) === "never") return "opted out";
  return activityKeepReason(thread, context);
}
function activityKeepReason(thread: SweepThread, context: KeepContext): KeepReason | null {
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
 * The families whose rows keep nothing open, each with its top thread first. A
 * family settles whole or not at all: a finished subthread stays with a parent
 * that isn't. A fork is a family of its own, and so is a crew thread, since the
 * Captain above it always stays open. A thread whose parent isn't listed waits.
 */
export function abandonedFamilies(
  threads: readonly SweepThread[],
  context: KeepContext,
): SweepThread[][] {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const children = new Map<string, SweepThread[]>();
  const tops: SweepThread[] = [];
  for (const thread of threads) {
    const parentId = thread.originKind === "fork" ? null : thread.parentThreadId;
    const parent = parentId === null ? undefined : byId.get(parentId);
    if (parentId === null || (parent && stayOpenReason(parent) !== null)) {
      tops.push(thread);
    } else {
      const siblings = children.get(parentId);
      if (siblings) siblings.push(thread);
      else children.set(parentId, [thread]);
    }
  }
  const family = (thread: SweepThread): SweepThread[] =>
    [thread].concat((children.get(thread.id) ?? []).flatMap(family));
  return tops
    .map(family)
    .filter((threads) => threads.every((thread) => rowKeepReason(thread, context) === null));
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
    blockedIds: ReadonlySet<string>;
    waitingIds: ReadonlySet<string>;
    excludeThreadId?: string;
  },
): string | null {
  const byId = new Map(threads.map((thread) => [thread.id, thread]));
  const isBlocked = (thread: SweepThread) =>
    context.blockedIds.has(thread.id) && thread.hasPendingInteraction !== true;
  /** The sidebar draws a whole family under Blocked when its top thread is. */
  const inBlockedFamily = (thread: SweepThread) => {
    const seen = new Set<string>();
    let top = thread;
    while (top.originKind !== "fork" && top.parentThreadId !== null && !seen.has(top.id)) {
      seen.add(top.id);
      const parent = byId.get(top.parentThreadId);
      if (parent === undefined) break;
      top = parent;
    }
    return isBlocked(top);
  };
  const nextActionThreads = threads.filter((thread) => {
    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
    if (thread.visibility === "hidden") return false;
    if (thread.pinnedAt !== null) return false;
    if (stayOpenReason(thread) !== null) return false;
    const needsUser = thread.hasPendingInteraction === true;
    const isWorking = isAgentWorking(thread) || context.waitingIds.has(thread.id);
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
    if (!needsUser && (isWorking || isBlocked(thread) || inBlockedFamily(thread))) return false;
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
    providerId: t.providerId,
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
    queuedWork: t.queuedWork,
    hasPendingInteraction:
      typeof t.hasPendingInteraction === "boolean" ? t.hasPendingInteraction : null,
    hasBackgroundCommand: (t.activity?.activeBackgroundCommandCount ?? 0) > 0,
    isWorkingActivity:
      t.activity !== undefined
        ? t.activity.activeWorkflowCount > 0 ||
          t.activity.activeBackgroundAgentCount > 0 ||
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

/** Reads active visible threads, by `threads.list` on a bb without `sidebarPage` (0.51). */
export async function fetchActiveSweepThreads(
  bb: BbPluginApi,
  signal?: AbortSignal,
): Promise<SweepThread[]> {
  const threadsApi = bb.sdk.threads;
  if (typeof threadsApi.sidebarPage === "function") return readSidebarPages(threadsApi, signal);
  const results: SweepThread[] = [];
  for (let page = 0; page < MAX_SWEEP_PAGES; page++) {
    const rows = await threadsApi.list({
      archived: false,
      limit: PAGE_LIMIT,
      offset: page * PAGE_LIMIT,
      ...(signal ? { signal } : {}),
    });
    for (const thread of rows) results.push(sweepThread(thread));
    if (signal?.aborted || rows.length < PAGE_LIMIT) break;
  }
  return results;
}

/** The threads `waitingWork` finds, whose own rows look idle. */
export function fetchWaitingIds(
  { sdk }: BbPluginApi,
  signal = new AbortController().signal,
): Promise<ReadonlySet<string>> {
  return within(signal, BB_READ_TIMEOUT_MS, async (bounded) => {
    const workers = await readWorkers(sdk, bounded);
    const queue = await sdk.threads.queue.list({ signal: bounded });
    return new Set(waitingWork(workers, queuedTurns(queue)).keys());
  });
}

/** The first reason any thread gives, reading a few at a time. */
async function firstReason(
  threads: readonly SweepThread[],
  read: (thread: SweepThread) => Promise<KeepReason | null>,
): Promise<KeepReason | null> {
  for (let start = 0; start < threads.length; start += READS_AT_ONCE) {
    const reasons = await Promise.all(threads.slice(start, start + READS_AT_ONCE).map(read));
    const found = reasons.find((reason) => reason !== null);
    if (found) return found;
  }
  return null;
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
  readBlockedIds: () => ReadonlySet<string>;
  now?: () => number;
  initialDelayMs?: number;
  intervalMs?: number;
  deadlineMs?: number;
}

export function createAutoSettleService(deps: AutoSettleServiceDeps) {
  const { bb } = deps;
  const now = deps.now ?? Date.now;
  const initialDelayMs = deps.initialDelayMs ?? AUTO_SETTLE_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? AUTO_SETTLE_SWEEP_INTERVAL_MS;
  const deadlineMs = deps.deadlineMs ?? SWEEP_DEADLINE_MS;
  /** When each family found with something open may be read again. */
  const recheckAt = new Map<string, number>();

  const keepContext = async (waitingIds: ReadonlySet<string>): Promise<KeepContext> => ({
    now: now(),
    idleDays: (await deps.readConfig()).idleDays,
    waitingIds,
    snoozeByThreadId: new Map(deps.readSnoozes().map((row) => [row.threadId, row])),
    autoSettleBehaviorByThreadId: deps.readAutoSettleOverrides(),
    blockedIds: deps.readBlockedIds(),
  });

  async function sweep(stop = new AbortController().signal): Promise<AutoSettleSweepResult> {
    const result: AutoSettleSweepResult = { settled: [], kept: [] };
    // What a family waits for is read once one passes on its rows (`familiesToCheck`).
    const context = await keepContext(new Set());
    if (stop.aborted || context.idleDays <= 0) return result;
    const signal = AbortSignal.any([stop, AbortSignal.timeout(deadlineMs)]);
    let budget = MAX_ARCHIVE_PER_SWEEP;
    for (const family of await familiesToCheck(context, signal)) {
      if (signal.aborted || budget <= 0) break;
      const threadId = family[0]!.id;
      const reason = family.length > budget ? "too large" : await familyKeepReason(family, signal);
      if (reason === null) {
        const archived = await archive(threadId, signal);
        budget -= archived.length;
        if (archived.includes(threadId)) result.settled.push(threadId);
      } else {
        recheckAt.set(threadId, context.now + HELD_RECHECK_MS);
        result.kept.push({ threadId, reason });
      }
    }
    return result;
  }

  /** The families due a check, or none while Source Control isn't running: each would be unreadable. */
  async function familiesToCheck(context: KeepContext, signal: AbortSignal) {
    const threads = await within(signal, deadlineMs, (bounded) =>
      fetchActiveSweepThreads(bb, bounded),
    );
    for (const [threadId, at] of recheckAt) if (at <= context.now) recheckAt.delete(threadId);
    const due = abandonedFamilies(threads, context).filter(([top]) => !recheckAt.has(top!.id));
    const [first] = due;
    if (!first) return [];
    try {
      await watchesPullRequest(bb, first[0]!.id, signal);
    } catch (error) {
      if (!signal.aborted)
        bb.log.info(`Auto-settle waits for Source Control, which it needs: ${String(error)}`);
      return [];
    }
    const waitingIds = await fetchWaitingIds(bb, signal);
    return due
      .filter((family) => !family.some(({ id }) => waitingIds.has(id)))
      .slice(0, MAX_FAMILY_CHECKS_PER_SWEEP);
  }

  /** Archives the thread and all under it; returns every thread archived. */
  async function archive(threadId: string, signal: AbortSignal): Promise<string[]> {
    try {
      const { archivedThreadIds } = await within(signal, deadlineMs, () =>
        bb.sdk.threads.archive({ threadId }),
      );
      bb.log.info(`Auto-settled thread ${threadId} and ${archivedThreadIds.length - 1} under it`);
      return archivedThreadIds;
    } catch (error) {
      bb.log.warn(`Auto-settle could not archive thread ${threadId}: ${String(error)}`);
      return [];
    }
  }

  /** What any thread of the family leaves open, or null when nothing does. */
  async function familyKeepReason(
    family: readonly SweepThread[],
    signal: AbortSignal,
  ): Promise<KeepReason | null> {
    const ids = family.map((thread) => thread.id);
    try {
      return (
        (await firstReason(family, async ({ id: threadId, title }) => {
          const { output } = await within(signal, BB_READ_TIMEOUT_MS, (bounded) =>
            bb.sdk.threads.output({ threadId, signal: bounded }),
          );
          // Null when the last turn left no reply.
          return output ? replyKeepReason(output, title) : "unreadable";
        })) ??
        (await firstReason(family, async (thread) =>
          (await ownsOpenPullRequest(bb, thread.id, now, signal)) ? "open pull request" : null,
        )) ??
        // Those reads can take minutes. A new child, a new turn or a change of
        // settings since the list was read shows in what bb would archive now,
        // and in its rows.
        ((await archivesOnly(ids, signal)) ? await rowsKeepReason(ids, signal) : "changed")
      );
    } catch (error) {
      if (!signal.aborted)
        bb.log.info(
          `Auto-settle kept thread ${ids[0]}, which it could not check: ${String(error)}`,
        );
      return "unreadable";
    }
  }

  /** Whether archiving the first thread archives these and no other. */
  async function archivesOnly(ids: readonly string[], signal: AbortSignal): Promise<boolean> {
    const cascade = await within(signal, BB_READ_TIMEOUT_MS, (bounded) =>
      bb.sdk.threads.experimental_listCascade({
        threadIds: [ids[0]!],
        action: "archive",
        signal: bounded,
      }),
    );
    const under = cascade.threads.find((row) => row.threadId === ids[0])?.cascadeThreadIds;
    return under?.length === ids.length - 1 && under.every((id) => ids.includes(id));
  }

  /** Why the threads' rows, as bb has them now, keep them. */
  async function rowsKeepReason(ids: readonly string[], signal: AbortSignal) {
    const rows = await within(signal, BB_READ_TIMEOUT_MS, (bounded) =>
      bb.sdk.threads.list({
        threadIds: ids,
        archived: false,
        limit: ids.length,
        signal: bounded,
      }),
    );
    if (rows.length !== ids.length) return "gone";
    const context = await keepContext(await fetchWaitingIds(bb, signal));
    return firstReason(rows.map(sweepThread), async (thread) => rowKeepReason(thread, context));
  }

  return {
    sweep,
    service: {
      start(signal: AbortSignal): Promise<void> {
        return new Promise<void>((resolve) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          let inFlight: Promise<void> = Promise.resolve();
          const tick = () => {
            if (signal.aborted) return;
            inFlight = sweep(signal)
              .then(() => undefined)
              .catch((error: unknown) => {
                if (!signal.aborted) bb.log.warn(`Auto-settle sweep failed: ${String(error)}`);
              })
              .finally(() => {
                if (!signal.aborted) timer = setTimeout(tick, intervalMs);
              });
          };
          const finish = () => {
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
