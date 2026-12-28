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
  /** Source Control's stored row for the thread's own branch. */
  change:
    | { state: "none" | "pending" }
    | {
        state: "change";
        forge: "read" | "unread" | "failed" | "unsupported";
        pr: "draft" | "open" | "merged" | "closed" | null;
      };
}

export interface PastFamily {
  name: string;
  threads: [root: PastThread, ...children: PastThread[]];
  /** Every pull request a reply names, as GitHub reported it. */
  pullRequests: Record<string, "open" | "merged" | "closed">;
}

const merged = { state: "change", forge: "read", pr: "merged" } as const;

/** Three merged pull requests, one still open, and a form of open questions. */
const umbrellaReply = `The search is stopped, the three PRs are merged, and the display fix is up as [client #17](https://github.com/acme/client/pull/17) with CI green.

**Merged**
- **studio #6 and tools #66:** both are live, and CI on \`main\` passed.
- **client #14:** CI on \`main\` passed.

::source-control{pr="acme/client#17"}

::source-control-landed{prs="acme/studio#6 acme/tools#66 acme/client#14"}

## Your turn

The hosting question is repeated from my earlier form because it has a deadline.

\`\`\`ui
$fix = ""
$rebase = ""
Card("Next steps", [Form([
  Radio($fix, [{value: "⭐ Merge it", detail: "Both threads pick up the fix"}, {value: "Leave it open"}], label: "Display fix, client #17"),
  Radio($rebase, [{value: "⭐ Rebase it", detail: "Force-pushes its branch"}, {value: "Leave it"}], label: "studio #16, now in conflict")
])])
\`\`\`
`;

const umbrellaChild = (
  index: number,
  reply: string,
  change: PastThread["change"] = { state: "change", forge: "read", pr: null },
): PastThread => {
  const createdAt = ARCHIVED_AT - 25 * HOUR_MS + index;
  return {
    id: `thr_umbrella_${index}`,
    parentThreadId: "thr_umbrella",
    title: `Prompt ${index}`,
    createdAt,
    repliedAt: createdAt + index * 30 * MINUTE_MS,
    latestAttentionAt: createdAt,
    lastReadAt: createdAt,
    reply,
    change,
  };
};

const openPrReply = (...prs: string[]) =>
  `I opened ${prs.length} PRs and all of them pass CI.\n\n${prs
    .map((pr) => `::source-control{pr="${pr}"}`)
    .join("\n")}\n`;
const formReply = `There are four PRs to close.

## Your turn

\`\`\`ui
$close = []
Card("Cleanup", [Form([Checklist($close, ["#1", "#2"], label: "Close which PRs?")])])
\`\`\`
`;

/** The root's own list had merged; its ten subthreads went in the same second. */
export const umbrella: PastFamily = {
  name: "an umbrella thread whose reply ends in a form, with ten subthreads",
  threads: [
    {
      id: "thr_umbrella",
      parentThreadId: null,
      title: "🚀 Run every prompt in its own subthread",
      createdAt: ARCHIVED_AT - 25 * HOUR_MS,
      repliedAt: ARCHIVED_AT - 4 * MINUTE_MS,
      latestAttentionAt: ARCHIVED_AT - 4 * MINUTE_MS,
      lastReadAt: ARCHIVED_AT - 3 * MINUTE_MS,
      reply: umbrellaReply,
      change: merged,
    },
    umbrellaChild(1, formReply),
    umbrellaChild(2, "Both machines now keep six months of history."),
    umbrellaChild(3, openPrReply("acme/studio#2", "acme/backend#8")),
    umbrellaChild(4, "The search is running in its own thread."),
    umbrellaChild(5, formReply),
    umbrellaChild(6, "The PR is open: https://github.com/acme/tools/pull/57", {
      state: "change",
      forge: "read",
      pr: "open",
    }),
    umbrellaChild(7, formReply),
    umbrellaChild(8, openPrReply("acme/studio#1", "acme/engine#13"), { state: "pending" }),
    umbrellaChild(9, "Agents spent 220 hours blocked on shell commands."),
    umbrellaChild(10, formReply),
  ],
  pullRequests: {
    "acme/studio#1": "open",
    "acme/studio#2": "open",
    "acme/studio#6": "merged",
    "acme/backend#8": "open",
    "acme/engine#13": "open",
    "acme/client#14": "merged",
    "acme/client#17": "open",
    "acme/tools#57": "open",
    "acme/tools#66": "merged",
  },
};

/** Four merged, one draft waiting on the user, and two decision buttons. Never read. */
export const stack: PastFamily = {
  name: "a merged stack whose reply waits on the user and ends in buttons",
  threads: [
    {
      id: "thr_stack",
      parentThreadId: null,
      title: "🚀 Merge the sign-in stack",
      createdAt: ARCHIVED_AT - 104 * MINUTE_MS,
      repliedAt: ARCHIVED_AT - 190_000,
      latestAttentionAt: ARCHIVED_AT - 190_000,
      lastReadAt: ARCHIVED_AT - 91 * MINUTE_MS,
      reply: `Wave 2 is merged except PR 8, which is open as a draft because it needs a package that isn't published yet.

::source-control-landed{prs="acme/engine#13 acme/backend#14 acme/client#6"}
::source-control{pr="acme/tools#50"}

## Your turn

To unblock PR 8, add the npm token below.

\`\`\`ui
Card("PR 8", [Waiting([{what: "Add a publish token to engine", on: "you"}])])
Card("Next", [Button("⭐ Release to shared dev"), Button("Leave it merged for now")])
\`\`\`
`,
      change: merged,
    },
  ],
  pullRequests: {
    "acme/engine#13": "merged",
    "acme/backend#14": "merged",
    "acme/client#6": "merged",
    "acme/tools#50": "open",
  },
};

/** Everything listed had merged; whether to deploy it was still open. Never read. */
export const undeployed: PastFamily = {
  name: "fully merged work whose reply asks whether to deploy",
  threads: [
    {
      id: "thr_undeployed",
      parentThreadId: null,
      title: "🚀 Run combat from shared rules",
      createdAt: ARCHIVED_AT - 49 * HOUR_MS,
      repliedAt: ARCHIVED_AT - 158_000,
      latestAttentionAt: ARCHIVED_AT - 158_000,
      lastReadAt: ARCHIVED_AT - 19 * MINUTE_MS,
      reply: `All four pull requests are merged, but the dev server isn't deployed yet.

::source-control-landed{prs="acme/engine#14 acme/backend#9 acme/client#5 acme/client#1"}

## Your turn

Merging doesn't deploy the backend.

\`\`\`ui
Card("Deploy the dev server", [Button("⭐ Deploy to dev"), Button("Leave dev as it is")])
\`\`\`
`,
      change: merged,
    },
  ],
  pullRequests: {
    "acme/engine#14": "merged",
    "acme/backend#9": "merged",
    "acme/client#5": "merged",
    "acme/client#1": "merged",
  },
};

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
        change: merged,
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
        change: { state: "none" },
        ...child,
      },
    ],
    pullRequests: { "acme/client#30": "merged", "acme/client#31": "open" },
  };
}

/** bb's list row for a past thread. */
export function pastRow(thread: PastThread) {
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
  const cascade = (threadId: string) =>
    family.threads
      .filter((thread) => thread.parentThreadId === threadId)
      .map(({ id }) => id)
      .concat(unlisted);
  const live = () => rows.filter((row) => !archived.includes(row.id));
  const sdk = {
    threads: {
      sidebarPage: async () => ({ nextCursor: null, threads: live() }),
      list: async ({ threadIds }: { threadIds?: readonly string[] }) =>
        live().filter((row) => threadIds?.includes(row.id) ?? true),
      experimental_listCascade: async ({ threadIds }: { threadIds: readonly string[] }) => ({
        threads: threadIds.map((threadId) => ({ threadId, cascadeThreadIds: cascade(threadId) })),
      }),
      output: async ({ threadId }: { threadId: string }) => ({
        output: byId.get(threadId)?.reply ?? null,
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
        const { keys = [], prs = [] } = input as {
          keys?: string[];
          prs?: { owner: string; repo: string; number: number }[];
        };
        if (method === "prWatches")
          return Object.fromEntries(keys.map((id) => [id, { watches: [] }]));
        if (method === "refreshThread") return { ok: true };
        if (method === "statusForThread")
          return Object.fromEntries(keys.map((id) => [id, statusRow(byId.get(id)!.change)]));
        if (method === "landedCard") {
          const states = prs.map((ref) => ({
            ref,
            state: family.pullRequests[`${ref.owner}/${ref.repo}#${ref.number}`],
          }));
          return states.every(({ state }) => state !== undefined)
            ? { ok: true, landed: { prs: states, commits: [] } }
            : { ok: false, message: "Not found", away: false };
        }
        throw new Error(`Unexpected Source Control call ${method}`);
      },
    },
  };
  return { archived, rows, unlisted, sdk };
}

function statusRow(change: PastThread["change"]) {
  if (change.state !== "change") return change;
  return {
    state: "change",
    forge: { state: change.forge },
    pullRequest: change.pr && { number: 1, state: change.pr },
  };
}
