/**
 * What an issue's linked bb threads are doing: their live status, from bb, and
 * their pull requests, from Source Control's public keyed read
 * `statusForThread` (plugins/source-control/src/contract/rpc.ts). The contract
 * below mirrors only the methods called here, and leaves each row unparsed so
 * one row in an unknown shape fails only that thread, not the read.
 */
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

type SdkThread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type LiveStatus = "starting" | "working" | "idle" | "completed" | "failed" | "archived";

/**
 * A linked thread's live status from bb's thread row. Archived wins over the run
 * status; a deleted thread is terminal unless it last failed.
 */
export function liveStatusFromThread(thread: SdkThread): LiveStatus | undefined {
  // Loose checks: a partial thread row without the field reads as not archived.
  if (thread.archivedAt != null && thread.deletedAt == null) return "archived";
  if (thread.status === "error") return "failed";
  if (thread.deletedAt != null) return "completed";
  switch (thread.status) {
    case "pending":
    case "starting":
      return "starting";
    case "active":
    case "stopping":
      return "working";
    case "idle":
      return "idle";
    default:
      return undefined;
  }
}

const SOURCE_CONTROL_PLUGIN_ID = "source-control";
/** Source Control's `MAX_THREAD_KEYS`. */
const KEYS_PER_READ = 200;
const REFRESH_CONCURRENCY = 8;
/** One refresh's deadline: a sleeping host gives up its slot after this. */
const REFRESH_DEADLINE_MS = 8_000;
/** No refresh starts after this; threads still queued keep their stored row. */
const REFRESH_BUDGET_MS = 20_000;
/** How old a GitHub read may be before a one-off read asks for a new one. */
const FRESH_MS = 60_000;
/** Terminal or archived threads keep their stored row without waking hosts. */
const SKIP_REFRESH = new Set(["archived", "completed"]);

const threadIdSchema = z.string().min(1).max(128);
const sourceControlContract = defineRpcContract({
  statusForThread: {
    input: z.object({ keys: z.array(threadIdSchema).min(1).max(KEYS_PER_READ) }),
    output: z.record(z.string(), z.unknown()),
  },
  refreshThread: {
    input: z.object({ threadId: threadIdSchema }),
    output: z.unknown(),
  },
});
const pullRequestSchema = z.object({
  url: z.url(),
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(["open", "draft", "merged", "closed"]),
});
const statusRowSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("none") }),
  z.object({
    state: z.literal("change"),
    pullRequest: pullRequestSchema.nullable(),
    // Whether Source Control's GitHub read has run, and how it went; `at` is
    // when it last ran, in epoch milliseconds. Optional: a Source Control
    // without it reports a missing pull request as none.
    forge: z
      .object({
        state: z.enum(["unread", "read", "failed", "unsupported"]),
        at: z.number().nullable().optional(),
      })
      .optional(),
  }),
]);
type PullRequest = z.infer<typeof pullRequestSchema>;

/** One row's pull request, null for none, or undefined when it is not known. */
function pullRequestOf(row: unknown): PullRequest | null | undefined {
  const status = statusRowSchema.safeParse(row).data;
  if (status === undefined || status.state === "pending") return undefined;
  if (status.state === "none") return null;
  // A failed read keeps the last good pull request, so a known one still shows.
  if (status.pullRequest !== null) return status.pullRequest;
  const read = status.forge?.state;
  return read === "unread" || read === "failed" ? undefined : null;
}

/**
 * Whether to ask Source Control to read the thread again first: never read, or
 * read over a minute ago, whatever it found then (no pull request yet, closed,
 * failed). A merged one is final, a thread with no checkout has nothing to
 * read, and a repository without GitHub has none to find.
 */
function refreshDue(row: unknown, now: number): boolean {
  const status = statusRowSchema.safeParse(row).data;
  if (status === undefined) return false;
  if (status.state === "pending") return true;
  if (status.state === "none" || status.pullRequest?.state === "merged") return false;
  const { forge } = status;
  if (forge === undefined) return true;
  if (forge.state === "unsupported") return false;
  if (forge.state === "unread" || forge.at == null) return true;
  return now - forge.at >= FRESH_MS;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const inFlightRefreshes = new WeakMap<BbPluginApi, Map<string, Promise<void>>>();

function refreshThread(bb: BbPluginApi, threadId: string): Promise<void> {
  const inFlight = inFlightRefreshes.get(bb) ?? new Map<string, Promise<void>>();
  inFlightRefreshes.set(bb, inFlight);
  const existing = inFlight.get(threadId);
  if (existing !== undefined) return existing;
  const run = bb.sdk.plugins
    .callRpc({
      pluginId: SOURCE_CONTROL_PLUGIN_ID,
      method: "refreshThread",
      input: { threadId },
      outputSchema: sourceControlContract.refreshThread.output,
      signal: AbortSignal.timeout(REFRESH_DEADLINE_MS),
    })
    .then(
      () => undefined,
      (error: unknown) => {
        bb.log.debug(`pull request refresh failed for ${threadId}: ${errorMessage(error)}`);
      },
    )
    .finally(() => {
      inFlight.delete(threadId);
    });
  inFlight.set(threadId, run);
  return run;
}

/** Each thread's stored `statusForThread` row; a failed read leaves its threads out. */
async function readRows(bb: BbPluginApi, threadIds: readonly string[]) {
  const rows = new Map<string, unknown>();
  for (let start = 0; start < threadIds.length; start += KEYS_PER_READ) {
    const keys = threadIds.slice(start, start + KEYS_PER_READ);
    try {
      const read = await bb.sdk.plugins.callRpc({
        pluginId: SOURCE_CONTROL_PLUGIN_ID,
        method: "statusForThread",
        input: { keys },
        outputSchema: sourceControlContract.statusForThread.output,
      });
      for (const threadId of keys) rows.set(threadId, read[threadId]);
    } catch (error) {
      bb.log.debug(`pull request lookup failed: ${errorMessage(error)}`);
    }
  }
  return rows;
}

/**
 * The threads' pull requests, each once with its threads in the given order.
 * Source Control serves stored rows and keeps one current only while something
 * watches it, so an active thread whose GitHub read is missing or old is read
 * again first. Each refresh has its own deadline, so a sleeping host costs one
 * slot, not the whole read.
 */
export async function pullRequestsForThreads(
  bb: BbPluginApi,
  threads: readonly { threadId: string; liveStatus: string }[],
) {
  const threadIds = threads.map((thread) => thread.threadId);
  const rows = await readRows(bb, threadIds);
  const startedAt = Date.now();
  const stale = threads
    .filter(
      ({ threadId, liveStatus }) =>
        !SKIP_REFRESH.has(liveStatus) &&
        rows.has(threadId) &&
        refreshDue(rows.get(threadId), startedAt),
    )
    .map((thread) => thread.threadId);
  const queue = [...stale];
  const refreshNext = async (): Promise<void> => {
    const threadId = queue.shift();
    if (threadId === undefined) return;
    if (Date.now() - startedAt >= REFRESH_BUDGET_MS) return;
    await refreshThread(bb, threadId);
    return refreshNext();
  };
  if (stale.length > 0) {
    await Promise.all(Array.from({ length: REFRESH_CONCURRENCY }, refreshNext));
    for (const [threadId, row] of await readRows(bb, stale)) rows.set(threadId, row);
  }

  const byUrl = new Map<string, PullRequest & { threadIds: string[] }>();
  const unavailableThreadIds: string[] = [];
  for (const threadId of threadIds) {
    const pullRequest = pullRequestOf(rows.get(threadId));
    if (pullRequest === undefined) unavailableThreadIds.push(threadId);
    if (!pullRequest) continue;
    const existing = byUrl.get(pullRequest.url);
    if (existing) existing.threadIds.push(threadId);
    else byUrl.set(pullRequest.url, { ...pullRequest, threadIds: [threadId] });
  }
  return { pullRequests: [...byUrl.values()], unavailableThreadIds };
}
