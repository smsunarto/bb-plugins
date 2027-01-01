/**
 * A fake bb for Captain's tests: the SDK harness, a real thread-storage
 * directory on disk, and in-memory stand-ins for the Tasks and push RPCs that
 * record what they were sent. Not imported by the server.
 */
import { run } from "./run.ts";
import type { BbPluginApi, MessageDispatchHookDecision } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeHostResponse,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect } from "vite-plus/test";
import type { ShipSummary } from "../src/core/ship.ts";
import type { ROUTINE_ENV } from "../src/server/automations-client.ts";
import { EMPTY_CHECKS, tipOf, type ShipDataProvider } from "../src/server/forge.ts";
import { start, type StartOptions } from "../src/server/server.ts";
import type { Store } from "../src/server/store.ts";
import type { Role } from "../src/core/roles.ts";
import {
  readSettings,
  roleSources,
  settingsFor,
  type Settings,
} from "../src/server/role-settings.ts";
import { capabilities, wireName, type Method } from "../src/server/tasks-v2-contract.ts";

export const SERVER_HOST = "host_server";
export const MAC_HOST = "host_mac";

type Rec = Record<string, unknown>;
type AnyRec = Record<string, any>;
type Hold = Promise<void> | null;
type Team = { id: string; name: string; prefix: string; linkedBbProjectId: string | null };
type PrState = "open" | "draft" | "merged" | "closed";
type FakePr = { url: string; number: number; title: string; state: PrState; threadIds: string[] };
type FakeSdk = NonNullable<NonNullable<Parameters<typeof createFakePluginHost>[0]>["sdk"]>;
type CompareResult = Awaited<ReturnType<ShipDataProvider["readCompare"]>>;
type ProviderStatus = Awaited<
  ReturnType<BbPluginApi["sdk"]["system"]["providerStates"]>
>["providers"][number]["status"];
type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] & {
  originPluginId?: string | null;
};

// jsdom has a URL of its own, which node refuses.
const SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "../skills");
const BB_PROJECTS = [
  { id: "proj_plugins", name: "bb-plugins" },
  { id: "proj_rampage", name: "rampage" },
] as const;
const DEFAULT_PAGE = { historySnapshot: "snap_1", olderCursor: null, olderRowsSourceSeqEnd: null };
const NEVER = new Promise<void>(() => {});
const httpError = (msg: string, status?: number, code?: string) =>
  Object.assign(new Error(msg), status && { status }, code && { code });

/** The manifest skill names, read from each SKILL.md's frontmatter as bb reads them. */
const manifestSkillIds = () =>
  fs
    .readdirSync(SKILLS_DIR)
    .filter((e) => fs.statSync(join(SKILLS_DIR, e)).isDirectory())
    .map((e) => {
      const m = /^name:\s*(.+)$/mu.exec(fs.readFileSync(join(SKILLS_DIR, e, "SKILL.md"), "utf8"));
      if (!m?.[1]) throw new Error(`skills/${e}/SKILL.md has no name`);
      return m[1].trim();
    });

const defaultListFields = () => ({
  queuedWork: "none" as "none" | "waiting" | "failed",
  hasPendingInteraction: false,
  environmentIsWorktree: null as boolean | null,
  environmentHostId: null as string | null,
  environmentBranchName: null as string | null,
  activity: {
    activeBackgroundAgentCount: 0,
    activeBackgroundCommandCount: 0,
    activePlanModeCount: 0,
    activeWorkflowCount: 0,
  },
});
type Thread = ReturnType<typeof makeThreadResponse> & ReturnType<typeof defaultListFields>;
const makeThread = (ov: Partial<Thread>): Thread =>
  ({ ...defaultListFields(), ...makeThreadResponse(ov) }) as Thread;

export type FakeTask = {
  id: string;
  projectId?: string;
  key: string;
  title: string;
  status: string;
  updatedAt: string;
  description?: string;
  priority?: string;
  parentTaskId?: string | null;
  formerKeys?: string[];
};
export type FakeTaskThread = {
  id: string;
  taskId: string;
  threadId: string;
  presetName: string | null;
  liveStatus: string;
  attachedAt: string;
  updatedAt: string;
};
export type FakeComment = {
  id: string;
  taskId: string;
  body: string;
  authorName: string;
  /** `bot` is the bb app's own comment; a person or another app wrote the rest. */
  actorKind?: "bot" | "user";
  createdAt: string;
};
export type FakeOptions = Omit<StartOptions, "captainsDir" | "now"> & {
  linear?: (method: string, input: AnyRec) => unknown;
  /** The Linear teams bb may use, each mapped to one bb project. */
  teams?: Team[];
  v2?: import("./tasks-v2-fake.ts").V2Fake;
  pushDown?: boolean;
  metadataDown?: boolean;
  queueSendDown?: boolean;
  metadataDelayMs?: number;
  pluginHold?: boolean;
  noProjectFolders?: boolean;
  /** Data and threads an earlier Captain left, put in place before this one first starts. */
  before?: (host: ReturnType<typeof hostHelpers>) => void;
};

export const makeCompare = (head: string, ov: Partial<CompareResult> = {}): CompareResult => ({
  mergeBase: "0".repeat(40),
  commits: [{ sha: head, subject: "stub commit" }],
  commitsTruncated: false,
  files: [],
  filesTruncated: false,
  totalAdditions: 0,
  totalDeletions: 0,
  ...ov,
});

const asyncNull = async () => null;
export const makeShipProvider = (ov: Partial<ShipDataProvider> = {}): ShipDataProvider => ({
  readRepoInfo: async (n) => ({
    nameWithOwner: n,
    isFork: false,
    parent: null,
    defaultBranch: "main",
  }),
  readPullRequest: asyncNull,
  async readPullRequestTip(repo, { number }, signal) {
    return tipOf(repo, number, await this.readPullRequest(repo, number, signal));
  },
  findPullRequestForHead: asyncNull,
  readCompare: async (_r, _b, head) => makeCompare(head),
  readChecks: async () => EMPTY_CHECKS,
  readBranchHead: asyncNull,
  readBaseMove: async () => "clean",
  hasCommit: async () => true,
  ...ov,
});

const noopShipDataProvider = (prs: Map<string, FakePr[]>) =>
  makeShipProvider({
    readBranchHead: async (_, branch) => (branch === "main" ? "b" : "a").repeat(40),
    readPullRequest: async (_r, num) => {
      const hit = [...prs.values()].flat().find((pr) => pr.number === num);
      if (!hit) return null;
      const { number, title, url, state } = hit;
      return { number, title, url, state, baseBranch: "main", headSha: null };
    },
  });

export type FakeProvider = {
  id: string;
  available: boolean;
  permissionModes: string[];
  reportsHealth?: boolean;
};
export type FakeProviderCatalogEntry = {
  id: string;
  enabled: boolean;
  pluginEnabled: boolean;
  pluginName: string;
};
export type FakeProviderState = {
  providerId: string;
  status: ProviderStatus;
  loginCommand?: string | null;
  localLoginCommand?: string | null;
  statusMessage?: string | null;
};

const ALL_MODES = ["accept-edits", "auto", "full"];
const DEFAULT_PROVIDERS = [
  ["claude-code", ALL_MODES, "Claude Code provider"],
  ["codex", ALL_MODES, "Codex provider"],
  ["acp-antigravity", ["accept-edits", "full"], "Antigravity (ACP)"],
  ["antigravity", ALL_MODES, "Antigravity"],
] as const;

export type FakePool = {
  routing: Record<string, boolean>;
  accounts: {
    provider: string;
    enabled: boolean;
    status: string;
    familyWeekly?: Record<string, { utilization: number; resetAt: number; status: string } | null>;
  }[];
} | null;

export const queuedRow = (
  id: string,
  text: string,
  waitingOn: { kind: string; pluginId?: string; reason?: string },
) => ({
  id,
  text,
  state: waitingOn.kind === "time" ? "scheduled" : "queued",
  content: [{ type: "text" as const, text, mentions: [] as [] }],
  waitingOn,
  // Captain queued it, as the user's own; its send says so when a thread speaks.
  initiator: "user" as "user" | "agent",
  senderThreadId: null as string | null,
  origin: "plugin" as const,
  originPluginId: "captain",
  payload: { kind: "inline" as const },
});
type QueuedRow = ReturnType<typeof queuedRow>;

export type FakeAutomation = {
  id: string;
  projectId: string;
  name: string;
  enabled: boolean;
  trigger: { triggerType: string; cron?: string; timezone?: string; runAt?: number };
  execution: { mode: string; script?: string; env?: Record<string, string> };
  runs: { id: string; trigger: "schedule" | "manual" }[];
  /** A cron's next run, when a test cares. */
  nextRunAt?: number;
  running?: boolean;
};

const autoStatus = ({ id, enabled, trigger, nextRunAt, running }: FakeAutomation) => ({
  id,
  enabled,
  nextRunAt: enabled ? (trigger.runAt ?? nextRunAt ?? 1_900_000_000_000) : null,
  lastRunAt: null,
  lastRunStatus: running ? "running" : null,
  lastError: null,
});
const autoWithExec = (r: FakeAutomation) =>
  Object.assign(autoStatus(r), { name: r.name, execution: r.execution });

/** bb Automations as Captain calls it: create, update, get, pause, resume, run, delete, list. */
function fakeAutomations(now: () => number = Date.now) {
  const rows = new Map<string, FakeAutomation>();
  let [next, runs] = [0, 0];
  const state = {
    rows,
    down: false,
    refuseCreate: null as string | null,
    onRun: null as null | ((row: FakeAutomation, runId: string) => Promise<void> | void),
    calls: [] as { method: string; input: unknown }[],
    failNext: new Set<string>(),
    gate: null as { until: Promise<void>; methods?: ReadonlySet<string> } | null,
    inFlight: 0,
  };
  const find = ({ automationId, projectId }: AnyRec) => {
    const r = rows.get(String(automationId));
    if (!r || r.projectId !== projectId) throw new Error("Automation not found");
    return r;
  };
  const setEnabled = (i: AnyRec, enabled: boolean) => {
    const r = find(i);
    return ((r.enabled = enabled), autoStatus(r));
  };
  const handlers: Record<string, (i: AnyRec) => unknown> = {
    create: ({ projectId, name, enabled, trigger, execution }) => {
      if (state.refuseCreate !== null) throw new Error(state.refuseCreate);
      const r: FakeAutomation = {
        id: `auto_${++next}`,
        projectId: String(projectId),
        name: String(name),
        enabled: enabled !== false,
        trigger,
        execution,
        runs: [],
      };
      return (rows.set(r.id, r), autoStatus(r));
    },
    update: (i) => {
      const r = find(i);
      if (i.name !== undefined) r.name = String(i.name);
      if (i.trigger !== undefined) r.trigger = i.trigger;
      return autoStatus(r);
    },
    get: (i) => autoWithExec(find(i)),
    pause: (i) => setEnabled(i, false),
    resume: (i) => setEnabled(i, true),
    delete: (i) => (rows.delete(find(i).id), { ok: true }),
    run: (i) => {
      const r = find(i);
      const run = { id: `arun_${++runs}`, trigger: "manual" as const };
      r.runs.push(run);
      setTimeout(() => void state.onRun?.(r, run.id), 0);
      return { run: { ...run, status: "running", startedAt: 1 } };
    },
    list: (i) => [...rows.values()].filter((r) => r.projectId === i.projectId).map(autoWithExec),
  };
  async function call(method: string, input: AnyRec): Promise<unknown> {
    state.calls.push({ method, input });
    if (state.gate && (state.gate.methods?.has(method) ?? true)) {
      state.inFlight++;
      try {
        await state.gate.until;
      } finally {
        state.inFlight--;
      }
    }
    if (state.down) throw new Error("plugin automations is not running");
    if (state.failNext.delete(method)) throw new Error(`${method} failed once`);
    if (input.trigger?.runAt !== undefined && input.trigger.runAt <= now())
      throw new Error("One-shot run time must be in the future");
    const handler = method.startsWith("automations_") ? handlers[method.slice(12)] : undefined;
    if (!handler) throw new Error(`unexpected Automations method ${method}`);
    return handler(input);
  }
  return Object.assign(state, { call });
}

/**
 * A Captain's own `captain_id` keys its rows and means nothing outside the store:
 * bb, the CLI, the app and other plugins all name a Captain by its thread.
 */
const leakedIds: string[] = [];
function watchIds<T>(where: string, value: T): T {
  const id = /\bcap_[0-9A-Za-z]+/u.exec(JSON.stringify(value) ?? "")?.[0];
  if (id !== undefined) leakedIds.push(`${where}: ${id}`);
  return value;
}
afterEach(() => expect(leakedIds.splice(0)).toEqual([]));

const built: { root: string; dispose(): Promise<void> }[] = [];
// Closing each host's database waits for the disk, and one file builds up to 76 hosts.
afterAll(async () => {
  await Promise.all(
    built.splice(0).map(async ({ root, dispose }) => {
      await dispose().catch(() => undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }),
  );
}, 60_000);

async function waitGate(gate: Hold, signal?: AbortSignal): Promise<void> {
  if (!gate) return;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  if (!signal) return gate;
  let onAbort!: () => void;
  try {
    await Promise.race([
      gate,
      new Promise<never>((_, rej) => {
        onAbort = () => rej(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => void (resolve = done));
  return { promise, resolve };
}

type FakeEvent = {
  type: string;
  createdAt: number;
  data: unknown;
  scope?: { kind: string; turnId?: string };
};
type FakeTimeline = {
  rows: unknown[];
  timelinePage?: { olderCursor: { anchorId: string; anchorSeq: number } | null };
  activeThinking?: unknown;
  activeWorkflows?: { turnId?: string | null }[];
  activeBackgroundCommands?: { turnId?: string | null }[];
};

const findBy = <T>(items: readonly T[], pred: (item: T) => boolean, msg: string): T => {
  const hit = items.find(pred);
  if (hit === undefined) throw new Error(msg);
  return hit;
};
const byId = <T extends { id: unknown }>(items: readonly T[], id: unknown, label: string) =>
  findBy(items, (e) => e.id === id, `${label} not found`);
const listOf = <T>(m: Map<string, T[]>, k: string) => m.get(k) ?? [];
const mapPush = <T>(m: Map<string, T[]>, k: string, item: T) => {
  const list = listOf(m, k);
  return (list.push(item), m.set(k, list), item);
};
const mapFilter = <T>(m: Map<string, T[]>, k: string, pred: (item: T) => boolean) =>
  m.set(k, listOf(m, k).filter(pred));
const metaKey = (threadId: string, pluginId: string) => `${threadId} ${pluginId}`;
const hostBox = <T>(value: T[] | null) => ({ value, byHost: {} as Record<string, T[] | null> });

function createFakeHostState(opt: FakeOptions, root: string) {
  let [clock, serial, tick] = [1_000, 0, 0];
  return {
    int: {
      opt,
      iso: () => new Date(clock).toISOString(),
      next: () => ++serial,
      folderLimit: 64,
      server: null as Awaited<ReturnType<typeof start>> | null,
      /** Captain's own `message.dispatch` hook, as bb runs it before a plugin's send. */
      dispatch: async (
        _thread: Thread,
        _sender: string | null,
        _text: string,
      ): Promise<MessageDispatchHookDecision | undefined> => undefined,
    },
    root,
    storageRoot: join(root, "thread-storage"),
    captainsDir: join(root, "Captains"),
    now: () => (clock += tick),
    setNow: (at: number) => void (clock = at),
    /** From now on each read of the clock moves it on, as a real one does; it is frozen else. */
    runClock: () => void (tick = 5),
    tasks: {
      projects: structuredClone(opt.teams ?? DEFAULT_TEAMS),
      calls: [] as { method: string; input: unknown }[],
      tasks: [] as FakeTask[],
      taskThreads: [] as FakeTaskThread[],
      pullRequests: new Map<string, FakePr[]>(),
      unavailablePullRequestThreads: new Map<string, string[]>(),
      attachments: new Map<string, { id: string; fileName: string }[]>(),
      comments: [] as FakeComment[],
      attachMode: "ok" as "ok" | "hang" | "hang-unattached",
      onComment: undefined as ((body: string) => Promise<void> | void) | undefined,
      down: false,
      failing: new Set<string>(),
      staleTaskPages: 0,
      createTaskHangs: false,
    },
    spawn: {
      mode: "ok" as "ok" | "refuse",
      error: null as Error | null,
      /** Crew threads asked for, counted across plugin reloads. */
      asked: 0,
      /** Runs before bb creates a crew thread, as its server's own checks do. */
      beforeCreate: undefined as (() => Promise<void> | void) | undefined,
      onSpawn: undefined as ((threadId: string) => Promise<void> | void) | undefined,
    },
    /** Runs around every call Captain makes to bb. Throwing before it is a refusal, after it a lost answer. */
    sdkGate: {
      before: null as null | ((path: string) => void),
      after: null as null | ((path: string) => void),
    },
    pushes: [] as { method: string; input: unknown }[],
    sent: [] as { threadId: string; text: string; mode: string; senderThreadId?: string }[],
    permissionModes: new Map<string, "accept-edits" | "auto" | "full">(),
    sendFails: new Set<string>(),
    loseSendReply: new Set<string>(),
    refusedSenders: new Set<string>(),
    interactions: new Map<string, unknown[]>(),
    pool: { status: { routing: {}, accounts: [] } as FakePool },
    retryDecisions: new Map<string, unknown>(),
    events: new Map<string, FakeEvent[]>(),
    eventsFail: new Set<string>(),
    eventsHang: new Set<string>(),
    /** How long each read of events takes, as on a loaded machine. */
    eventsDelay: { ms: 0 },
    timelines: new Map<string, FakeTimeline>(),
    timelineHold: { gate: null as Hold, onCall: undefined as (() => void) | undefined },
    archiveFails: new Set<string>(),
    threads: new Map<string, Thread>(),
    providerList: hostBox<FakeProvider>(
      DEFAULT_PROVIDERS.map(([id, m]) => ({ id, available: true, permissionModes: [...m] })),
    ),
    providerCatalog: {
      value: DEFAULT_PROVIDERS.map(([id, , pluginName]) => ({
        id,
        enabled: true,
        pluginEnabled: true,
        pluginName,
      })) as FakeProviderCatalogEntry[] | null,
    },
    providerStates: {
      ...hostBox<FakeProviderState>(
        DEFAULT_PROVIDERS.map(([providerId]) => ({ providerId, status: "ready" })),
      ),
      hold: null as Hold,
    },
    projectSources: new Map<string, { hostId: string; isDefault: boolean; path?: string }[]>(),
    createdProjects: new Map<string, { id: string; name: string; hostId: string }>(),
    deletedProjects: new Set<string>(),
    projectFolders: new Map<string, { id: string; path: string; sourceId: string }[]>(),
    goneSources: new Set<string>(),
    projectKinds: new Map<string, "standard" | "personal">(),
    projectBranches: new Map<string, string | null>(),
    connectedHosts: new Set<string>([SERVER_HOST]),
    projectRead: { wait: undefined as (() => Promise<void>) | undefined },
    sdkFailing: new Set<string>(),
    crewSnapshotHold: { gate: null as Hold, afterCapture: null as Hold },
    interactionGetHold: { gate: null as Hold, waiting: 0 },
    interactionListHolds: new Map<string, Promise<void>>(),
    browserSessions: new Map<string, Rec[]>(),
    metadata: new Map<string, Rec>(),
    queued: new Map<string, QueuedRow[]>(),
    busy: new Set<string>(),
    threadHolds: { get: null as Hold, send: null as Hold, list: null as Hold },
    /** Captains whose crew bb fails to list. */
    unlisted: new Set<string>(),
    threadFaults: { list: null as unknown, send: null as unknown, get: null as unknown },
    automations: fakeAutomations(() => clock),
    released: [] as { threadId: string; marked: boolean; registered: boolean }[],
  };
}

type FakeHostState = ReturnType<typeof createFakeHostState>;

const failIf = (s: FakeHostState, key: string) => {
  if (s.sdkFailing.has(key)) throw new Error(`${key} timed out`);
};
const requireThread = (s: FakeHostState, id: string): Thread => {
  const t = s.threads.get(id);
  if (!t) throw httpError(`thread ${id} not found`, 404);
  return t;
};
const patchThread = (s: FakeHostState, id: string, patch: Partial<Thread>): Thread => {
  const next = { ...requireThread(s, id), ...patch };
  return (s.threads.set(id, next), next);
};

const taskById = (s: FakeHostState, id: unknown) =>
  findBy(s.tasks.tasks, (e) => e.id === id, `Task not found: ${String(id)}`);
const liveStatus = (s: FakeHostState, r: FakeTaskThread) =>
  s.threads.get(r.threadId)?.status === "error" &&
  (r.liveStatus === "starting" || r.liveStatus === "working" || r.liveStatus === "idle")
    ? "failed"
    : r.liveStatus;
/** A UUID for row `n`, as Linear names issues, comments and attachments. */
export const fakeUuid = (n: number, kind = 0) =>
  `${String(kind).padStart(8, "0")}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [TEAMS, STATES] = [1, 2];
export const ORGANIZATION_ID = fakeUuid(1, TEAMS);
const DEFAULT_TEAMS: Team[] = [
  { id: fakeUuid(2, TEAMS), name: "bb-plugins", prefix: "BBP", linkedBbProjectId: "proj_plugins" },
  { id: fakeUuid(3, TEAMS), name: "rampage", prefix: "RAMPAGE", linkedBbProjectId: "proj_rampage" },
];
const STATUSES = ["backlog", "todo", "in_progress", "in_review", "done", "canceled"];
const stateOf = (status: string) => fakeUuid(STATUSES.indexOf(status) + 1, STATES);
const refused = (code: string, message = code) => ({
  ok: false,
  error: { code, message, retryAfterMs: null, outcome: "no_write" },
});
const teamOfKey = (s: FakeHostState, key: string) =>
  s.tasks.projects.find((e) => key.startsWith(`${e.prefix}-`));
const teamOf = (s: FakeHostState, t: FakeTask) => t.projectId ?? teamOfKey(s, t.key)?.id;

const issueOf = (s: FakeHostState, t: FakeTask) => ({
  id: t.id,
  organizationId: ORGANIZATION_ID,
  teamId: teamOf(s, t),
  key: t.key,
  url: `https://linear.app/team/issue/${t.key}`,
  title: t.title,
  description: t.description ?? "",
  priority: t.priority ?? "none",
  status: t.status,
  stateId: stateOf(t.status),
  parentId: t.parentTaskId ?? null,
  updatedAt: t.updatedAt,
  statusChangedAt: t.updatedAt,
});
const commentOf = (c: FakeComment) => ({
  id: c.id,
  taskId: c.taskId,
  parentId: null,
  body: c.body,
  createdAt: c.createdAt,
  updatedAt: c.createdAt,
  authorName: c.authorName,
  actorId: null,
  actorKind: c.actorKind ?? "bot",
  source: { kind: "external", threadId: null },
});
const linkOf = (s: FakeHostState, r: FakeTaskThread) => ({
  id: r.id,
  threadId: r.threadId,
  presetName: r.presetName,
  liveStatus: liveStatus(s, r),
  attachedAt: r.attachedAt,
  updatedAt: r.updatedAt,
});

function pushComment(
  s: FakeHostState,
  c: Pick<FakeComment, "taskId" | "body" | "authorName"> & Partial<FakeComment>,
) {
  const row: FakeComment = { id: fakeUuid(s.int.next()), createdAt: s.int.iso(), ...c };
  return (s.tasks.comments.push(row), row);
}

function addFakeTask(s: FakeHostState, key: string, ov: Partial<Omit<FakeTask, "key">> = {}) {
  const task: FakeTask = {
    id: fakeUuid(s.int.next()),
    key,
    title: `Task ${key}`,
    status: "todo",
    updatedAt: s.int.iso(),
    ...ov,
  };
  return (s.tasks.tasks.push(task), task);
}

function attachTaskThread(
  s: FakeHostState,
  taskId: string,
  threadId: string,
  presetName: string | null,
) {
  const ls = s.threads.get(threadId)?.status === "error" ? "failed" : "starting";
  const now = s.int.iso();
  const hit = s.tasks.taskThreads.find((r) => r.taskId === taskId && r.threadId === threadId);
  if (hit) return Object.assign(hit, { presetName, liveStatus: ls, updatedAt: now });
  const id = fakeUuid(s.int.next());
  const row = { id, taskId, threadId, presetName, liveStatus: ls, attachedAt: now, updatedAt: now };
  return (s.tasks.taskThreads.push(row), row);
}

const stampOf = (s: FakeHostState) => ({
  generation: "fake",
  revision: createHash("sha256")
    .update(JSON.stringify([s.tasks.tasks, s.tasks.taskThreads]))
    .digest("hex"),
  asOf: s.int.iso(),
  freshness: "current",
  complete: true,
});
const answer = (s: FakeHostState, value: object) => ({ ok: true, snapshot: stampOf(s), ...value });
function page(s: FakeHostState, { limit, cursor }: AnyRec, items: unknown[]) {
  if (cursor !== undefined && s.tasks.staleTaskPages > 0) {
    s.tasks.staleTaskPages -= 1;
    return refused("stale_cursor");
  }
  const [start, end] = [Number(cursor ?? 0), Number(cursor ?? 0) + Number(limit)];
  return answer(s, {
    items: items.slice(start, end),
    nextCursor: end < items.length ? String(end) : null,
    truncated: false,
  });
}
/** Takes a file as Linear does, and lists it on its issue. */
function uploadToLinear(s: FakeHostState, method: string, input: AnyRec) {
  if (method === "dataUpload") return { ok: true, value: "https://uploads.linear.app/test" };
  if (method !== "dataAttachmentUpsert") throw new Error(`unexpected Linear method ${method}`);
  const file = { id: fakeUuid(s.int.next()), fileName: String(input.title) };
  mapPush(s.tasks.attachments, String(input.issueId), file);
  return { ok: true, value: { id: file.id } };
}
type LinearHandler = (s: FakeHostState, i: AnyRec, signal?: AbortSignal) => unknown;

/** Linear Agent's task API, as Captain calls it, over `host.tasks`. */
const LINEAR_HANDLERS: Record<string, LinearHandler> = {
  version: () => ({ ok: true, major: 2, minor: 0, capabilities: [...capabilities] }),
  listTeams: (s, i) => {
    const mapped = s.tasks.projects.filter((p) => p.linkedBbProjectId === i.bbProjectId);
    const teams = s.tasks.projects.map((p) => ({
      organizationId: ORGANIZATION_ID,
      teamId: p.id,
      key: p.prefix,
      name: p.name,
    }));
    const projectMap = mapped.length === 1 ? { kind: "mapped", teamId: mapped[0]!.id } : null;
    return { ...(page(s, i, teams) as object), projectMap };
  },
  getStateMap: (s) =>
    answer(s, {
      mapRevision: "map",
      states: STATUSES.map((status) => ({ id: stateOf(status), name: status, status })),
      destinations: Object.fromEntries(STATUSES.map((status) => [status, stateOf(status)])),
    }),
  watchChanges: (s, i) =>
    answer(s, { kind: i.since === stampOf(s).revision ? "unchanged" : "reset" }),
  getTask: (s, i) => {
    const task = s.tasks.tasks.find((e) => e.id === i.taskId);
    if (!task) return refused("not_found");
    if (teamOf(s, task) !== i.teamId) return refused("wrong_team");
    return answer(s, { task: issueOf(s, task) });
  },
  getTaskByKey: (s, { taskKey, teamId }) => {
    const task = s.tasks.tasks.find((e) => e.key === taskKey && teamOf(s, e) === teamId);
    return task ? answer(s, { task: issueOf(s, task) }) : refused("not_found");
  },
  listTasks: (s, i) => {
    const { kind, statuses, taskIds, parentTaskId } = i.filter as AnyRec;
    const rows = s.tasks.tasks.filter(
      (e) =>
        teamOf(s, e) === i.teamId &&
        (kind === "children"
          ? e.parentTaskId === parentTaskId
          : statuses.includes(e.status) && (kind === "team" || taskIds.includes(e.id))),
    );
    return page(
      s,
      i,
      rows.map((e) => issueOf(s, e)),
    );
  },
  listTaskThreads: (s, i) =>
    page(
      s,
      i,
      s.tasks.taskThreads.filter((r) => r.taskId === i.taskId).map((r) => linkOf(s, r)),
    ),
  listAttachments: (s, i) =>
    page(
      s,
      i,
      listOf(s.tasks.attachments, String(i.taskId)).map((f) =>
        Object.assign({ commentId: null }, f),
      ),
    ),
  listTaskPullRequests: (s, { taskId }) =>
    answer(s, {
      pullRequests: listOf(s.tasks.pullRequests, String(taskId)),
      unavailableThreadIds: listOf(s.tasks.unavailablePullRequestThreads, String(taskId)),
    }),
  createTask: async (s, i, signal) => {
    const team = byId(s.tasks.projects, i.teamId, "team");
    const n = s.tasks.tasks.filter((e) => e.key.startsWith(`${team.prefix}-`)).length + 1;
    const { id, title, description, status, priority } = i;
    const task = addFakeTask(s, `${team.prefix}-${n}`, {
      id,
      title,
      description,
      status,
      priority,
    });
    if (s.tasks.createTaskHangs) await waitGate(NEVER, signal);
    return { ok: true, task: issueOf(s, task) };
  },
  updateTask: (s, { taskId, status, expectedStateId }) => {
    const task = taskById(s, taskId);
    if (status !== undefined) {
      if (expectedStateId !== stateOf(task.status)) return refused("conflict");
      task.status = status;
    }
    task.updatedAt = s.int.iso();
    return { ok: true, task: issueOf(s, task) };
  },
  taskThreadsAttach: async (s, { taskId, threadId, presetName }, signal) => {
    let id = fakeUuid(0);
    if (s.tasks.attachMode !== "hang-unattached")
      id = attachTaskThread(s, taskById(s, taskId).id, threadId, presetName).id;
    if (s.tasks.attachMode !== "ok") await waitGate(NEVER, signal);
    return { ok: true, threadId, attachmentId: id };
  },
  taskThreadsDetach: (s, { taskId, threadId }) => {
    const list = s.tasks.taskThreads;
    const idx = list.findIndex((r) => r.taskId === taskId && r.threadId === threadId);
    if (idx === -1) return refused("not_found");
    return (list.splice(idx, 1), { ok: true, threadId });
  },
  crewSnapshot: async (s, i) => {
    await s.crewSnapshotHold.gate;
    const ids = new Set<string>(i.threadIds);
    const rows = s.tasks.taskThreads.flatMap((r) => {
      const task = s.tasks.tasks.find((e) => e.id === r.taskId);
      if (!ids.has(r.threadId) || !task || teamOf(s, task) !== i.teamId) return [];
      return [
        { ...linkOf(s, r), task: issueOf(s, task), parentTask: null, lastNotifyingComment: null },
      ];
    });
    const result = page(s, i, rows);
    await s.crewSnapshotHold.afterCapture;
    return result;
  },
  createComment: async (s, { id, taskId, body }) => {
    const c = pushComment(s, { id, taskId: taskById(s, taskId).id, body, authorName: "bb" });
    await s.tasks.onComment?.(c.body);
    return { ok: true, comment: commentOf(c) };
  },
  getComment: (s, i) => {
    const c = s.tasks.comments.find((e) => e.id === i.commentId);
    return c ? answer(s, { comment: commentOf(c) }) : refused("not_found");
  },
  listComments: (s, i) =>
    page(s, i, s.tasks.comments.filter((c) => c.taskId === i.taskId).map(commentOf)),
};

async function runTasksRpc(s: FakeHostState, wire: string, input: AnyRec, signal?: AbortSignal) {
  const method = wire.startsWith("v2") ? wire[2]!.toLowerCase() + wire.slice(3) : wire;
  s.tasks.calls.push({ method, input });
  if (s.tasks.down) throw new Error("plugin linear-agent is not loaded");
  if (s.tasks.failing.has(method) || s.tasks.failing.has(`${method}:${String(input.teamId)}`))
    throw new Error(`${method} is failing`);
  const handler = LINEAR_HANDLERS[method];
  if (!handler || wire !== (method === "version" ? wire : wireName(method as Method)))
    throw new Error(`unexpected Tasks method ${wire}`);
  return handler(s, input, signal);
}

const disabledProviderIds = (s: FakeHostState) =>
  new Set(
    (s.providerCatalog.value ?? []).filter((e) => !e.enabled || !e.pluginEnabled).map((e) => e.id),
  );

function enabledByHost<K extends "providerStates" | "providerList">(
  s: FakeHostState,
  bucket: K,
  hostId?: string,
) {
  const { value, byHost } = s[bucket];
  const list =
    hostId !== undefined && Object.hasOwn(byHost, hostId) ? (byHost[hostId] ?? null) : value;
  if (!list)
    throw new Error(
      `${bucket === "providerList" ? "provider list" : "provider states"} unavailable`,
    );
  const off = disabledProviderIds(s);
  return list.filter((x) => !off.has("providerId" in x ? x.providerId : x.id)) as NonNullable<
    FakeHostState[K]["value"]
  >;
}

const createProvidersSdk = (s: FakeHostState): Pick<FakeSdk, "system" | "providers"> => ({
  system: {
    config: async () => ({ primaryHostId: SERVER_HOST }),
    providerStates: async ({ hostId, providerId } = {}) => {
      await s.providerStates.hold;
      return {
        providers: enabledByHost(s, "providerStates", hostId)
          .filter((e) => providerId === undefined || e.providerId === providerId)
          .map((e) => ({
            providerId: e.providerId,
            status: e.status,
            statusMessage: e.statusMessage ?? null,
            loginCommand: e.loginCommand ?? null,
            localLoginCommand: e.localLoginCommand ?? null,
          })),
      };
    },
  },
  providers: {
    catalog: async () => {
      if (!s.providerCatalog.value) throw new Error("provider catalog unavailable");
      return s.providerCatalog.value.map((e) =>
        Object.assign({}, e, { available: e.enabled && e.pluginEnabled }),
      );
    },
    list: async ({ hostId } = {}) =>
      enabledByHost(s, "providerList", hostId).map((p) => ({
        id: p.id,
        available: p.available,
        capabilities: { permissionModes: p.permissionModes },
        maintenance: { health: p.reportsHealth ?? true, installation: true, usage: true },
      })),
  },
});

function createFoldersSdk(s: FakeHostState): NonNullable<FakeSdk["projects"]>["sources"] {
  if (s.int.opt.noProjectFolders === true) return {};
  let serial = 0;
  const ofSource = (projectId: string, sourceId: string) =>
    listOf(s.projectFolders, projectId).filter((f) => f.sourceId === sourceId);
  return {
    experimental_folders: {
      list: async ({ projectId, sourceId }) => {
        if (s.goneSources.has(sourceId))
          throw httpError(`HTTP 404: source ${sourceId} not found`, 404);
        return ofSource(projectId, sourceId).map(({ id, path }) => ({ id, path }));
      },
      add: async ({ projectId, sourceId, path }) => {
        failIf(s, "folders.add");
        const mine = ofSource(projectId, sourceId);
        if (mine.some((f) => f.path === path))
          throw httpError(
            `HTTP 409: Folder ${path} is already listed`,
            409,
            "project_source_folder_conflict",
          );
        if (mine.length >= s.int.folderLimit)
          throw httpError(
            `HTTP 409: A project checkout can have at most ${s.int.folderLimit} folders`,
            409,
            "invalid_request",
          );
        const { id } = mapPush(s.projectFolders, projectId, {
          id: `fld_${++serial}`,
          path,
          sourceId,
        });
        return { id, path };
      },
      remove: async ({ projectId, sourceId, folderId }) => (
        failIf(s, "folders.remove"),
        mapFilter(s.projectFolders, projectId, (f) => f.id !== folderId || f.sourceId !== sourceId),
        { ok: true }
      ),
    },
  };
}

function createHostsAndProjectsSdk(s: FakeHostState): Pick<FakeSdk, "hosts" | "projects"> {
  const hostName = (id: string) => (id === MAC_HOST ? "Local Mac" : id);
  const src = (id: string, path: string, hostId = SERVER_HOST, isDefault = true) => ({
    id: `src_${id}`,
    hostId,
    path,
    isDefault,
  });
  const mapSrc = (
    list: { hostId: string; isDefault: boolean; path?: string }[],
    id: string,
    path: string,
  ) => list.map((e) => Object.assign({ id: `src_${id}_${e.hostId}`, path }, e));
  const createdProject = (path: string, p: { id: string; name: string; hostId: string }) => {
    const extra = mapSrc(listOf(s.projectSources, p.id), p.id, path);
    return {
      id: p.id,
      name: p.name,
      kind: "standard",
      sources: [...extra, src(p.id, path, p.hostId, extra.length === 0)],
    };
  };
  return {
    hosts: {
      list: async () => (
        failIf(s, "hosts.list"),
        [SERVER_HOST, MAC_HOST].map((id) => ({
          id,
          name: hostName(id),
          status: s.connectedHosts.has(id) ? "connected" : "disconnected",
        }))
      ),
      get: async ({ hostId }) => ({
        ...makeHostResponse({ id: hostId, name: hostName(hostId) }),
        connectMachineId: null,
        threadStorageRootPath: hostId === SERVER_HOST ? s.storageRoot : null,
      }),
    },
    projects: {
      list: async () => (
        failIf(s, "projects.list"),
        [
          ...BB_PROJECTS.map((p) => {
            const path = join(s.root, "git", p.name);
            const listed = s.projectSources.get(p.id);
            return Object.assign({}, p, {
              sources: listed ? mapSrc(listed, p.id, path) : [src(p.id, path)],
            });
          }),
          ...[...s.createdProjects].map(([path, p]) => createdProject(path, p)),
        ]
      ),
      get: async ({ projectId }) => {
        await s.projectRead.wait?.();
        failIf(s, "projects.get");
        if (s.deletedProjects.has(projectId))
          throw httpError("HTTP 404: Project not found", 404, "not_found");
        const hit = [...s.createdProjects].find(([, p]) => p.id === projectId);
        if (hit) return createdProject(hit[0], hit[1]);
        const sources = s.projectSources.get(projectId) ?? [
          { hostId: SERVER_HOST, isDefault: true },
        ];
        return {
          id: projectId,
          name: projectId,
          kind: s.projectKinds.get(projectId) ?? "standard",
          sources,
        };
      },
      sources: createFoldersSdk(s),
      branches: async ({ projectId, hostId }) => {
        if (s.sdkFailing.has("projects.branches"))
          throw httpError("HTTP 409: Host is not connected", 409, "host_unavailable");
        const b = s.projectBranches;
        const k =
          hostId !== undefined && b.has(`${projectId}:${hostId}`)
            ? `${projectId}:${hostId}`
            : projectId;
        return { defaultWorktreeBaseBranch: b.has(k) ? (b.get(k) ?? null) : "main" };
      },
      create: async ({ name, source }) => {
        const { path, hostId } = source;
        const id =
          path === s.captainsDir
            ? "proj_captains"
            : `proj_cap_${basename(path).replace(/[^a-z0-9]/gu, "_")}`;
        const p = s.createdProjects.get(path) ?? { id, name, hostId };
        s.createdProjects.set(path, p);
        return {
          id: p.id,
          name: p.name,
          sources: [{ ...source, id: `src_${p.id}`, isDefault: true }],
        };
      },
    },
  };
}

function makeSpawnedThread(args: SpawnArgs, isCrew: boolean, num: number, now: number): Thread {
  const isWorktree =
    args.environment.type === "host" && args.environment.workspace.type === "managed-worktree";
  const slug = (args.title ?? "task").split(" · ")[0]?.toLowerCase() || "task";
  return makeThread({
    id: isCrew ? `thr_crew${num}` : `thr_captain${num}`,
    projectId: args.projectId,
    providerId: args.providerId ?? "claude-code",
    title: args.title ?? null,
    status: isCrew ? "starting" : "idle",
    parentThreadId: args.parentThreadId ?? null,
    parentNotifications: args.parentNotifications ?? "auto",
    originPluginId: args.originPluginId ?? null,
    environmentId: isCrew ? "env_thr_crew" + num : "env_mac",
    createdAt: now,
    updatedAt: now,
    ...(isCrew && {
      environmentHostId:
        args.environment.type === "host" ? (args.environment.hostId ?? null) : SERVER_HOST,
      environmentIsWorktree: isWorktree,
      environmentBranchName: isWorktree ? `crew/${slug}-${num}` : "main",
    }),
  });
}

function createThreadsLifecycleSdk(s: FakeHostState): FakeSdk["threads"] {
  const enqueue = (id: string, text: string, waitingOn: Parameters<typeof queuedRow>[2]) =>
    mapPush(s.queued, id, queuedRow(`qm_${s.int.next()}`, text, waitingOn));
  const queued = (queuedMessage: QueuedRow) => ({ ok: true, delivery: "queued", queuedMessage });
  return {
    spawn: async (rawArgs) => {
      const args = rawArgs as SpawnArgs;
      const isCrew = !(args.pluginMetadata as Rec | undefined)?.["captain"];
      if (isCrew) s.spawn.asked++;
      if (isCrew && s.spawn.mode === "refuse")
        throw s.spawn.error ?? httpError("spawn refused: model not available", 422);
      if (isCrew) await s.spawn.beforeCreate?.();
      const thread = makeSpawnedThread(args, isCrew, s.int.next(), s.now());
      s.threads.set(thread.id, thread);
      if (args.pluginMetadata !== undefined)
        s.metadata.set(
          metaKey(thread.id, args.originPluginId ?? "captain"),
          structuredClone(args.pluginMetadata as Rec),
        );
      if (isCrew) await s.spawn.onSpawn?.(thread.id);
      if (args.sendAt !== undefined) {
        const hold = s.int.opt.pluginHold
          ? { kind: "plugin", pluginId: "concurrency-limit", reason: "at its cap" }
          : { kind: "time" };
        enqueue(thread.id, args.prompt ?? "", hold);
      }
      return thread;
    },
    queuedMessages: {
      delete: async ({ threadId, queuedMessageId: id }) => (
        mapFilter(s.queued, threadId, (r) => r.id !== id),
        { ok: true }
      ),
      list: async ({ threadId }) => listOf(s.queued, threadId),
      send: async ({ threadId, queuedMessageId: id }) => {
        if (s.int.opt.queueSendDown === true) throw new Error("queued message is claimed");
        const row = findBy(
          listOf(s.queued, threadId),
          (e) => e.id === id,
          `queued message ${id} not found`,
        );
        mapFilter(s.queued, threadId, (e) => e !== row);
        const timeline = s.timelines.get(threadId);
        s.timelines.set(threadId, {
          ...timeline,
          rows: [
            ...(timeline?.rows ?? []),
            { kind: "conversation", role: "user", text: row.text },
          ] as FakeTimeline["rows"],
        });
        s.released.push({
          threadId,
          marked: s.metadata.has(metaKey(threadId, "genui")),
          registered: s.int.server?.registry.get(threadId) !== null,
        });
        return { ok: true, delivery: "sent" };
      },
    },
    get: async ({ threadId, signal }) => {
      await waitGate(s.threadHolds.get, signal);
      if (s.threadFaults.get !== null) throw s.threadFaults.get;
      return requireThread(s, threadId);
    },
    send: async ({ threadId, input, mode, sendAt, senderThreadId }) => {
      const target = s.threads.get(threadId);
      const text = input[0]?.type === "text" ? input[0].text : "";
      const decision = target && (await s.int.dispatch(target, senderThreadId ?? null, text));
      const held = decision?.action === "wait";
      await s.threadHolds.send;
      if (s.sendFails.has(threadId)) throw new Error(`thread ${threadId} is busy`);
      if (senderThreadId !== undefined && s.refusedSenders.has(senderThreadId))
        throw httpError("sender is not a valid parent", undefined, "parent_thread_invalid");
      if (s.threadFaults.send !== null) throw s.threadFaults.send;
      if (decision?.action === "reject") throw httpError(`HTTP 409: ${decision.message}`, 409);
      if (target && disabledProviderIds(s).has(target.providerId))
        throw httpError(
          `HTTP 409: Provider "${target.providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
          409,
        );
      const author = {
        initiator: senderThreadId === undefined ? ("user" as const) : ("agent" as const),
        senderThreadId: senderThreadId ?? null,
      };
      if (held)
        return queued(
          Object.assign(enqueue(threadId, text, { kind: "plugin", pluginId: "captain" }), {
            content: input,
            sendAt: sendAt ?? null,
            ...author,
          }),
        );
      if (sendAt !== undefined) return queued(enqueue(threadId, text, { kind: "time" }));
      s.sent.push({ threadId, text, mode, senderThreadId });
      // A turn still being stopped takes no message until it has ended.
      if ((mode === "queue-if-active" && s.busy.has(threadId)) || target?.status === "stopping")
        return queued(Object.assign(enqueue(threadId, text, { kind: "turn" }), author));
      mapPush(s.events, threadId, { type: "message", createdAt: s.now(), data: { text } });
      mapPush(s.events, threadId, { type: "client/turn/requested", createdAt: s.now(), data: {} });
      if (s.loseSendReply.delete(threadId)) throw new Error("reply lost after acceptance");
      return { ok: true, delivery: "sent" };
    },
    unarchive: async ({ threadId }) => (
      patchThread(s, threadId, { archivedAt: null }),
      { ok: true }
    ),
    archive: async ({ threadId }) => {
      if (s.archiveFails.has(threadId)) throw new Error(`archive of ${threadId} failed`);
      if (s.threads.has(threadId)) patchThread(s, threadId, { archivedAt: 5_000 });
      return { ok: true };
    },
  };
}

const createThreadsInspectSdk = (s: FakeHostState): FakeSdk["threads"] => ({
  interactions: {
    list: async ({ threadId }) => (
      await s.interactionListHolds.get(threadId),
      listOf(s.interactions, threadId).filter((e) => (e as AnyRec).status === "pending")
    ),
    get: async ({ threadId, interactionId: id }) => {
      const hold = s.interactionGetHold;
      if (hold.gate) {
        hold.waiting += 1;
        await hold.gate;
        hold.waiting -= 1;
      }
      const hit = listOf(s.interactions, threadId).find((e) => (e as AnyRec).id === id);
      if (hit === undefined) throw httpError(`no interaction ${id}`, 404);
      return hit;
    },
  },
  defaultExecutionOptions: async ({ threadId }) => ({
    model: "claude-opus-5-5",
    permissionMode: s.permissionModes.get(threadId) ?? "full",
    reasoningLevel: "high",
    serviceTier: "default",
    source: "client/thread/start",
  }),
  experimental_listDescendants: async ({ threadIds, includeArchived }) => ({
    threads: threadIds.map((threadId) => ({
      threadId,
      descendantIds: [...s.threads.values()]
        .filter(
          (row) => row.parentThreadId === threadId && (includeArchived || row.archivedAt === null),
        )
        .map((row) => row.id),
    })),
  }),
  promptHistory: async ({ threadId, limit = 50 }) =>
    listOf(s.events, threadId)
      .filter((event) => event.type === "message")
      .slice(-Number(limit))
      .map(({ createdAt, data }, index) => ({
        id: `history_${index}`,
        createdAt,
        input: [{ type: "text" as const, text: (data as { text: string }).text, mentions: [] }],
      })),
  list: async (
    { projectId, parentThreadId, archived, threadIds, offset = 0, limit } = {} as never,
  ) => {
    await s.threadHolds.list;
    if (s.threadFaults.list !== null) throw s.threadFaults.list;
    if (parentThreadId && s.unlisted.has(parentThreadId))
      throw new Error("bb did not list the crew");
    return [...s.threads.values()]
      .filter(
        (t) =>
          (projectId === undefined || t.projectId === projectId) &&
          (parentThreadId === undefined || t.parentThreadId === parentThreadId) &&
          (threadIds === undefined || threadIds.includes(t.id)) &&
          (archived === undefined || (t.archivedAt !== null) === archived),
      )
      .slice(offset, limit === undefined ? undefined : offset + limit);
  },
  update: async ({ threadId, ...patch }) => (
    failIf(s, "threads.update"),
    patchThread(s, threadId, patch as Partial<Thread>)
  ),
  getPluginMetadata: async ({ threadId, pluginId = "captain" }) => (
    requireThread(s, threadId),
    structuredClone(s.metadata.get(metaKey(threadId, pluginId)) ?? {})
  ),
  experimental_listPluginMetadata: async ({ threadIds, pluginId = "captain" }) => ({
    threads: threadIds.flatMap((id) => {
      const m = s.metadata.get(metaKey(id, pluginId));
      return m === undefined ? [] : [{ threadId: id, metadata: structuredClone(m) }];
    }),
  }),
  updatePluginMetadata: async ({ threadId, pluginId = "captain", set = {}, remove = [] }) => {
    if (s.int.opt.metadataDown === true) throw new Error("metadata write refused");
    if (s.int.opt.metadataDelayMs !== undefined)
      await new Promise((r) => setTimeout(r, s.int.opt.metadataDelayMs));
    requireThread(s, threadId);
    const key = metaKey(threadId, pluginId);
    const next: Rec = { ...s.metadata.get(key), ...set };
    for (const field of remove) delete next[field];
    return (s.metadata.set(key, next), next);
  },
  events: {
    list: async ({ threadId, types, order, limit, signal, afterSeq, beforeSeq }) => {
      const n = Number(limit);
      if (limit !== undefined && (!Number.isInteger(n) || n < 1 || n > 100))
        throw new Error("event limit must be 1 to 100");
      if (s.eventsFail.has(threadId)) throw new Error(`events of ${threadId} failed`);
      if (s.eventsHang.has(threadId)) await waitGate(NEVER, signal);
      if (s.eventsDelay.ms > 0) await waitGate(sleep(s.eventsDelay.ms), signal);
      const rows = listOf(s.events, threadId)
        .map((ev, i) =>
          Object.assign({ id: `evt_${i}`, threadId, seq: i, scope: { kind: "thread" } }, ev),
        )
        .filter(
          (ev) =>
            (afterSeq === undefined || ev.seq > Number(afterSeq)) &&
            (beforeSeq === undefined || ev.seq < Number(beforeSeq)) &&
            (types === undefined || (types as readonly string[]).includes(ev.type)),
        );
      const ordered = order === "desc" ? rows.reverse() : rows;
      return limit === undefined ? ordered : ordered.slice(0, n);
    },
  },
  timeline: async ({ threadId, signal }) => {
    s.timelineHold.onCall?.();
    await waitGate(s.timelineHold.gate, signal);
    const e = s.timelines.get(threadId);
    return {
      rows: e?.rows ?? [],
      timelinePage: e?.timelinePage ?? {
        ...DEFAULT_PAGE,
        returnedSegmentCount: e?.rows.length ?? 0,
      },
      activeThinking: e?.activeThinking ?? null,
      activeWorkflows: e?.activeWorkflows ?? [],
      activeBackgroundCommands: e?.activeBackgroundCommands ?? [],
    };
  },
});

const PLUGIN_RPC: Record<
  string,
  (s: FakeHostState, method: string, i: AnyRec, signal?: AbortSignal) => unknown
> = {
  "linear-agent": (s, m, i, sig) => {
    if (m.startsWith("data"))
      return s.int.opt.linear ? s.int.opt.linear(m, i) : uploadToLinear(s, m, i);
    return s.int.opt.v2 ? s.int.opt.v2.handle(m, i) : runTasksRpc(s, m, i, sig);
  },
  automations: (s, m, i) => s.automations.call(m, i),
  "account-pool": (s) => {
    if (s.pool.status === null) throw new Error("plugin account-pool is not loaded");
    return { accepting: true, ...s.pool.status };
  },
  "provider-retry": (s, _m, i) => s.retryDecisions.get(String(i.threadId)) ?? null,
  "push-notifications": (s, m, i) => {
    if (s.int.opt.pushDown === true) throw new Error("plugin push-notifications is not loaded");
    s.pushes.push({ method: m, input: i });
    return m === "notifications.send"
      ? { ok: true, channels: ["web"] }
      : { own: i.level, ancestorCap: null };
  },
  "browser-automation": (s, m, i) => {
    if (m !== "list") throw new Error("unexpected plugin browser-automation");
    return listOf(s.browserSessions, String(i.threadId));
  },
};

const createFakeSdk = (s: FakeHostState): FakeSdk => ({
  ...createProvidersSdk(s),
  ...createHostsAndProjectsSdk(s),
  threads: { ...createThreadsLifecycleSdk(s), ...createThreadsInspectSdk(s) },
  environments: {
    get: async ({ environmentId }) => {
      const thread = s.threads.get(environmentId.slice(4));
      return {
        id: environmentId,
        projectId: thread?.projectId ?? "proj_plugins",
        hostId: thread?.environmentHostId ?? MAC_HOST,
        branchName: thread?.environmentBranchName ?? null,
        path: "/repo",
      };
    },
  },
  files: {
    read: async ({ path }) => ({ content: fs.readFileSync(path, "utf8"), contentEncoding: "utf8" }),
  },
  plugins: {
    callRpc: async ({ pluginId, method, input, outputSchema, signal }) => {
      const handler = PLUGIN_RPC[pluginId];
      if (!handler) throw new Error(`unexpected plugin ${pluginId}`);
      return outputSchema.parse(await handler(s, method, (input ?? {}) as AnyRec, signal));
    },
  },
});

/** Every function of an SDK, at any depth, between `gate.before` and `gate.after`. */
function gated<T extends object>(sdk: T, gate: FakeHostState["sdkGate"], path = ""): T {
  return Object.fromEntries(
    Object.entries(sdk).map(([key, value]) => {
      const name = `${path}${key}`;
      if (typeof value === "function")
        return [
          key,
          async (...args: unknown[]) => {
            // An RPC to another plugin goes by its method, such as `automations_create`.
            const { method } = (args[0] ?? {}) as { method?: string };
            const call = name === "plugins.callRpc" ? String(method) : name;
            watchIds(call, args);
            gate.before?.(call);
            const result = await value(...args);
            gate.after?.(call);
            return result;
          },
        ];
      return [key, value && typeof value === "object" ? gated(value, gate, `${name}.`) : value];
    }),
  ) as T;
}

function hostHelpers(s: FakeHostState, cur: () => ReturnType<typeof createFakePluginHost>) {
  const insp = () => cur().harness.inspection;
  const beh = () => cur().harness.behavior;
  return {
    setFolderLimit: (limit: number) => void (s.int.folderLimit = limit),
    addThread: (ov: Partial<Thread> & { id: string }) => {
      const t = makeThread({
        projectId: "proj_plugins",
        ...(ov.environmentBranchName ? { environmentId: "env_" + ov.id } : {}),
        ...ov,
      });
      return (s.threads.set(t.id, t), t);
    },
    updateThread: (id: string, patch: Partial<Thread>) => patchThread(s, id, patch),
    /** The user presses Stop on a running thread; or bb cuts the turn off for another `reason`. */
    stopThread: (threadId: string, reason = "manual-stop") => {
      mapPush(s.events, threadId, {
        type: "system/thread/interrupted",
        createdAt: s.now(),
        data: { reason },
      });
      patchThread(s, threadId, { status: "idle", updatedAt: s.now() });
    },
    addTask: (key: string, ov?: Partial<Omit<FakeTask, "key">>) => addFakeTask(s, key, ov),
    attach: (t: string, th: string, p: string) => attachTaskThread(s, t, th, p),
    /** A person's or another app's comment on a task. */
    comment: (key: string, body: string, authorName = "Dana") =>
      pushComment(s, {
        taskId: findBy(s.tasks.tasks, (e) => e.key === key, `no task ${key}`).id,
        body,
        authorName,
        actorKind: "user",
      }),
    database: () => cur().bb.storage.database(),
    /** The id that keys the rows of the Captain now running on `threadId`, for a test's own SQL. */
    captainKey: (threadId: string): string =>
      cur()
        .bb.storage.database()
        .prepare<[string], { id: string }>(
          "SELECT captain_id AS id FROM captains WHERE active_thread_id = ?",
        )
        .get(threadId)!.id,
    currentInspection: insp,
    sdkCalls: <T = Rec>(p: string) =>
      insp()
        .sdk.callsTo(p)
        .map(([a]) => (a ?? {}) as T),
    logs: () => insp().logEntries,
    rpcInvalidations: () => insp().experimental_rpcInvalidations,
    callRpc: async (
      m: string,
      i: unknown,
      opts?: Parameters<ReturnType<typeof beh>["callRpc"]>[2],
    ) => watchIds(m, await beh().callRpc(m, i, opts)),
    emitThread: (
      event: Parameters<ReturnType<typeof beh>["emitThreadEvent"]>[0],
      thread: Partial<Thread> & { id: string },
      extra?: Rec,
    ) => beh().emitThreadEvent(event, { thread: makeThread(thread), ...extra } as never),
    runCli: async (argv: string[], opt: { threadId?: string; cwd?: string } = {}) =>
      watchIds(argv.join(" "), await beh().runCli(argv, opt)),
    resolveConfig: (ov: Parameters<typeof makePluginAgentConfigurationContext>[0]) =>
      beh().resolveAgentConfiguration(makePluginAgentConfigurationContext(ov)),
  };
}

export async function captainHost(options: FakeOptions = {}) {
  const root = fs.mkdtempSync(join(tmpdir(), "captain-test-"));
  const entry: (typeof built)[number] = { root, dispose: async () => undefined };
  built.push(entry);
  const state = createFakeHostState(options, root);
  const host = createFakePluginHost({
    pluginId: "captain",
    dataDir: root,
    agentSkillIds: manifestSkillIds(),
    sdk: gated(createFakeSdk(state), state.sdkGate),
  });
  let current = host;
  state.int.dispatch = async (thread, senderThreadId, text) =>
    current.harness.inspection.registrations.hooks["message.dispatch"]?.(
      makeMessageDispatchHookContext({
        thread: makeThreadResponse(thread as never),
        attempt: thread.status === "active" ? "join-turn" : "start-turn",
        initiator: senderThreadId === null ? "user" : "agent",
        senderThreadId,
        origin: "plugin",
        originPluginId: "captain",
        input: { text },
      }),
    );
  entry.dispose = () => current.harness.lifecycle.dispose();
  const startOptions: StartOptions = {
    ...options,
    captainsDir: state.captainsDir,
    now: state.now,
    tasksDeadlineMs: options.tasksDeadlineMs ?? 500,
    crewPollMs: options.crewPollMs ?? 20,
    driveScanMs: options.driveScanMs ?? 40,
    tasksPollMs: options.tasksPollMs ?? 40,
    shipData: options.shipData ?? noopShipDataProvider(state.tasks.pullRequests),
  };
  let server!: Awaited<ReturnType<typeof start>>;
  async function boot(bb: BbPluginApi): Promise<void> {
    server = await start(bb, startOptions);
    state.int.server = server;
    await server.ready;
    await server.defaultsReady;
  }
  const helpers = hostHelpers(state, () => current);
  options.before?.(helpers);
  await boot(host.bb);
  async function reload(duringGap?: () => Promise<void>): Promise<void> {
    if (duringGap) {
      current = await current.harness.lifecycle.reload(() => {});
      await duringGap();
    }
    current = await current.harness.lifecycle.reload(boot);
  }
  /** The plugin as a bb reload builds it: started while this one still finishes its calls. */
  const startNext = () => {
    const next = createFakePluginHost({
      pluginId: "captain",
      dataDir: root,
      agentSkillIds: manifestSkillIds(),
      sdk: createFakeSdk(state),
    });
    // Both have the one `data.db`; each fake host would open its own.
    const bb: BbPluginApi = Object.create(next.bb, { storage: { value: current.bb.storage } });
    return start(bb, startOptions);
  };
  const { int: _int, ...exposed } = state;
  return {
    ...host,
    ...exposed,
    ...helpers,
    currentHarness: () => current.harness,
    get server() {
      return server;
    },
    reload,
    startNext,
  };
}

export type CaptainHost = Awaited<ReturnType<typeof captainHost>>;

export const crewSpawns = (host: CaptainHost): Rec[] =>
  host.harness.inspection.sdk
    .callsTo("threads.spawn")
    .map(([a]) => a as Rec)
    .filter((a) => !(a["pluginMetadata"] as Rec | undefined)?.["captain"]);

export async function newCaptain(
  host: CaptainHost,
  args: string[] = ["--name", "Plugins", "--repo", "bb-plugins"],
): Promise<string> {
  const r = await host.runCli(["new", ...args, "--json"]);
  if (r.exitCode !== 0) throw new Error(`captain new failed: ${r.stdout}${r.stderr}`);
  const id = parseCliJson(r.stdout).results[0]?.["id"];
  if (typeof id !== "string") throw new Error("captain new printed no id");
  return id;
}

/**
 * Put a Captain where one started between BBP-292 and BBP-205 is: in a bb
 * project of its own, with its Drive and repos as that project's folders and
 * its routines' automations there too. Returns the project's id.
 */
export async function giveOwnProject(host: CaptainHost, captainId: string): Promise<string> {
  const { registry, store } = host.server;
  const captain = registry.get(captainId)!;
  const slug = captain.name.toLowerCase();
  const path = join(host.captainsDir, slug);
  const id = `proj_cap_${slug}`;
  fs.mkdirSync(path, { recursive: true });
  host.createdProjects.set(path, { id, name: `${captain.name} Captain`, hostId: SERVER_HOST });
  host.updateThread(captainId, { projectId: id });
  registry.put({ ...captain, homeProjectId: id, ownProject: true });
  for (const { automationId } of store.routinesOf(captainId))
    if (automationId !== null) host.automations.rows.get(automationId)!.projectId = id;
  const repos = captain.repos.map((repo) => repo.bbProjectId);
  expectCliOk(await host.runCli(["new", "--name", captain.name, "--repo", repos.join(",")]));
  return id;
}

export function clearRoutines(host: CaptainHost, captainId: string): void {
  for (const r of host.server.store.routinesOf(captainId)) {
    if (r.automationId !== null) host.automations.rows.delete(r.automationId);
    host.server.store.deleteRoutine(r.id);
  }
  if (host.server.store.allRoutines().length === 0)
    host.bb.storage.database().prepare("DELETE FROM sqlite_sequence WHERE name = 'routines'").run();
  host.automations.calls.length = 0;
}

type CliJson = { ok: boolean; results: Rec[]; blockers: { reason: string; fix: string }[] };
export const parseCliJson = <T = CliJson>(stdout: string): T => JSON.parse(stdout) as T;
type SessionTaskSpec = string | ({ key: string } & Partial<Omit<FakeTask, "key">>);
export async function captainSession(
  options: FakeOptions & {
    captainArgs?: string[];
    tasks?: SessionTaskSpec[];
    clearRoutines?: boolean;
  } = {},
) {
  const { captainArgs, tasks, clearRoutines: dropRoutines, ...hostOptions } = options;
  const host = await captainHost(hostOptions);
  const captainId = await newCaptain(host, captainArgs);
  if (dropRoutines) clearRoutines(host, captainId);
  for (const t of tasks ?? [])
    host.addTask(typeof t === "string" ? t : t.key, typeof t === "string" ? undefined : t);
  const run = (argv: string[], threadId?: string, cwd?: string) =>
    host.runCli(argv, {
      ...(threadId !== undefined && { threadId }),
      ...(cwd !== undefined && { cwd }),
    });
  const as = (argv: string[]) => run(argv, captainId);
  const asJson = async <T = CliJson>(argv: string[], threadId = captainId) => {
    const result = await run(argv.includes("--json") ? argv : [...argv, "--json"], threadId);
    return { result, json: parseCliJson<T>(result.stdout) };
  };
  const rpc = <T = unknown>(m: string, i: unknown = {}) => host.callRpc(m, i) as Promise<T>;
  const dispatch = async (key: string, role = "Implement", extra: string[] = []) => {
    const { result, json } = await asJson(["dispatch", key, "--role", role, ...extra]);
    if (result.exitCode !== 0) throw new Error(`dispatch failed: ${result.stdout}${result.stderr}`);
    const thread = String(json.results[0]?.["thread"] ?? "");
    if (!thread) throw new Error(`dispatch returned no thread: ${result.stdout}`);
    return thread;
  };
  return {
    host,
    captainId,
    run,
    as,
    asJson,
    rpc,
    dispatch,
    invalidations: () => host.rpcInvalidations().flat(),
    resolveConfig: host.resolveConfig,
  };
}

export const lastCrew = (host: CaptainHost) =>
  [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";

export const pendingInteraction = (threadId: string, id: string, title = "Approve") => ({
  id,
  threadId,
  status: "pending",
  createdAt: 1_000,
  payload: { kind: "plugin", title, data: null },
});

export function writeDrive(host: CaptainHost, captainId: string, relPath: string, content: string) {
  const path = join(host.storageRoot, captainId, relPath);
  fs.mkdirSync(dirname(path), { recursive: true });
  return (fs.writeFileSync(path, content), path);
}

export function expectNoLeakedSecret(host: CaptainHost, secret: string) {
  const db = host.bb.storage.database();
  // Scan logical rows too: a secret split across a 4KB SQLite overflow page can miss a raw-file scan.
  for (const { name } of db
    .prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()) {
    const quoted = name.replaceAll('"', '""');
    expect(JSON.stringify(db.prepare(`SELECT * FROM "${quoted}"`).all()), name).not.toContain(
      secret,
    );
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (const suffix of ["", "-wal", "-shm"]) {
    let content = "";
    try {
      content = fs.readFileSync(`${db.name}${suffix}`, "utf8");
    } catch (error) {
      if (suffix !== "" && (error as NodeJS.ErrnoException | null)?.code === "ENOENT") continue;
      throw error;
    }
    expect(content, `${db.name}${suffix}`).not.toContain(secret);
  }
  expect(JSON.stringify(host.sent)).not.toContain(secret);
  expect(JSON.stringify(host.logs())).not.toContain(secret);
}

export const PLUGIN_CALLER = {
  experimental_caller: { kind: "plugin", pluginId: "other" },
} as const;

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export const expectOne = <T>(items: readonly T[]): T => (expect(items).toHaveLength(1), items[0]!);
export const expectCliOk = <T extends { exitCode: number; stderr?: string }>(r: T): T => (
  expect(r.exitCode, r.stderr).toBe(0),
  r
);
const checkStderr = <T extends { stderr: string }>(r: T, snips: (string | RegExp)[]): T => {
  for (const s of snips)
    if (typeof s === "string") expect(r.stderr).toContain(s);
    else expect(r.stderr).toMatch(s);
  return r;
};
export const expectCliRefused = <T extends { exitCode: number; stderr: string }>(
  r: T,
  ...snips: (string | RegExp)[]
): T => (expect(r.exitCode).toBe(1), checkStderr(r, snips));
export const expectCliFail = <T extends { exitCode: number; stderr: string }>(
  r: T,
  ...snips: (string | RegExp)[]
): T => (expect(r.exitCode).not.toBe(0), checkStderr(r, snips));
export const firstResult = (r: { stdout: string }) => parseCliJson(r.stdout).results[0]!;
export const taskCalls = (host: CaptainHost, method: string) =>
  host.tasks.calls.filter((c) => c.method === method);
export const sentTo = (host: CaptainHost, threadId: string) =>
  host.sent.filter((m) => m.threadId === threadId);
export const sentTexts = (host: CaptainHost, threadId: string) =>
  sentTo(host, threadId).map((m) => m.text);
/** A crew thread's `bb captain report`. */
export const report = async (
  host: CaptainHost,
  key: string,
  threadId: string,
  body = "Final: done",
) => expectCliOk(await host.runCli(["report", key, "--body", body], { threadId }));
/** Save a role's crew settings, over its built-in ones. */
export const setRole = (host: CaptainHost, role: Role, patch: Partial<Settings>) => {
  const { store } = host.server;
  const { saved } = readSettings(store);
  const settings = { ...settingsFor(role, roleSources({ store })), ...patch };
  store.saveRoleExecution(JSON.stringify({ ...saved, [role]: settings }));
};
export function gateAutomations(host: CaptainHost, methods?: readonly string[]) {
  const gate = deferred<void>();
  host.automations.gate = {
    until: gate.promise,
    ...(methods && { methods: new Set(methods) }),
  };
  return {
    gate,
    release: () => {
      host.automations.gate = null;
      gate.resolve();
    },
  };
}
export function wireRoutineRun(host: CaptainHost) {
  const envKey: typeof ROUTINE_ENV = "BB_CAPTAIN_ROUTINE_ID";
  host.automations.onRun = async (row, runId) => {
    await run(
      host.server.routines.fire(row.execution.env?.[envKey] as string, {
        automationId: row.id,
        runId,
      }),
    );
  };
}
export const fireRoutine = (
  host: CaptainHost,
  routineId: string,
  automationId: string,
  runId: string | null = null,
) => run(host.server.routines.fire(routineId, { automationId, runId }));
export function attachPr(
  host: CaptainHost,
  taskId: string,
  pr: Partial<FakePr> & { url: string; number: number },
) {
  const list = host.tasks.pullRequests.get(taskId) ?? [];
  list.push({ title: `PR #${pr.number}`, state: "open", threadIds: [], ...pr });
  host.tasks.pullRequests.set(taskId, list);
}
export function addComment(
  host: CaptainHost,
  taskId: string,
  body: string,
  ov: Partial<FakeComment> = {},
) {
  const row: FakeComment = {
    id: fakeUuid(900 + host.tasks.comments.length),
    taskId,
    body,
    authorName: "agent",
    createdAt: new Date(host.now()).toISOString(),
    ...ov,
  };
  host.tasks.comments.push(row);
  return row;
}
/** One pass of the background check. */
export const runPass = (host: CaptainHost) => run(host.server.check.pass);
export async function runPasses(host: CaptainHost, n = 1) {
  for (let i = 0; i < n; i++) await runPass(host);
}

export function makeShipSummary(
  head: string,
  ov: Partial<Omit<ShipSummary, "repo">> & { repo?: string | null } = {},
): ShipSummary {
  const { repo = "smsunarto/bb-plugins", ...rest } = ov;
  return {
    ...makeCompare(head),
    path: "direct",
    head,
    targetBranch: "main",
    repo,
    crewBranch: null,
    pr: null,
    verdict: "passed",
    reviewRounds: 1,
    note: null,
    checks: EMPTY_CHECKS,
    checksCapturedAt: null,
    checksStale: false,
    headMoved: null,
    unavailableReason: null,
    diffAvailable: true,
    ...rest,
  };
}
/** A ship ask straight in the store, on the host's task with its key. */
export const openStoredAsk = (
  store: Store,
  captainId: string,
  ov: Partial<Parameters<Store["openAsk"]>[0]> = {},
  tasks: readonly Pick<FakeTask, "id" | "key">[] = [],
) =>
  store.openAsk({
    captainId,
    issueId: tasks.find((t) => t.key === (ov.taskKey ?? "BBP-1"))?.id ?? fakeUuid(999),
    taskKey: "BBP-1",
    kind: "ship",
    text: "Ship BBP-1: Render PR images",
    detail: "",
    options: ["Ship", "Hold"],
    askedAt: 1_000,
    ...ov,
  });
export const seedIssueThread = (
  store: Store,
  captainId: string,
  ov: Partial<Parameters<Store["bindIssueThread"]>[0]> & { threadId: string; taskId: string },
) =>
  store.bindIssueThread({
    taskKey: "BBP-1",
    captainId,
    role: "implement",
    rung: 1,
    presetName: "Captain Implement · 1",
    liveStatus: "working",
    source: "dispatch",
    attachedAt: 1_000,
    updatedAt: 1_000,
    ...ov,
  });
export const seedCrewRole = (
  store: Store,
  captainId: string,
  ov: Partial<Parameters<Store["putCrewRole"]>[0]> & { threadId: string },
) =>
  store.putCrewRole({
    captainId,
    role: "implement",
    reportDueSince: null,
    contractSent: true,
    rung: 1,
    baseBranch: null,
    ...ov,
  });
export const seedTaskOwner = (
  store: Store,
  captainId: string,
  taskId: string,
  taskKey: string,
  ov: Partial<Parameters<Store["recordTaskOwner"]>[0]> = {},
) =>
  store.recordTaskOwner({
    captainId,
    taskId,
    taskKey,
    source: "created",
    at: 1_000,
    ...ov,
  });
export const secretInteraction = (
  threadId: string,
  id: string,
  ov: {
    status?: string;
    createdAt?: number;
    rendererId?: string;
    title?: string;
    data?: Rec;
    resolution?: unknown;
  } = {},
) => ({
  id,
  threadId,
  status: ov.status ?? "pending",
  createdAt: ov.createdAt ?? 2_000,
  origin: {
    kind: "plugin",
    pluginId: "scott-secrets",
    rendererId: ov.rendererId ?? "secret-request",
  },
  payload: {
    kind: "plugin",
    title: ov.title ?? "Add secrets",
    data: ov.data ?? {
      purpose: "Deploy",
      destination: { kind: "dotenv", path: "/repo/.env" },
      fields: [{ name: "API_KEY", description: null }],
    },
  },
  ...(ov.resolution !== undefined && { resolution: ov.resolution }),
});
export const timelineTurnRows = (
  turnId: string,
  seq: number,
  startedAt: number,
  endedAt: number | null,
  text: string,
  opts: {
    status?: "completed" | "interrupted" | "error";
    turnExtra?: Rec;
    msgExtra?: Rec;
  } = {},
) => {
  const status = opts.status ?? "completed";
  const at = endedAt ?? startedAt;
  return [
    {
      id: `root:${turnId}:turn`,
      kind: "turn",
      turnId,
      sourceSeqStart: seq - 3,
      sourceSeqEnd: seq - 1,
      startedAt,
      createdAt: at,
      status,
      summaryCount: 1,
      completedAt: status === "completed" ? endedAt : null,
      children: null,
      ...opts.turnExtra,
    },
    {
      id: `root:msg_${seq}`,
      kind: "conversation",
      role: "assistant",
      turnId,
      messageSeq: seq,
      sourceSeqStart: seq,
      sourceSeqEnd: seq,
      startedAt: at - 15,
      createdAt: at - 10,
      text,
      ...opts.msgExtra,
    },
  ];
};
export function failRateLimit(
  host: CaptainHost,
  threadId: string,
  opts: {
    decision?: "decline" | "retry" | "none";
    error?: unknown;
    requestId?: string;
    retryAt?: number;
  } = {},
) {
  host.updateThread(threadId, { status: "error", updatedAt: host.now() });
  host.events.set(threadId, [
    {
      type: "provider/error",
      createdAt: host.now(),
      data: opts.error ?? {
        message: "Provider error",
        detail:
          "API Error: Request rejected (429) · No Account Pooler account is currently eligible.",
        errorInfo: { category: "rate-limit", providerCode: null, httpStatusCode: 429 },
      },
    },
  ]);
  const decision = opts.decision ?? "decline";
  if (decision !== "none") {
    host.retryDecisions.set(threadId, {
      requestId: opts.requestId ?? "creq_1",
      observedAt: host.now() + 50,
      availability: { kind: "blocked", retryAt: opts.retryAt ?? host.now() + 3_600_000 },
      decision:
        decision === "decline"
          ? { kind: "decline", reason: "beyond-maximum-wait" }
          : { kind: "retry", reason: "scheduled", sendAt: host.now() + 60_000 },
    });
  }
}

export function expectUsesIndex(
  host: CaptainHost,
  sql: string,
  params: unknown[],
  index: string,
  forbid?: string | RegExp,
) {
  const rows = host.bb.storage
    .database()
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params) as { detail: string }[];
  const detail = rows.map((r) => r.detail).join("\n");
  expect(detail).toContain(`USING INDEX ${index}`);
  if (typeof forbid === "string") expect(detail).not.toContain(forbid);
  else if (forbid) expect(detail).not.toMatch(forbid);
}

/** The start of a PNG of the given size, which is all that Captain or a layout reads of one. */
export function png(width = 800, height = 450, tail = ""): Buffer {
  const bytes = Buffer.alloc(33);
  bytes.write("89504e470d0a1a0a0000000d49484452", "hex");
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return Buffer.concat([bytes, Buffer.from(tail)]);
}
