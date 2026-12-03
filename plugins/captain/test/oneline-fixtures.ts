/**
 * Captain's queue, tasks, routines and Drive with the longest text the server
 * takes, for the one-line layout test (BBP-286) and for mocking the same reads
 * on a bb test instance.
 */
import type {
  AskItem,
  BlockedItem,
  HealthItem,
  NoteItem,
  QueueItem,
} from "../src/contract/queue.ts";
import { noteExpiresAt } from "../src/contract/queue.ts";
import type { CaptainTaskItem, DriveFileItem, RoutineRow } from "../src/contract/rpc.ts";
import { toShipPreview, type ShipSummary } from "../src/contract/ship.ts";
import type { Step } from "../src/contract/steps.ts";

export const CAPTAIN = "thr_oneline_captain";
export const NOW = Date.now();
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

// The longest text the server takes: an ask or note line is 80 characters,
// an option 12 columns, a step title 80, a step label 32, a routine name 80.
export const ASK =
  "Pick the cache backend for every studio build runner incl. WebGL and macOS jobs";
export const NOTE =
  "Convex P0 shipped with the auth bridge, CI wiring and the shared schema for all";
export const TASK_TITLE =
  "Convex P0: foundations, auth bridge, and the schema every later Convex task waits on";
export const KEY = "GAMESTUDIO-137";
export const DETAIL =
  "Builds re-download every dependency on each run. Redis is shared across the runners; SQLite keeps each runner's cache local and simple.";
export const OPTIONS = ["Redis shared", "SQLite local", "No cache yet"];

export const base = {
  task: KEY,
  since: NOW - 3 * DAY,
  snoozedUntil: null,
  skipOrder: null,
} as const;

export const ask = (id: string, overrides: Partial<AskItem>): AskItem => ({
  kind: "ask",
  key: `ask:${id}`,
  id,
  askKind: "decision",
  text: ASK,
  detail: DETAIL,
  options: OPTIONS,
  answer: null,
  ...base,
  ...overrides,
});

export const decision = ask("a1", {});
export const access = ask("a2", {
  askKind: "access",
  options: ["Grant access", "Not yet"],
  link: {
    url: "https://dashboard.convex.dev/t/game-studio/settings/deploy-keys",
    label: "Open deploy keys",
    bbBrowser: false,
  },
});
export const improve = ask("a3", { askKind: "improve", task: null });
export const plan = ask("a4", {
  askKind: "plan",
  options: ["Approve", "Request changes"],
  detail: [
    "## Plan: foundations, auth bridge and the shared schema",
    "",
    "1. Add the Convex project and the auth bridge that every later task depends on, with tests.",
    "2. Move the shared schema into one package and generate its types for every client.",
  ].join("\n"),
});

/** A 30-character confirm label with no spaces to break at (the reviewer's). */
export const CONFIRM_LABEL = "確認所有部署環境和審核步驟已完成並獲得專案管理員授權後繼續執行";

export const STEPS: Step[] = [
  {
    title: "Sign in to the Convex dashboard with the shared game studio team account",
    body: "Use the team account, not your own: the deploy key must belong to the team so CI can use it.",
    action: {
      kind: "link",
      url: "https://dashboard.convex.dev/login",
      label: "Open the Convex team dashboard",
    },
  },
  {
    title: "Create a project named game-studio-production in the EU region",
    action: { kind: "confirm", label: CONFIRM_LABEL },
  },
  {
    title: "Pick the deployment region the production database lives in from now on",
    action: { kind: "choice", options: ["Europe west", "US east coast"] },
  },
  {
    title: "Paste the production deploy key so CI can push the schema on every merge",
    action: { kind: "secret", name: "CONVEX_PRODUCTION_DEPLOY_KEY", env: ".env.local" },
  },
];
export const steps = ask("a5", { askKind: "access", options: [], steps: STEPS });

export const HEAD = "a".repeat(40);
export const shipSummary: ShipSummary = {
  path: "pr",
  head: HEAD,
  mergeBase: "b".repeat(40),
  targetBranch: "main",
  repo: "smsunarto/game-studio-production-monorepo",
  crewBranch: "scott/gamestudio-137-convex-p0-foundations-auth-bridge-schema",
  pr: {
    number: 12_345,
    title: "feat(convex): foundations, auth bridge, CI wiring and the shared schema",
    url: "https://github.com/smsunarto/game-studio/pull/12345",
    state: "open",
    baseBranch: "main",
    headSha: HEAD,
    headBranch: "scott/gamestudio-137-convex-p0-foundations-auth-bridge-schema",
    headOwner: "smsunarto",
  },
  verdict: "passed",
  reviewRounds: 2,
  note: null,
  commits: [
    {
      sha: "c".repeat(40),
      subject: "feat(convex): add the project, the auth bridge and its tests",
    },
    { sha: "d".repeat(40), subject: "refactor(schema): move the shared schema into one package" },
  ],
  commitsTruncated: false,
  files: Array.from({ length: 4 }, (_, index) => ({
    path: `apps/game-studio/src/convex/foundations/auth-bridge/very-long-module-name-${index}.ts`,
    previousPath: null,
    status: "modified" as const,
    additions: 120 + index,
    deletions: index,
    binary: false,
  })),
  filesTruncated: false,
  totalAdditions: 12_953,
  totalDeletions: 1_078,
  checks: {
    status: "passed",
    passed: 12,
    pending: 0,
    failed: 0,
    total: 12,
    items: [{ name: "Build, lint, test and React Doctor", state: "passed", url: null }],
  },
  checksCapturedAt: NOW - 10_000,
  checksStale: false,
  headMoved: null,
  unavailableReason: null,
  diffAvailable: true,
};
/** Two named checks failed: the badge lists them in its one-line label. */
export const failedChecksSummary: ShipSummary = {
  ...shipSummary,
  checks: {
    status: "failed",
    passed: 10,
    pending: 0,
    failed: 2,
    total: 12,
    items: [
      { name: "Build and validate packaged extensions on macOS arm64", state: "failed", url: null },
      { name: "Run smoke tests against packaged extensions on Ubuntu", state: "failed", url: null },
    ],
  },
};

export const ship = ask("a6", {
  askKind: "ship",
  text: `Ship ${KEY}: ${TASK_TITLE}`.slice(0, 80),
  options: ["Ship", "Hold"],
  detail: "Review passed.",
  head: HEAD,
  verdict: "passed",
  shipPath: "pr",
  ship: toShipPreview(shipSummary),
  captainProjectId: "proj_home",
});

export const blocked = (key: string, overrides: Partial<BlockedItem>): BlockedItem => ({
  kind: "blocked",
  key: `blocked:${key}`,
  threadId: "thr_crew",
  title: "Approve running the production database migration for every studio",
  interactionKind: "approval",
  role: "Implement",
  ...base,
  ...overrides,
});
export const secret = blocked("pint_secret", {
  interactionKind: "plugin",
  title: "Secrets for CONVEX_PRODUCTION_DEPLOY_KEY",
  secret: {
    names: ["CONVEX_PRODUCTION_DEPLOY_KEY", "CONVEX_PREVIEW_DEPLOY_KEY_FOR_PULL_REQUESTS"],
    purpose: "Deploy the production schema for every studio from CI on each merge",
    path: "/home/u/git/game-studio-production-monorepo/.env.local",
    count: 2,
  },
});
export const sudo = blocked("pint_sudo", {
  interactionKind: "plugin",
  title: "Run a command with sudo on the Dev PC",
  sudo: {
    command: "systemctl restart game-studio-production-build-runner.service --no-block",
    host: "Dev PC (host_7uiv6ynd3f)",
    purpose: "Restart the production build runner after the cache backend changed",
  },
});
export const planRequest = blocked("pint_plan", {
  interactionKind: "plan",
  title: "Plan for the Convex P0 foundations, auth bridge and shared schema",
  plan: "## Plan\n\n1. Add the Convex project and the auth bridge.\n2. Move the shared schema.",
});
export const form = blocked("pint_form", { interactionKind: "form" });
export const health: HealthItem = {
  kind: "health",
  key: "health:thr_crew",
  title: "Implement crew on GAMESTUDIO-137 stopped answering after its last turn",
  detail: "The thread errored with a provider overload three times in a row.",
  task: KEY,
  since: NOW - 2 * HOUR,
  action: { kind: "retry-thread", threadId: "thr_crew" },
  snoozedUntil: null,
  skipOrder: null,
};

export const note = (
  id: string,
  noteKind: NoteItem["noteKind"],
  overrides: Partial<NoteItem> = {},
) =>
  ({
    kind: "note",
    key: `note:${id}`,
    id,
    noteKind,
    text: NOTE,
    detail: DETAIL,
    task: KEY,
    since: NOW - 30 * MINUTE,
    messageSeq: 42,
    captainProjectId: "proj_home",
    seenAt: null,
    expiresAt: noteExpiresAt(noteKind, NOW - 30 * MINUTE, null),
    snoozedUntil: null,
    skipOrder: null,
    ...overrides,
  }) satisfies NoteItem;

export const task = (overrides: Partial<CaptainTaskItem>): CaptainTaskItem => ({
  key: KEY,
  title: TASK_TITLE,
  status: "in_progress",
  ready: false,
  crew: { threadId: "thr_crew", role: "Implement", state: "idle", since: NOW - 6 * DAY },
  updatedAt: NOW,
  ...overrides,
});
export const TASKS: CaptainTaskItem[] = [
  task({
    status: "in_review",
    ready: true,
    pullRequests: [{ number: 12_345, url: "https://github.com/smsunarto/game-studio/pull/12345" }],
  }),
  task({ key: "GAMESTUDIO-138", crew: { threadId: "thr_b", role: "Review", state: "working" } }),
  task({ key: "GAMESTUDIO-139", crew: null, status: "todo" }),
];

export const driveFile = (path: string): DriveFileItem => {
  const segments = path.split("/");
  return {
    path,
    name: segments.at(-1)!,
    folder: segments.length > 1 ? segments.slice(0, -1).join("/") : null,
    modifiedAt: NOW,
    excerpt: `# ${TASK_TITLE}\n\n${DETAIL}`,
  };
};
export const FILES = [
  driveFile("CAPTAIN.md"),
  driveFile("briefs/gamestudio-137-convex-p0-foundations-auth-bridge-and-schema.md"),
  driveFile("crew/gamestudio-137-convex-production-deploy-steps.json"),
];

export const routine = (overrides: Partial<RoutineRow>): RoutineRow => ({
  id: "r1",
  captainId: CAPTAIN,
  name: "Stalled crew sweep across every studio repo and the shared build runners",
  instruction: "Nudge each crew thread stalled over two hours.",
  schedule: { cron: "0 9 * * 1-5", timezone: "America/Argentina/ComodRivadavia" },
  automationId: "auto_1",
  createdAt: NOW,
  updatedAt: NOW,
  firedAt: null,
  deliveredAt: null,
  when: "Every weekday at 9:00 AM",
  automation: { enabled: true, nextRunAt: NOW + HOUR, lastRunAt: NOW - DAY },
  automationError: null,
  done: false,
  missed: false,
  lastRun: null,
  scheduleLoading: false,
  ...overrides,
});
export const ROUTINES = [
  routine({}),
  routine({
    id: "r2",
    name: "Friday digest of finished work still waiting on review or shipping",
    automation: { enabled: false, nextRunAt: null, lastRunAt: null },
  }),
];

export const emptyTasks = {
  tasks: [] as CaptainTaskItem[],
  total: 0,
  truncated: false,
  crewError: null,
  unavailable: [],
  owners: "ready" as const,
};

/** Every read the banner and the Overview make, over the given queue. */
export const PRESETS = [
  {
    key: "unreviewed-work-digest-for-every-studio",
    name: "Unreviewed work digest for every studio repo and the shared runners",
    description: "Weekdays at 4 PM: finished work still waiting on review or shipping.",
    cron: "0 16 * * 1-5",
    instruction: "List finished work waiting on review.",
  },
];

export function rpcFor(
  queue: {
    asks?: QueueItem[];
    crew?: QueueItem[];
    notes?: NoteItem[];
    routines?: RoutineRow[];
  },
  /** Reads that replace the defaults, such as a ship ask with failed checks. */
  overrides: Record<string, (input: never) => unknown> = {},
) {
  const listing = { ...emptyTasks, tasks: TASKS, total: TASKS.length };
  return {
    captains: () => ({ ids: [CAPTAIN] }),
    asks: () => ({ items: queue.asks ?? [] }),
    crew: () => ({ items: queue.crew ?? [], secretSteps: [] }),
    notes: () => ({ items: queue.notes ?? [] }),
    activeTasks: () => listing,
    tasks: () => listing,
    routines: () => ({ routines: queue.routines ?? ROUTINES, serverTimezone: "UTC" }),
    routinePresets: () => ({ presets: PRESETS }),
    routineRuns: () => ({
      runs: [
        {
          id: 2,
          routineId: "r1",
          trigger: "schedule" as const,
          status: "failed" as const,
          reason: "the Captain thread was busy with a turn for over ten minutes and timed out",
          at: NOW - HOUR,
        },
        {
          id: 1,
          routineId: "r1",
          trigger: "test" as const,
          status: "sent" as const,
          reason: null,
          at: NOW - DAY,
        },
      ],
    }),
    drive: () => ({
      total: 24,
      truncated: true,
      files: FILES,
      folder: { hostId: "host_server", path: "/storage/thr_captain" },
    }),
    defer: () => ({ snoozedUntil: null, skipOrder: null }),
    resolveAsk: () => ({ state: "answered", warnings: [] }),
    seeNote: () => ({ seenAt: NOW }),
    moveSteps: () => ({ progress: { at: 0, outcomes: STEPS.map(() => null) } }),
    shipReview: () => ({ summary: shipSummary, unavailableReason: null }),
    shipTaskTitle: () => ({ title: TASK_TITLE }),
    ...overrides,
  };
}
