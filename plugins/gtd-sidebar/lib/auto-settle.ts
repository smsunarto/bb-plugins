/**
 * Server-side auto-settle rules, bounded background sweep service, and
 * server-side Next Action classification.
 *
 * Eligibility fails closed: any thread that is pinned, working/running,
 * awaiting user input/approval, long-lived, snoozed, watching a PR, opted out
 * (`never`), or has an ineligible descendant is never auto-settled.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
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
const SOURCE_CONTROL_PLUGIN_ID = "source-control";

/** Interval between background auto-settle sweeps. */
export const AUTO_SETTLE_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Short startup delay so plugin load does no extra work synchronously. */
export const AUTO_SETTLE_INITIAL_DELAY_MS = 30_000;
/** Bounds per sweep so large accounts or slow plugins never stall the server. */
const MAX_SWEEP_PAGES = 5;
const PAGE_LIMIT = 200;
const MAX_ARCHIVE_PER_SWEEP = 25;
const INTERACTION_READ_BATCH_SIZE = 10;
const PR_WATCH_BATCH_SIZE = 20;
const PR_STATUS_BATCH_SIZE = 100;
const SOURCE_CONTROL_RPC_TIMEOUT_MS = 5_000;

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
  statusChangedAt: number | null;
}

export interface AutoSettleConfig {
  idleDays: number;
  onPrMerge: boolean;
}

export type AutoSettleReason = "idle" | "pr-merged";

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

/** True when a thread's title carries Source Control's landed 🚀 marker. */
export function hasLandedTitleMarker(title: string | null | undefined): boolean {
  if (!title) return false;
  return title.trimStart().startsWith("🚀");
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

/**
 * Checks whether a single thread passes every auto-settle safety guard.
 * Does not check descendant safety (handled by `evaluateAutoSettleCandidates`).
 */
export function isThreadAutoSettleEligible(
  thread: SweepThread,
  context: {
    now: number;
    snoozeByThreadId: ReadonlyMap<string, ThreadLifecycleRow>;
    autoSettleBehaviorByThreadId: ReadonlyMap<string, AutoSettleBehavior>;
    watchingPrThreadIds: ReadonlySet<string>;
  },
): boolean {
  if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
  if (thread.visibility === "hidden") return false;
  if (thread.pinnedAt !== null) return false;
  if (isSweepThreadWorking(thread)) return false;
  // Fail closed when pending interaction status is unknown (null) or true.
  if (thread.hasPendingInteraction !== false) return false;
  if (stayOpenReason(thread) !== null) return false;
  if (
    isThreadSnoozed(context.snoozeByThreadId.get(thread.id), thread.latestAttentionAt, context.now)
  )
    return false;
  if (context.watchingPrThreadIds.has(thread.id)) return false;
  if (context.autoSettleBehaviorByThreadId.get(thread.id) === "never") return false;
  return true;
}

/**
 * Evaluates which active threads should be auto-settled right now, and why.
 * Never returns a thread that fails any guard or has a non-fork descendant
 * failing any guard (since archiving a parent cascades to children).
 */
export function evaluateAutoSettleCandidates(
  threads: readonly SweepThread[],
  config: AutoSettleConfig,
  context: {
    now: number;
    snoozeByThreadId: ReadonlyMap<string, ThreadLifecycleRow>;
    autoSettleBehaviorByThreadId: ReadonlyMap<string, AutoSettleBehavior>;
    watchingPrThreadIds: ReadonlySet<string>;
    mergedPrThreadIds: ReadonlySet<string>;
  },
): { threadId: string; reason: AutoSettleReason }[] {
  if (config.idleDays <= 0 && !config.onPrMerge) return [];

  const eligible = new Set<string>();
  const childrenByParent = new Map<string, string[]>();
  for (const thread of threads) {
    if (isThreadAutoSettleEligible(thread, context)) eligible.add(thread.id);
    if (thread.originKind !== "fork" && thread.parentThreadId !== null) {
      const list = childrenByParent.get(thread.parentThreadId);
      if (list) list.push(thread.id);
      else childrenByParent.set(thread.parentThreadId, [thread.id]);
    }
  }

  // A parent with any ineligible descendant cannot be safely auto-settled.
  const subtreeSafe = new Map<string, boolean>();
  const checkSubtree = (threadId: string, visiting: Set<string>): boolean => {
    const cached = subtreeSafe.get(threadId);
    if (cached !== undefined) return cached;
    if (!eligible.has(threadId)) {
      subtreeSafe.set(threadId, false);
      return false;
    }
    if (visiting.has(threadId)) return false;
    visiting.add(threadId);
    const children = childrenByParent.get(threadId) ?? [];
    for (const childId of children) {
      if (!checkSubtree(childId, visiting)) {
        subtreeSafe.set(threadId, false);
        return false;
      }
    }
    visiting.delete(threadId);
    subtreeSafe.set(threadId, true);
    return true;
  };

  const candidates: { threadId: string; reason: AutoSettleReason }[] = [];
  for (const thread of threads) {
    if (!checkSubtree(thread.id, new Set())) continue;
    const reason = settleReason(thread, config, context.now, context.mergedPrThreadIds);
    if (reason) candidates.push({ threadId: thread.id, reason });
  }
  return candidates;
}

function settleReason(
  thread: SweepThread,
  config: AutoSettleConfig,
  now: number,
  merged: ReadonlySet<string>,
): AutoSettleReason | null {
  if (config.onPrMerge && (merged.has(thread.id) || hasLandedTitleMarker(thread.title)))
    return "pr-merged";
  const activity = Math.max(
    thread.updatedAt,
    thread.latestAttentionAt,
    thread.statusChangedAt ?? 0,
    thread.createdAt,
  );
  return config.idleDays > 0 && now - activity >= config.idleDays * DAY_MS ? "idle" : null;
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

const prWatchesOutputSchema = z.record(
  z.string(),
  z.object({
    watches: z.array(z.object({ ended: z.boolean() }).passthrough()),
  }),
);

const statusForThreadOutputSchema = z.record(
  z.string(),
  z
    .object({
      state: z.string(),
      pullRequest: z.object({ state: z.string() }).passthrough().nullable().optional(),
    })
    .passthrough(),
);

function boundedSignal(parent?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(SOURCE_CONTROL_RPC_TIMEOUT_MS);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

async function isSourceControlRunning(
  bb: BbPluginApi,
  signal?: AbortSignal,
): Promise<boolean | null> {
  if (typeof bb.sdk.plugins?.list !== "function") return null;
  try {
    const { plugins } = await bb.sdk.plugins.list({ signal: boundedSignal(signal) });
    const provider = plugins.find((plugin) => plugin.id === SOURCE_CONTROL_PLUGIN_ID);
    if (!provider?.enabled) return false;
    return provider.status === "running" || provider.status === "degraded" ? true : null;
  } catch {
    return null;
  }
}

interface SourceControlSignals {
  ok: boolean;
  running?: boolean;
  watchingPrThreadIds: Set<string>;
  mergedPrThreadIds: Set<string>;
}

/**
 * Reads active PR watches and merged PR statuses from `source-control`'s
 * stored-state-only RPCs. Never triggers host/GitHub reads and fails safely if
 * `source-control` is absent or unresponsive.
 */
async function readSourceControlSignals(
  bb: BbPluginApi,
  threadIds: readonly string[],
  checkMerged: boolean,
  signal?: AbortSignal,
  knownRunning = false,
): Promise<SourceControlSignals> {
  const watchingPrThreadIds = new Set<string>();
  const mergedPrThreadIds = new Set<string>();
  if (threadIds.length === 0) {
    return { ok: true, watchingPrThreadIds, mergedPrThreadIds };
  }
  const running = knownRunning || (await isSourceControlRunning(bb, signal));
  if (running === false) return { ok: true, watchingPrThreadIds, mergedPrThreadIds };
  if (running === null || typeof bb.sdk.plugins?.callRpc !== "function") {
    return { ok: false, watchingPrThreadIds, mergedPrThreadIds };
  }

  // Check active PR watches in bounded chunks of 20 (source-control's max).
  for (let i = 0; i < threadIds.length; i += PR_WATCH_BATCH_SIZE) {
    if (signal?.aborted) return { ok: false, watchingPrThreadIds, mergedPrThreadIds };
    const chunk = threadIds.slice(i, i + PR_WATCH_BATCH_SIZE);
    try {
      const response = await bb.sdk.plugins.callRpc({
        pluginId: SOURCE_CONTROL_PLUGIN_ID,
        method: "prWatches",
        input: { keys: chunk },
        outputSchema: prWatchesOutputSchema,
        signal: boundedSignal(signal),
      });
      for (const threadId of chunk) {
        const entry = response[threadId];
        if (!entry) return { ok: false, watchingPrThreadIds, mergedPrThreadIds };
        if (entry.watches.some((watch) => !watch.ended)) {
          watchingPrThreadIds.add(threadId);
        }
      }
    } catch {
      // Fail closed when Source Control is running but could not answer watch state,
      // so we never settle a thread that might actively be watching a PR.
      return { ok: false, watchingPrThreadIds, mergedPrThreadIds };
    }
  }

  if (checkMerged) await readMergedThreads(bb, threadIds, mergedPrThreadIds, signal);
  return { ok: true, running: true, watchingPrThreadIds, mergedPrThreadIds };
}

async function readMergedThreads(
  bb: BbPluginApi,
  threadIds: readonly string[],
  merged: Set<string>,
  signal?: AbortSignal,
) {
  for (let i = 0; i < threadIds.length; i += PR_STATUS_BATCH_SIZE) {
    if (signal?.aborted) break;
    const keys = threadIds.slice(i, i + PR_STATUS_BATCH_SIZE);
    try {
      const response = await bb.sdk.plugins.callRpc({
        pluginId: SOURCE_CONTROL_PLUGIN_ID,
        method: "statusForThread",
        input: { keys },
        outputSchema: statusForThreadOutputSchema,
        signal: boundedSignal(signal),
      });
      for (const id of keys) {
        const status = response[id];
        if (status?.state === "change" && status.pullRequest?.state === "merged") merged.add(id);
      }
    } catch {
      // A missing merge signal still allows the title and idle checks.
    }
  }
}

export interface AutoSettleSweepResult {
  settled: { threadId: string; reason: AutoSettleReason }[];
  skippedDueToWatchReadFailure: boolean;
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
  const now = deps.now ?? Date.now;
  const initialDelayMs = deps.initialDelayMs ?? AUTO_SETTLE_INITIAL_DELAY_MS;
  const intervalMs = deps.intervalMs ?? AUTO_SETTLE_SWEEP_INTERVAL_MS;
  let stopped = false;

  async function sweep(signal?: AbortSignal): Promise<AutoSettleSweepResult> {
    if (signal?.aborted || stopped) {
      return { settled: [], skippedDueToWatchReadFailure: false };
    }
    const config = await deps.readConfig();
    if (config.idleDays <= 0 && !config.onPrMerge) {
      return { settled: [], skippedDueToWatchReadFailure: false };
    }
    const threads = await fetchActiveSweepThreads(deps.bb, signal);
    if (signal?.aborted || stopped || threads.length === 0) {
      return { settled: [], skippedDueToWatchReadFailure: false };
    }
    const currentNow = now();
    const snoozeByThreadId = new Map(deps.readSnoozes().map((row) => [row.threadId, row]));
    const autoSettleBehaviorByThreadId = deps.readAutoSettleOverrides();

    // Only query Source Control for threads that aren't already disqualified locally.
    const local = {
      now: currentNow,
      snoozeByThreadId,
      autoSettleBehaviorByThreadId,
      watchingPrThreadIds: new Set<string>(),
    };
    const locallyEligibleIds = threads
      .filter((thread) => isThreadAutoSettleEligible(thread, local))
      .map((thread) => thread.id);

    const sc = await readSourceControlSignals(
      deps.bb,
      locallyEligibleIds,
      config.onPrMerge,
      signal,
    );
    if (!sc.ok) {
      return { settled: [], skippedDueToWatchReadFailure: true };
    }
    if (signal?.aborted || stopped) {
      return { settled: [], skippedDueToWatchReadFailure: false };
    }

    // Keep the original eligibility boundary. A new opt-in needs a watch
    // lookup of its own, so it waits for the next sweep.
    const candidates = evaluateAutoSettleCandidates(threads, config, {
      now: currentNow,
      snoozeByThreadId,
      autoSettleBehaviorByThreadId,
      watchingPrThreadIds: sc.watchingPrThreadIds,
      mergedPrThreadIds: sc.mergedPrThreadIds,
    }).slice(0, MAX_ARCHIVE_PER_SWEEP);

    return archiveCandidates(candidates, new Set(locallyEligibleIds), sc, signal);
  }

  async function archiveCandidates(
    candidates: AutoSettleSweepResult["settled"],
    checked: ReadonlySet<string>,
    sc: SourceControlSignals,
    signal?: AbortSignal,
  ): Promise<AutoSettleSweepResult> {
    const settled: AutoSettleSweepResult["settled"] = [];
    const archived = new Set<string>();
    for (const candidate of candidates) {
      if (signal?.aborted || stopped || archived.size >= MAX_ARCHIVE_PER_SWEEP) break;
      const { threadId } = candidate;
      if (archived.has(threadId)) continue;
      try {
        const ids = await familyIds(
          threadId,
          checked,
          MAX_ARCHIVE_PER_SWEEP - archived.size,
          signal,
        );
        if (!ids) continue;
        const fresh = await readSourceControlSignals(
          deps.bb,
          ids,
          sc.mergedPrThreadIds.has(threadId),
          signal,
          sc.running,
        );
        if (!fresh.ok) return { settled, skippedDueToWatchReadFailure: true };
        const reason = await currentReason(threadId, ids, fresh, signal);
        if (!reason || signal?.aborted || stopped) continue;
        const result = await deps.bb.sdk.threads.archive({ threadId });
        for (const id of result.archivedThreadIds) archived.add(id);
        if (archived.has(threadId)) settled.push({ threadId, reason });
      } catch (error) {
        deps.bb.log.warn(`Auto-settle could not archive thread ${threadId}: ${String(error)}`);
      }
    }
    return { settled, skippedDueToWatchReadFailure: false };
  }

  // Each previous write can change the cascade. Unseen descendants and families
  // larger than the remaining thread budget wait for a future sweep.
  async function familyIds(
    threadId: string,
    checked: ReadonlySet<string>,
    remaining: number,
    signal?: AbortSignal,
  ) {
    const cascade = await deps.bb.sdk.threads.experimental_listCascade({
      threadIds: [threadId],
      action: "archive",
      signal: boundedSignal(signal),
    });
    const family = cascade.threads.find((row) => row.threadId === threadId);
    if (!family) return null;
    const ids = [...new Set([threadId, ...family.cascadeThreadIds])];
    return ids.length <= remaining && ids.every((id) => checked.has(id)) ? ids : null;
  }

  async function currentReason(
    threadId: string,
    threadIds: string[],
    fresh: SourceControlSignals,
    signal?: AbortSignal,
  ): Promise<AutoSettleReason | null> {
    if (fresh.watchingPrThreadIds.size) return null;
    const [config, rows] = await Promise.all([
      deps.readConfig(),
      deps.bb.sdk.threads.list({
        threadIds,
        archived: false,
        limit: threadIds.length,
        signal: boundedSignal(signal),
      }),
    ]);
    const threads = rows.map(sweepThread);
    if (threads.some((thread) => thread.hasPendingInteraction === null))
      await resolvePendingInteractions(deps.bb, threads, signal);
    const byId = new Map(threads.map((thread) => [thread.id, thread]));
    const latestOverrides = deps.readAutoSettleOverrides();
    const latest = {
      now: now(),
      snoozeByThreadId: new Map(deps.readSnoozes().map((row) => [row.threadId, row])),
      autoSettleBehaviorByThreadId: latestOverrides,
      watchingPrThreadIds: fresh.watchingPrThreadIds,
    };
    for (const id of threadIds) {
      const thread = byId.get(id);
      if (!thread || !isThreadAutoSettleEligible(thread, latest)) return null;
    }
    const root = byId.get(threadId);
    return root ? settleReason(root, config, latest.now, fresh.mergedPrThreadIds) : null;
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
                  deps.bb.log.warn(`Auto-settle sweep failed: ${String(error)}`);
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
