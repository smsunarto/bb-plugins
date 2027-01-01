/**
 * Threads the merge rule archived minutes after their last reply, in December
 * 2026, rebuilt from their event logs. Ids, names, repositories and prose are
 * made up. The times (relative to the archive), the family shape, and each
 * reply's cards, headings and controls are as they were.
 */
import { makeThreadResponse } from "@get-bb/plugin-sdk/testing";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** When bb archived each thread; every other time counts back from it. */
export const ARCHIVED_AT = 1_800_000_000_000;

export interface PastThread {
  id: string;
  parentThreadId: string | null;
  title: string;
  createdAt: number;
  /** The turn's end: bb moves this when a thread goes idle. */
  repliedAt: number;
  /** bb leaves a child's attention at its creation when its turn completes. */
  latestAttentionAt: number;
  lastReadAt: number | null;
  reply: string;
  /** The pull request of the thread's own branch, or why there is none to read. */
  change: "open" | "merged" | "closed" | "no pull request" | "no repository" | "not read";
}

export interface PastFamily {
  name: string;
  threads: [root: PastThread, ...children: PastThread[]];
}

/** A finished root over one child: `child` says what that child leaves open. */
export function familyWith(child: Partial<PastThread>): PastFamily {
  const createdAt = ARCHIVED_AT - 5 * HOUR_MS;
  return {
    name: "a finished thread with one subthread",
    threads: [
      {
        id: "thr_root",
        parentThreadId: null,
        title: "🚀 Tidy the settings page",
        createdAt,
        repliedAt: ARCHIVED_AT - HOUR_MS,
        latestAttentionAt: ARCHIVED_AT - HOUR_MS,
        lastReadAt: ARCHIVED_AT - 30 * MINUTE_MS,
        reply: `The page is tidy.\n\n::source-control-landed{prs="acme/client#30"}\n`,
        change: "merged",
      },
      {
        id: "thr_child",
        parentThreadId: "thr_root",
        title: "Check the phone layout",
        createdAt,
        repliedAt: ARCHIVED_AT - 2 * HOUR_MS,
        latestAttentionAt: createdAt,
        lastReadAt: createdAt,
        reply: "The phone layout is fine.",
        change: "no repository",
        ...child,
      },
    ],
  };
}

/** bb's list row for a past thread. */
function pastRow(thread: PastThread) {
  return {
    ...makeThreadResponse({
      id: thread.id,
      parentThreadId: thread.parentThreadId,
      title: thread.title,
      createdAt: thread.createdAt,
      updatedAt: thread.repliedAt,
      latestAttentionAt: thread.latestAttentionAt,
      lastReadAt: thread.lastReadAt,
    }),
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    hasPendingInteraction: false,
    queuedWork: "none" as const,
    statusChangedAt: thread.repliedAt,
  };
}

/**
 * bb and Source Control as they would answer for `family`. A test changes a
 * row in `rows`, or replaces one of `sdk`'s methods, to say what differs.
 */
export function pastWorld(family: PastFamily) {
  const archived: string[] = [];
  const rows = family.threads.map(pastRow);
  const byId = new Map(family.threads.map((thread) => [thread.id, thread]));
  /** Children bb archives with their parent that its list doesn't show. */
  const unlisted: string[] = [];
  /** The messages waiting anywhere in bb. */
  const queue: object[] = [];
  const under = (threadId: string): string[] =>
    family.threads
      .filter((thread) => thread.parentThreadId === threadId)
      .flatMap(({ id }) => [id].concat(under(id)));
  const cascade = (threadId: string) => [...under(threadId), ...unlisted];
  const live = () => rows.filter((row) => !archived.includes(row.id));
  const sdk = {
    threads: {
      sidebarPage: async () => ({ nextCursor: null, threads: live() }),
      list: async (args: { threadIds?: readonly string[]; originPluginId?: string }) =>
        live().filter(
          (row) =>
            (args.threadIds?.includes(row.id) ?? true) &&
            (args.originPluginId === undefined || row.originPluginId === args.originPluginId),
        ),
      queue: { list: async () => queue },
      experimental_listCascade: async ({ threadIds }: { threadIds: readonly string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: cascade(threadId) })),
      }),
      output: async ({ threadId }: { threadId: string }) => ({
        output: byId.get(threadId)?.reply ?? null,
      }),
      get: async ({ threadId }: { threadId: string }) => ({
        id: threadId,
        environment: { isGitRepo: false } as { isGitRepo?: boolean } | null,
      }),
      archive: async ({ threadId }: { threadId: string }) => {
        const ids = [threadId, ...cascade(threadId)];
        archived.push(...ids);
        return { ok: true as const, archivedThreadIds: ids };
      },
    },
    plugins: {
      list: async () => ({
        plugins: [{ id: "source-control", enabled: true, status: "running" }],
      }),
      callRpc: async ({ method, input }: { method: string; input?: unknown }) => {
        const { keys = [] } = input as { keys?: string[] };
        if (method === "prWatches")
          return Object.fromEntries(keys.map((id) => [id, { watches: [] }]));
        if (method === "refreshThread") return { ok: true };
        if (method === "changeForThread")
          return Object.fromEntries(keys.map((id) => [id, changeRow(byId.get(id)!.change)]));
        throw new Error(`Unexpected Source Control call ${method}`);
      },
    },
  };
  return { archived, rows, unlisted, queue, sdk };
}

/** Later than any time a test asks at, so a read counts as made now. */
const JUST_READ = 4_000_000_000_000;

/** Source Control's `changeForThread` row: a checkout and GitHub, both read now. */
function changeRow(change: PastThread["change"]) {
  if (change === "not read") return { state: "pending" };
  if (change === "no repository") return { state: "none", reason: "Not a git repository." };
  const value = change === "no pull request" ? null : { state: change };
  return {
    state: "checkout",
    key: "gh:acme/client:acme:work",
    branch: "work",
    local: {
      read: { at: JUST_READ, value: { stacks: [{ branches: [{ name: "work" }] }] } },
      problem: null,
    },
    forge: { read: { at: JUST_READ, value }, problem: null },
  };
}
