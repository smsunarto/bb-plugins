import { useEffect } from "react";
import { hashKey, type QueryKey } from "@tanstack/react-query";
import {
  useRealtime,
  useRealtimeConnectionState,
  type PluginRealtimeConnectionState,
} from "@get-bb/plugin-sdk/app";
import {
  attachmentCountsCollection,
  countAttachments,
  deleteServerTask,
  describeTaskThreadsSubset,
  listAllTasks,
  reconcileRememberedTaskRecords,
  showsAttachmentCount,
  writeServerTask,
} from "./collections.js";
import type { Task } from "../shared/contract.js";
import { tasksKeys, tasksQueryClient, tasksRpc } from "./query.js";
import { useTasksUi } from "./ui-store.js";

/**
 * Realtime signals → cache. Every mounted Tasks surface hears the same
 * signal, so a short window collapses duplicates and bursts into one batch.
 */

const CHANNELS = [
  "tasks:changed",
  "projects:changed",
  "comments:changed",
  "threads:changed",
] as const;

type Channel = (typeof CHANNELS)[number];

const SIGNAL_BATCH_MS = 50;

/** `channel:subject` per signal; a null subject means "anything on this channel changed". */
interface Signal {
  channel: Channel;
  subject: string | null;
  /** The change deleted or re-keyed tasks it does not name. */
  taskKeysChanged: boolean;
}

let pendingSignals = new Map<string, Signal>();
let batchTimer: ReturnType<typeof setTimeout> | null = null;

/** The task, or for `projects:changed` the project, a signal names. */
function subjectOf(channel: Channel, payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const subject: unknown = Reflect.get(
    payload,
    channel === "projects:changed" ? "projectId" : "taskId",
  );
  return typeof subject === "string" ? subject : null;
}

function changesTaskKeys(payload: unknown): boolean {
  return (
    typeof payload === "object" &&
    payload !== null &&
    Reflect.get(payload, "taskKeysChanged") === true
  );
}

function enqueue(channel: Channel, payload: unknown): void {
  const subject = subjectOf(channel, payload);
  const id = `${channel}:${subject ?? "*"}`;
  // Coalesced signals keep the flag if any of them carried it.
  const taskKeysChanged = changesTaskKeys(payload) || pendingSignals.get(id)?.taskKeysChanged;
  pendingSignals.set(id, { channel, subject, taskKeysChanged: taskKeysChanged === true });
  batchTimer ??= setTimeout(() => {
    batchTimer = null;
    const batch = [...pendingSignals.values()];
    pendingSignals = new Map();
    void applySignals(batch).finally(advanceSync);
  }, SIGNAL_BATCH_MS);
}

/**
 * A collection hands a new live query the cached error of a failed subset,
 * so failed reads restart before live queries retry under new identities.
 */
export function refetchFailedReads(): void {
  void tasksQueryClient.refetchQueries(
    { type: "active", predicate: (query) => query.state.status === "error" },
    { cancelRefetch: false },
  );
}

/** Tell failed live queries to retry once sync has settled. */
function advanceSync(): void {
  refetchFailedReads();
  useTasksUi.getState().advanceSync();
}

const trailingRefreshes = new Set<string>();

/**
 * Refetch the matching queries. A read already in flight may predate the
 * change, so it finishes and one more read follows it.
 */
async function refresh(queryKey: QueryKey): Promise<void> {
  if (tasksQueryClient.isFetching({ queryKey }) === 0) {
    await tasksQueryClient.invalidateQueries({ queryKey });
    return;
  }
  const hash = hashKey(queryKey);
  if (trailingRefreshes.has(hash)) return;
  trailingRefreshes.add(hash);
  try {
    await tasksQueryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
  } finally {
    trailingRefreshes.delete(hash);
  }
  await tasksQueryClient.invalidateQueries({ queryKey });
}

const patching = new Map<string, Promise<void>>();
const repatch = new Set<string>();

/** Re-read one task into the collection; a signal during the read queues one more. */
function patchTask(taskId: string, batch?: Promise<ReadonlyMap<string, Task>>): Promise<void> {
  const running = patching.get(taskId);
  if (running) {
    repatch.add(taskId);
    return running;
  }
  const run = (async () => {
    const task = batch
      ? ((await batch).get(taskId) ?? null)
      : (await tasksRpc().call("getTask", { taskId })).task;
    if (task === null) {
      await deleteServerTask(taskId);
    } else {
      // A write or refresh that landed during the read already carries a newer version.
      await writeServerTask(task);
    }
  })().finally(() => {
    patching.delete(taskId);
    // Keep trailing failures inside the batch's full-read recovery.
    if (repatch.delete(taskId)) return patchTask(taskId);
  });
  patching.set(taskId, run);
  return run;
}

/** Share the read, keeping each task's in-flight guard and trailing update independent. */
async function patchTasks(taskIds: readonly string[]): Promise<void> {
  const unread = taskIds.filter((id) => !patching.has(id));
  const batch =
    unread.length > 1
      ? listAllTasks(tasksRpc(), { taskIds: unread }).then(
          (tasks) => new Map(tasks.map((task) => [task.id, task])),
        )
      : undefined;
  await Promise.all(taskIds.map((id) => patchTask(id, batch)));
}

/**
 * Task reads a project change may have made stale: those holding one of its
 * rows, and those still in flight, whose answer may predate the change.
 */
function projectTaskReads(projectIds: readonly string[]): QueryKey[] {
  return tasksQueryClient
    .getQueryCache()
    .findAll({ queryKey: ["tasks"] })
    .filter((query) => {
      const rows: unknown = query.state.data;
      return (
        query.state.fetchStatus === "fetching" ||
        !Array.isArray(rows) ||
        rows.some((row: { projectId?: unknown }) => projectIds.includes(String(row.projectId)))
      );
    })
    .map((query) => query.queryKey);
}

/**
 * Task-thread subset reads a `threads:changed` signal for `taskIds` may have
 * made stale: the affected task's own thread list, any thread-link lookup that
 * holds one of those tasks (or is still in flight), and the global active-threads
 * subset. Unrelated task detail panels and unrelated thread header rows stay
 * cached.
 */
function taskThreadReads(taskIds: readonly string[]): QueryKey[] {
  return tasksQueryClient
    .getQueryCache()
    .findAll({ queryKey: ["taskThreads"] })
    .filter((query) => {
      const meta = query.meta as { loadSubsetOptions?: { where?: unknown } } | undefined;
      const subset = describeTaskThreadsSubset(meta?.loadSubsetOptions?.where);
      if (subset === null || subset.kind === "active") return true;
      if (subset.kind === "task") return taskIds.includes(subset.taskId);
      const rows: unknown = query.state.data;
      return (
        query.state.fetchStatus === "fetching" ||
        !Array.isArray(rows) ||
        rows.length === 0 ||
        rows.some((row: { taskId?: unknown }) => taskIds.includes(String(row.taskId)))
      );
    })
    .map((query) => query.queryKey);
}

async function patchAttachmentCounts(taskIds: readonly string[]): Promise<void> {
  const loaded = taskIds.filter(showsAttachmentCount);
  if (loaded.length === 0) return;
  const counts = await countAttachments(loaded);
  await attachmentCountsCollection.utils.writeUpsert(counts);
}

/** One batch's signals, and the reads and patches they call for. */
class SignalBatch {
  // Several signals name the same read; each runs once per batch.
  readonly stale = new Map<string, QueryKey>();
  readonly patches: Promise<unknown>[] = [];

  constructor(private readonly signals: readonly Signal[]) {}

  ids(channel: Channel): string[] {
    return this.signals.flatMap((signal) =>
      signal.channel === channel && signal.subject !== null ? [signal.subject] : [],
    );
  }

  any(channel: Channel): boolean {
    return this.signals.some((signal) => signal.channel === channel);
  }

  changesTaskKeys(): boolean {
    return this.signals.some((signal) => signal.taskKeysChanged);
  }

  everything(channel: Channel): boolean {
    return this.signals.some((signal) => signal.channel === channel && signal.subject === null);
  }

  invalidate(...queryKeys: QueryKey[]): void {
    for (const queryKey of queryKeys) this.stale.set(hashKey(queryKey), queryKey);
  }
}

function applyTaskSignals(batch: SignalBatch): void {
  batch.invalidate(tasksKeys.sidebarSummary, tasksKeys.openTaskCount);
  if (batch.everything("tasks:changed")) {
    batch.invalidate(["tasks"], ["attachmentCounts"], ["attachments"], ["comments"]);
    return;
  }
  // Patch only the rows that changed; a failed patch falls back to a full re-read.
  const taskIds = batch.ids("tasks:changed");
  batch.patches.push(
    patchTasks(taskIds).catch(() => refresh(["tasks"])),
    patchAttachmentCounts(taskIds).catch(() => refresh(["attachmentCounts"])),
  );
  for (const taskId of taskIds) {
    batch.invalidate(tasksKeys.attachments(taskId), tasksKeys.comments(taskId));
  }
}

function applyProjectSignals(batch: SignalBatch): void {
  batch.invalidate(
    tasksKeys.folders,
    tasksKeys.projects,
    tasksKeys.presets,
    tasksKeys.labels,
    tasksKeys.sidebarSummary,
    tasksKeys.openTaskCount,
    tasksKeys.bbProjects,
  );
  // Deleting a project or label rewrites tasks the signal does not name.
  if (batch.everything("projects:changed")) batch.invalidate(["tasks"]);
  else batch.invalidate(...projectTaskReads(batch.ids("projects:changed")));
}

function applyCommentSignals(batch: SignalBatch): void {
  if (batch.everything("comments:changed")) batch.invalidate(["comments"]);
  batch.invalidate(...batch.ids("comments:changed").map(tasksKeys.comments));
}

function applyThreadSignals(batch: SignalBatch): void {
  if (batch.everything("threads:changed")) batch.invalidate(["taskThreads"]);
  else batch.invalidate(...taskThreadReads(batch.ids("threads:changed")));
  batch.invalidate(tasksKeys.sidebarSummary);
}

async function applySignals(signals: readonly Signal[]): Promise<void> {
  const batch = new SignalBatch(signals);
  if (batch.any("tasks:changed")) applyTaskSignals(batch);
  if (batch.any("projects:changed")) applyProjectSignals(batch);
  if (batch.any("comments:changed")) applyCommentSignals(batch);
  if (batch.any("threads:changed")) applyThreadSignals(batch);
  // A change that does not name its tasks may delete or re-key rows no mounted query holds.
  if (batch.everything("tasks:changed") || batch.changesTaskKeys()) {
    batch.patches.push(reconcileRememberedTaskRecords());
  }
  await Promise.allSettled([...batch.patches, ...[...batch.stale.values()].map(refresh)]);
}

/**
 * Re-read everything the cache holds: active reads now, the rest on next use.
 * A read already in flight is superseded, so its late result cannot land.
 */
export async function refetchAll(): Promise<void> {
  try {
    // Query cancels in-flight reads that have data; a first read would be joined instead.
    await tasksQueryClient.cancelQueries({
      fetchStatus: "fetching",
      predicate: (query) => query.state.data === undefined,
    });
    // Inactive reads, such as a list behind an open task, refetch only on next use.
    await Promise.all([
      tasksQueryClient.invalidateQueries(),
      reconcileRememberedTaskRecords().catch(() => {}),
    ]);
  } finally {
    // The sweep already re-read failed subsets.
    useTasksUi.getState().advanceSync();
  }
}

/** The refresh control: one sweep at a time across every surface. */
export function refreshTasks(): void {
  const ui = useTasksUi.getState();
  if (ui.refreshing) return;
  ui.setRefreshing(true);
  void refetchAll().finally(() => useTasksUi.getState().setRefreshing(false));
}

/**
 * Whether the realtime connection has ever been up. A drop and recovery may
 * have missed signals, so it re-reads; the first connection does not.
 */
let connection: { state: PluginRealtimeConnectionState; established: boolean } | null = null;

function observeConnection(state: PluginRealtimeConnectionState): void {
  const previous = connection;
  if (previous === null) {
    connection = { state, established: state !== "connecting" };
    return;
  }
  if (previous.state === state) return;
  const recovered = state === "connected" && previous.established;
  connection = {
    state,
    established: previous.established || state === "connected" || state === "reconnecting",
  };
  if (recovered) void refetchAll();
}

/** Mount in every Tasks surface: it feeds realtime signals and reconnects into the shared cache. */
export function useTasksSync(): void {
  useRealtime("tasks:changed", (payload) => enqueue("tasks:changed", payload));
  useRealtime("projects:changed", (payload) => enqueue("projects:changed", payload));
  useRealtime("comments:changed", (payload) => enqueue("comments:changed", payload));
  useRealtime("threads:changed", (payload) => enqueue("threads:changed", payload));
  const connectionState = useRealtimeConnectionState();
  useEffect(() => observeConnection(connectionState), [connectionState]);
}

export function resetTasksSyncForTest(): void {
  if (batchTimer !== null) clearTimeout(batchTimer);
  batchTimer = null;
  pendingSignals = new Map();
  trailingRefreshes.clear();
  patching.clear();
  repatch.clear();
  connection = null;
}
