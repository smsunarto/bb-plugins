/**
 * A fake bb for Captain's tests: the SDK harness, a real thread-storage
 * directory on disk, and in-memory stand-ins for the Tasks and push RPCs that
 * record what they were sent. Not imported by the server.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeHostResponse,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";
import type { z } from "zod";
import { EMPTY_CHECKS, type ShipDataProvider } from "../src/server/ship-data.ts";
import { start, type StartOptions } from "../src/server/server.ts";

export const SERVER_HOST = "host_server";
export const MAC_HOST = "host_mac";

const SKILLS_DIR = fileURLToPath(new URL("../skills", import.meta.url));
const ULID = (n: number) => `01J${String(n).padStart(23, "0")}`;
const NEVER = new Promise<void>(() => {});
const httpError = (message: string, status?: number, code?: string) =>
  Object.assign(
    new Error(message),
    status === undefined ? {} : { status },
    code === undefined ? {} : { code },
  );

/** The manifest skill names, read from each SKILL.md's frontmatter as bb reads them. */
function manifestSkillIds(): string[] {
  return readdirSync(SKILLS_DIR)
    .filter((entry) => statSync(join(SKILLS_DIR, entry)).isDirectory())
    .map((entry) => {
      const name = /^name:\s*(.+)$/mu
        .exec(readFileSync(join(SKILLS_DIR, entry, "SKILL.md"), "utf8"))?.[1]
        ?.trim();
      if (name === undefined) throw new Error(`skills/${entry}/SKILL.md has no name`);
      return name;
    });
}

type TasksProject = { id: string; name: string; prefix: string; linkedBbProjectId: string | null };
type Preset = { id: string; name: string } & Record<string, unknown>;
const defaultListFields = () => ({
  queuedWork: "none" as "none" | "waiting" | "failed",
  hasPendingInteraction: false,
  environmentIsWorktree: null as boolean | null,
  environmentBranchName: null as string | null,
  activity: {
    activeBackgroundAgentCount: 0,
    activeBackgroundCommandCount: 0,
    activePlanModeCount: 0,
    activeWorkflowCount: 0,
  },
});
type Thread = ReturnType<typeof makeThreadResponse> & ReturnType<typeof defaultListFields>;
const makeThread = (overrides: Partial<Thread>): Thread =>
  ({ ...defaultListFields(), ...makeThreadResponse(overrides) }) as Thread;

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
  taskId: string;
  threadId: string;
  presetName: string;
  liveStatus: string;
  attachedAt: string;
  updatedAt: string;
};
export type FakeComment = {
  id: string;
  taskId: string;
  body: string;
  authorName: string;
  source: string | undefined;
  threadId: string | undefined;
  notifyParent: boolean;
  delivery: { state: string; reason?: string };
  createdAt: string;
  attachments?: { id: string; fileName: string }[];
};

export type FakeOptions = Omit<StartOptions, "captainsDir" | "now"> & {
  manifest?: null;
  tasksProjects?: TasksProject[];
  v2?: import("./tasks-v2-fake.ts").V2Fake;
  presets?: Preset[];
  pushDown?: boolean;
  metadataDown?: boolean;
  queueSendDown?: boolean;
  metadataDelayMs?: number;
  pluginHold?: boolean;
  noProjectFolders?: boolean;
};

type FakePr = {
  url: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  threadIds: string[];
};

export const makeCompare = (
  head: string,
  overrides: Partial<Awaited<ReturnType<ShipDataProvider["readCompare"]>>> = {},
): Awaited<ReturnType<ShipDataProvider["readCompare"]>> => ({
  mergeBase: "0".repeat(40),
  commits: [{ sha: head, subject: "stub commit" }],
  commitsTruncated: false,
  files: [],
  filesTruncated: false,
  totalAdditions: 0,
  totalDeletions: 0,
  ...overrides,
});

export function makeShipProvider(overrides: Partial<ShipDataProvider> = {}): ShipDataProvider {
  return {
    readRepoInfo: async (nameWithOwner) => ({
      nameWithOwner,
      isFork: false,
      parent: null,
      defaultBranch: "main",
    }),
    readPullRequest: async () => null,
    findPullRequestForHead: async () => null,
    readCompare: async (_repo, _baseRef, head) => makeCompare(head),
    readChecks: async () => EMPTY_CHECKS,
    readBranchHead: async () => null,
    ...overrides,
  };
}

const noopShipDataProvider = (pullRequests: Map<string, FakePr[]>): ShipDataProvider =>
  makeShipProvider({
    readPullRequest: async (_repo, prNumber) => {
      const hit = [...pullRequests.values()].flat().find((pr) => pr.number === prNumber);
      return hit
        ? {
            number: hit.number,
            title: hit.title,
            url: hit.url,
            state: hit.state,
            baseBranch: "main",
            headSha: null,
          }
        : null;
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
  status:
    | "ready"
    | "unauthenticated"
    | "expired"
    | "not_installed"
    | "unsupported_version"
    | "unknown";
  loginCommand?: string | null;
  localLoginCommand?: string | null;
  statusMessage?: string | null;
};

const ALL_MODES = ["accept-edits", "auto", "full"];
const DEFAULT_PROVIDERS = [
  { id: "claude-code", modes: ALL_MODES, pluginName: "Claude Code provider" },
  { id: "codex", modes: ALL_MODES, pluginName: "Codex provider" },
  { id: "acp-antigravity", modes: ["accept-edits", "full"], pluginName: "Antigravity (ACP)" },
  { id: "antigravity", modes: ALL_MODES, pluginName: "Antigravity" },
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
};

/** bb Automations as Captain calls it: create, update, get, pause, resume, run, delete, list. */
function fakeAutomations(now: () => number = Date.now) {
  const rows = new Map<string, FakeAutomation>();
  let next = 0;
  let runs = 0;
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
  const status = (row: FakeAutomation) => ({
    id: row.id,
    enabled: row.enabled,
    nextRunAt: row.enabled ? (row.trigger.runAt ?? 1_900_000_000_000) : null,
    lastRunAt: null,
    lastRunStatus: null,
    lastError: null,
  });
  const find = (input: Record<string, unknown>) => {
    const row = rows.get(String(input["automationId"]));
    if (row === undefined || row.projectId !== input["projectId"]) {
      throw new Error("Automation not found");
    }
    return row;
  };
  const withExec = (row: FakeAutomation) =>
    Object.assign(status(row), { execution: row.execution });
  const setEnabled = (input: Record<string, unknown>, enabled: boolean) => {
    const row = find(input);
    row.enabled = enabled;
    return status(row);
  };
  const handlers: Record<string, (input: Record<string, unknown>) => unknown> = {
    automations_create: (input) => {
      if (state.refuseCreate !== null) throw new Error(state.refuseCreate);
      const row: FakeAutomation = {
        id: `auto_${++next}`,
        projectId: String(input["projectId"]),
        name: String(input["name"]),
        enabled: input["enabled"] !== false,
        trigger: input["trigger"] as FakeAutomation["trigger"],
        execution: input["execution"] as FakeAutomation["execution"],
        runs: [],
      };
      rows.set(row.id, row);
      return status(row);
    },
    automations_update: (input) => {
      const row = find(input);
      if (input["name"] !== undefined) row.name = String(input["name"]);
      if (input["trigger"] !== undefined)
        row.trigger = input["trigger"] as FakeAutomation["trigger"];
      return status(row);
    },
    automations_get: (input) => withExec(find(input)),
    automations_pause: (input) => setEnabled(input, false),
    automations_resume: (input) => setEnabled(input, true),
    automations_delete: (input) => (rows.delete(find(input).id), { ok: true }),
    automations_run: (input) => {
      const row = find(input);
      const run = { id: `arun_${++runs}`, trigger: "manual" as const };
      row.runs.push(run);
      setTimeout(() => void state.onRun?.(row, run.id), 0);
      return { run: { ...run, status: "running", startedAt: 1 } };
    },
    automations_list: (input) =>
      [...rows.values()].filter((row) => row.projectId === input["projectId"]).map(withExec),
  };
  async function call(method: string, input: Record<string, unknown>): Promise<unknown> {
    state.calls.push({ method, input });
    if (state.gate !== null && (state.gate.methods?.has(method) ?? true)) {
      state.inFlight++;
      try {
        await state.gate.until;
      } finally {
        state.inFlight--;
      }
    }
    if (state.down) throw new Error("plugin automations is not running");
    if (state.failNext.delete(method)) throw new Error(`${method} failed once`);
    const runAt = (input["trigger"] as { runAt?: number } | undefined)?.runAt;
    if (runAt !== undefined && runAt <= now())
      throw new Error("One-shot run time must be in the future");
    const handler = handlers[method];
    if (handler === undefined) throw new Error(`unexpected Automations method ${method}`);
    return handler(input);
  }
  return Object.assign(state, { call });
}

const built: { root: string; dispose(): Promise<void> }[] = [];
afterAll(async () => {
  for (const { root, dispose } of built.splice(0)) {
    await dispose().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

async function waitGate(gate: Promise<void> | null, signal?: AbortSignal): Promise<void> {
  if (gate === null) return;
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  if (signal === undefined) return gate;
  let onAbort!: () => void;
  try {
    await Promise.race([
      gate,
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(signal.reason ?? new Error("aborted"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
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

function createFakeHostState(options: FakeOptions, root: string) {
  let clock = 1_000;
  let serial = 0;
  return {
    internal: {
      options,
      bbProjects: [
        { id: "proj_plugins", name: "bb-plugins" },
        { id: "proj_rampage", name: "rampage" },
      ],
      iso: () => new Date(clock).toISOString(),
      nextSerial: () => ++serial,
      folderLimit: 64,
      serverRef: { current: null as Awaited<ReturnType<typeof start>> | null },
    },
    root,
    storageRoot: join(root, "thread-storage"),
    captainsDir: join(root, "Captains"),
    now: () => clock,
    setNow(at: number) {
      clock = at;
    },
    tasks: {
      projects: [...(options.tasksProjects ?? [])],
      presets: [...(options.presets ?? [])],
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
      onSpawn: undefined as ((threadId: string) => Promise<void> | void) | undefined,
    },
    pushes: [] as { method: string; input: unknown }[],
    sent: [] as { threadId: string; text: string; mode: string; senderThreadId?: string }[],
    permissionModes: new Map<string, "accept-edits" | "auto" | "full">(),
    sendFails: new Set<string>(),
    refusedSenders: new Set<string>(),
    interactions: new Map<string, unknown[]>(),
    pool: { status: { routing: {}, accounts: [] } as FakePool },
    retryDecisions: new Map<string, unknown>(),
    events: new Map<string, FakeEvent[]>(),
    eventsFail: new Set<string>(),
    eventsHang: new Set<string>(),
    timelines: new Map<string, FakeTimeline>(),
    timelineHold: {
      gate: null as Promise<void> | null,
      onCall: undefined as (() => void) | undefined,
    },
    archiveFails: new Set<string>(),
    threads: new Map<string, Thread>(),
    providerList: {
      value: DEFAULT_PROVIDERS.map(({ id, modes }) => ({
        id,
        available: true,
        permissionModes: [...modes],
      })) as FakeProvider[] | null,
      byHost: {} as Record<string, FakeProvider[] | null>,
    },
    providerCatalog: {
      value: DEFAULT_PROVIDERS.map(({ id, pluginName }) => ({
        id,
        enabled: true,
        pluginEnabled: true,
        pluginName,
      })) as FakeProviderCatalogEntry[] | null,
    },
    providerStates: {
      value: DEFAULT_PROVIDERS.map(({ id }) => ({
        providerId: id,
        status: "ready" as const,
      })) as FakeProviderState[] | null,
      byHost: {} as Record<string, FakeProviderState[] | null>,
      hold: null as Promise<void> | null,
    },
    projectSources: new Map<string, { hostId: string; isDefault: boolean; path?: string }[]>(),
    createdProjects: new Map<string, { id: string; name: string; hostId: string }>(),
    projectFolders: new Map<string, { id: string; path: string; sourceId: string }[]>(),
    goneSources: new Set<string>(),
    projectKinds: new Map<string, "standard" | "personal">(),
    projectBranches: new Map<string, string | null>(),
    connectedHosts: new Set<string>([SERVER_HOST]),
    projectRead: { wait: undefined as (() => Promise<void>) | undefined },
    sdkFailing: new Set<string>(),
    crewSnapshotHold: {
      gate: null as Promise<void> | null,
      afterCapture: null as Promise<void> | null,
    },
    interactionGetHold: { gate: null as Promise<void> | null, waiting: 0 },
    interactionListHolds: new Map<string, Promise<void>>(),
    browserSessions: new Map<string, Record<string, unknown>[]>(),
    metadata: new Map<string, Record<string, unknown>>(),
    queued: new Map<string, QueuedRow[]>(),
    busy: new Set<string>(),
    threadHolds: {
      get: null as Promise<void> | null,
      send: null as Promise<void> | null,
      list: null as Promise<void> | null,
    },
    threadFaults: { list: null as unknown, send: null as unknown, get: null as unknown },
    automations: fakeAutomations(() => clock),
    released: [] as { threadId: string; marked: boolean; registered: boolean }[],
  };
}

type FakeHostState = ReturnType<typeof createFakeHostState>;
function findBy<T>(items: readonly T[], pred: (item: T) => boolean, message: string): T {
  const hit = items.find(pred);
  if (hit === undefined) throw new Error(message);
  return hit;
}
const byId = <T extends { id: unknown }>(items: readonly T[], id: unknown, label: string) =>
  findBy(items, (entry) => entry.id === id, `${label} not found`);
const taskById = (state: FakeHostState, id: unknown): FakeTask =>
  findBy(state.tasks.tasks, (entry) => entry.id === id, `Task not found: ${String(id)}`);
const failIf = (state: FakeHostState, key: string) => {
  if (state.sdkFailing.has(key)) throw new Error(`${key} timed out`);
};
const requireThread = (state: FakeHostState, threadId: string): Thread => {
  const thread = state.threads.get(threadId);
  if (thread === undefined) throw httpError(`thread ${threadId} not found`, 404);
  return thread;
};
const patchThread = (state: FakeHostState, threadId: string, patch: Partial<Thread>): Thread => {
  const next = { ...requireThread(state, threadId), ...patch };
  state.threads.set(threadId, next);
  return next;
};
const metaKey = (threadId: string, pluginId: string) => `${threadId} ${pluginId}`;

function pushComment(
  state: FakeHostState,
  comment: Omit<FakeComment, "id" | "delivery" | "createdAt">,
): FakeComment {
  const created: FakeComment = {
    id: ULID(state.internal.nextSerial()),
    ...comment,
    delivery: { state: "delivered" },
    createdAt: state.internal.iso(),
  };
  state.tasks.comments.push(created);
  return created;
}

function liveStatusFor(state: FakeHostState, row: FakeTaskThread): string {
  return state.threads.get(row.threadId)?.status === "error" &&
    (row.liveStatus === "starting" || row.liveStatus === "working" || row.liveStatus === "idle")
    ? "failed"
    : row.liveStatus;
}

function attachTaskThread(
  state: FakeHostState,
  taskId: string,
  threadId: string,
  presetName: string,
): void {
  const liveStatus = state.threads.get(threadId)?.status === "error" ? "failed" : "starting";
  const now = state.internal.iso();
  const existing = state.tasks.taskThreads.find(
    (row) => row.taskId === taskId && row.threadId === threadId,
  );
  if (existing) Object.assign(existing, { presetName, liveStatus, updatedAt: now });
  else {
    state.tasks.taskThreads.push({
      taskId,
      threadId,
      presetName,
      liveStatus,
      attachedAt: now,
      updatedAt: now,
    });
  }
}

function snapshotFakeTask(state: FakeHostState, task: FakeTask) {
  const projectId =
    task.projectId ?? state.tasks.projects.find((e) => task.key.startsWith(`${e.prefix}-`))?.id;
  return {
    id: task.id,
    ...(projectId !== undefined && { projectId }),
    key: task.key,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority ?? "none",
    statusChangedAt: task.updatedAt,
    updatedAt: task.updatedAt,
  };
}

const maybeTask = (state: FakeHostState, task: FakeTask | undefined) => ({
  task: task === undefined ? null : snapshotFakeTask(state, task),
});

function addFakeTask(
  state: FakeHostState,
  key: string,
  overrides: Partial<Omit<FakeTask, "key">> = {},
): FakeTask {
  const task: FakeTask = {
    id: ULID(state.internal.nextSerial()),
    key,
    title: `Task ${key}`,
    status: "todo",
    updatedAt: state.internal.iso(),
    ...overrides,
  };
  state.tasks.tasks.push(task);
  return task;
}

type TasksRpcHandler = (
  state: FakeHostState,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
) => Promise<unknown> | unknown;

const TASKS_RPC_HANDLERS: Record<string, TasksRpcHandler> = {
  listProjects: (state) => ({ projects: state.tasks.projects }),
  createProject: (state, input) => {
    const project = {
      id: `tp_${state.internal.nextSerial()}`,
      name: String(input["name"]),
      prefix: String(input["prefix"]),
      linkedBbProjectId: (input["linkedBbProjectId"] as string | null) ?? null,
    };
    state.tasks.projects.push(project);
    return { project };
  },
  updateProject: (state, input) => {
    const project = byId(state.tasks.projects, input["projectId"], "project");
    project.linkedBbProjectId = input["linkedBbProjectId"] as string;
    return { project };
  },
  listPresets: (state) => ({ presets: state.tasks.presets }),
  createPreset: (state, input) => {
    if (state.tasks.presets.some((entry) => entry.name === input["name"])) {
      throw new Error("SqliteError: UNIQUE constraint failed: presets.name");
    }
    const preset = { id: `pr_${state.internal.nextSerial()}`, ...input } as Preset;
    state.tasks.presets.push(preset);
    return { preset };
  },
  updatePreset: (state, input) => {
    const { presetId, ...patch } = input;
    return { preset: Object.assign(byId(state.tasks.presets, presetId, "preset"), patch) };
  },
  getTask: (state, input) =>
    maybeTask(
      state,
      state.tasks.tasks.find((e) => e.id === input["taskId"]),
    ),
  getTaskByKey: (state, input) => {
    const key = String(input["taskKey"]);
    const { tasks } = state.tasks;
    return maybeTask(
      state,
      tasks.find((e) => e.key === key) ?? tasks.find((e) => e.formerKeys?.includes(key)),
    );
  },
  listTasks: listFakeTasks,
  listTaskThreads: (state, input) => ({
    taskThreads: state.tasks.taskThreads
      .filter((row) => row.taskId === input["taskId"])
      .map((row) => ({
        threadId: row.threadId,
        liveStatus: liveStatusFor(state, row),
        presetName: row.presetName,
      })),
  }),
  listAttachments: (state, input) => ({
    attachments: state.tasks.attachments.get(String(input["taskId"])) ?? [],
  }),
  listTaskPullRequests: (state, input) => {
    const taskId = String(input["taskId"]);
    return {
      pullRequests: state.tasks.pullRequests.get(taskId) ?? [],
      unavailableThreadIds: state.tasks.unavailablePullRequestThreads.get(taskId) ?? [],
    };
  },
  createTask: async (state, input, signal) => {
    const project = state.tasks.projects.find((entry) => entry.id === input["projectId"]);
    if (project === undefined) return { ok: false, error: { message: "project not found" } };
    const number =
      state.tasks.tasks.filter((task) => task.key.startsWith(`${project.prefix}-`)).length + 1;
    const task = addFakeTask(state, `${project.prefix}-${number}`, {
      title: String(input["title"]),
      description: String(input["description"] ?? ""),
      status: (input["status"] as string | undefined) ?? "backlog",
      priority: (input["priority"] as string | undefined) ?? "none",
    });
    if (state.tasks.createTaskHangs) await waitGate(NEVER, signal);
    return { ok: true, task: snapshotFakeTask(state, task) };
  },
  updateTask: (state, input) => {
    const task = taskById(state, input["taskId"]);
    if (typeof input["status"] === "string") task.status = input["status"];
    task.updatedAt = state.internal.iso();
    return { ok: true, task: snapshotFakeTask(state, task) };
  },
  taskThreadsAttach: async (state, input, signal) => {
    if (state.tasks.attachMode !== "hang-unattached") {
      const { id } = taskById(state, input["taskId"]);
      attachTaskThread(state, id, String(input["threadId"]), String(input["presetName"]));
    }
    if (state.tasks.attachMode !== "ok") await waitGate(NEVER, signal);
    return { threadId: input["threadId"] };
  },
  taskThreadsDetach: (state, input) => {
    const index = state.tasks.taskThreads.findIndex(
      (row) => row.taskId === input["taskId"] && row.threadId === input["threadId"],
    );
    if (index === -1) throw new Error(`Thread ${String(input["threadId"])} is not attached`);
    state.tasks.taskThreads.splice(index, 1);
    return { threadId: input["threadId"] };
  },
  crewSnapshot: async (state, input) => {
    await state.crewSnapshotHold.gate;
    const ids = new Set(input["threadIds"] as string[]);
    const rows = state.tasks.taskThreads
      .filter((row) => ids.has(row.threadId))
      .map((row) => {
        const report = state.tasks.comments.findLast(
          (comment) => comment.notifyParent && comment.threadId === row.threadId,
        );
        return {
          threadId: row.threadId,
          presetName: row.presetName,
          liveStatus: liveStatusFor(state, row),
          liveStatusChangedAt: row.updatedAt,
          attachedAt: row.attachedAt,
          updatedAt: row.updatedAt,
          task: snapshotFakeTask(state, taskById(state, row.taskId)),
          parentTask: null,
          lastNotifyingComment: report
            ? { id: report.id, createdAt: report.createdAt, delivery: report.delivery }
            : null,
        };
      });
    await state.crewSnapshotHold.afterCapture;
    return { rows };
  },
  createComment: async (state, input) => {
    const comment = pushComment(state, {
      taskId: taskById(state, input["taskId"]).id,
      body: String(input["body"]),
      authorName: (input["author"] as string | undefined) ?? "You",
      source: input["source"] as string | undefined,
      threadId: input["threadId"] as string | undefined,
      notifyParent: false,
    });
    await state.tasks.onComment?.(comment.body);
    return { comment: { id: comment.id } };
  },
  listComments: (state, input) => ({
    comments: state.tasks.comments
      .filter((c) => c.taskId === input["taskId"])
      .map((c) =>
        Object.assign({}, c, {
          attachments: c.attachments ?? [],
          source:
            typeof c.source === "object" && c.source !== null
              ? c.source
              : {
                  ...(c.source !== undefined && { kind: c.source }),
                  ...(c.threadId !== undefined && { threadId: c.threadId }),
                },
        }),
      ),
  }),
};

async function runTasksRpc(
  state: FakeHostState,
  method: string,
  input: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  state.tasks.calls.push({ method, input });
  if (state.tasks.down) throw new Error("plugin scott-tasks is not loaded");
  if (
    state.tasks.failing.has(method) ||
    state.tasks.failing.has(`${method}:${String(input["projectId"])}`)
  ) {
    throw new Error(`${method} is failing`);
  }
  const handler = TASKS_RPC_HANDLERS[method];
  if (handler === undefined) throw new Error(`unexpected Tasks method ${method}`);
  return handler(state, input, signal);
}

const disabledProviderIds = (state: FakeHostState) =>
  new Set(
    (state.providerCatalog.value ?? [])
      .filter((entry) => !entry.enabled || !entry.pluginEnabled)
      .map((entry) => entry.id),
  );

const enabledByHost = <K extends "providerStates" | "providerList">(
  state: FakeHostState,
  bucket: K,
  hostId: string | undefined,
) => {
  const { value, byHost } = state[bucket];
  const list =
    hostId !== undefined && Object.hasOwn(byHost, hostId) ? (byHost[hostId] ?? null) : value;
  if (list === null) {
    throw new Error(
      `${bucket === "providerList" ? "provider list" : "provider states"} unavailable`,
    );
  }
  const disabled = disabledProviderIds(state);
  return list.filter(
    (item) => !disabled.has("providerId" in item ? item.providerId : item.id),
  ) as NonNullable<FakeHostState[K]["value"]>;
};

type ThreadArg = { threadId: string };
type SourceArg = { projectId: string; sourceId: string };
type PluginMetaArg = { threadId: string; pluginId: string };
type EventsArgs = ThreadArg & {
  afterSeq?: string;
  beforeSeq?: string;
  types?: readonly string[];
  order?: "asc" | "desc";
  limit?: string;
  signal?: AbortSignal;
};
type TimelineArgs = ThreadArg & { includeNestedRows?: string; signal?: AbortSignal };
type UpdateMetaArgs = PluginMetaArg & { set?: Record<string, unknown>; remove?: string[] };
type PluginRpcArgs = {
  pluginId: string;
  method: string;
  input?: unknown;
  outputSchema: z.ZodType<unknown>;
  signal?: AbortSignal;
};
type SpawnArgs = Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] & {
  originPluginId?: string | null;
};

function createFakeSystemAndProvidersSdk(state: FakeHostState) {
  return {
    system: {
      config: async () => ({ primaryHostId: SERVER_HOST }) as never,
      providerStates: async ({
        hostId,
        providerId,
      }: { hostId?: string; providerId?: string } = {}) => {
        await state.providerStates.hold;
        return {
          providers: enabledByHost(state, "providerStates", hostId)
            .filter((e) => providerId === undefined || e.providerId === providerId)
            .map((e) => ({
              providerId: e.providerId,
              status: e.status,
              statusMessage: e.statusMessage ?? null,
              loginCommand: e.loginCommand ?? null,
              localLoginCommand: e.localLoginCommand ?? null,
            })),
        } as never;
      },
    },
    providers: {
      catalog: async () => {
        if (state.providerCatalog.value === null) throw new Error("provider catalog unavailable");
        return state.providerCatalog.value.map((entry) => ({
          ...entry,
          available: entry.enabled && entry.pluginEnabled,
        })) as never;
      },
      list: async ({ hostId }: { hostId?: string } = {}) =>
        enabledByHost(state, "providerList", hostId).map((p) => ({
          id: p.id,
          available: p.available,
          capabilities: { permissionModes: p.permissionModes },
          maintenance: { health: p.reportsHealth ?? true, installation: true, usage: true },
        })) as never,
    },
  };
}

const mapSources = (
  sources: { hostId: string; isDefault: boolean; path?: string }[],
  projectId: string,
  path: string,
) => sources.map((s) => Object.assign({ id: `src_${projectId}_${s.hostId}`, path }, s));

function createdSources(
  state: FakeHostState,
  path: string,
  project: { id: string; hostId: string },
) {
  const extra = mapSources(state.projectSources.get(project.id) ?? [], project.id, path);
  return [
    ...extra,
    { id: `src_${project.id}`, hostId: project.hostId, path, isDefault: extra.length === 0 },
  ];
}

function repoSources(state: FakeHostState, projectId: string, name: string) {
  const path = join(state.root, "git", name);
  const listed = state.projectSources.get(projectId);
  return listed !== undefined
    ? mapSources(listed, projectId, path)
    : [{ id: `src_${projectId}`, hostId: SERVER_HOST, path, isDefault: true }];
}

function createFakeHostsAndProjectsSdk(state: FakeHostState) {
  let folderSerial = 0;
  const hostName = (id: string) => (id === MAC_HOST ? "Local Mac" : id);
  const createdProject = (path: string, p: { id: string; name: string; hostId: string }) => ({
    id: p.id,
    name: p.name,
    kind: "standard",
    sources: createdSources(state, path, p),
  });
  const experimental_folders = {
    list: async ({ projectId, sourceId }: SourceArg) => {
      if (state.goneSources.has(sourceId)) {
        throw httpError(`HTTP 404: source ${sourceId} not found`, 404);
      }
      return (state.projectFolders.get(projectId) ?? [])
        .filter((f) => f.sourceId === sourceId)
        .map(({ id, path }) => ({ id, path })) as never;
    },
    add: async ({ projectId, sourceId, path }: SourceArg & { path: string }) => {
      failIf(state, "folders.add");
      const folders = state.projectFolders.get(projectId) ?? [];
      const mine = folders.filter((f) => f.sourceId === sourceId);
      if (mine.some((f) => f.path === path)) {
        throw httpError(
          `HTTP 409: Folder ${path} is already listed`,
          409,
          "project_source_folder_conflict",
        );
      }
      if (mine.length >= state.internal.folderLimit) {
        throw httpError(
          `HTTP 409: A project checkout can have at most ${state.internal.folderLimit} folders`,
          409,
          "invalid_request",
        );
      }
      const folder = { id: `fld_${++folderSerial}`, path, sourceId };
      state.projectFolders.set(projectId, [...folders, folder]);
      return { id: folder.id, path } as never;
    },
    remove: async ({ projectId, sourceId, folderId }: SourceArg & { folderId: string }) => {
      failIf(state, "folders.remove");
      state.projectFolders.set(
        projectId,
        (state.projectFolders.get(projectId) ?? []).filter(
          (f) => f.id !== folderId || f.sourceId !== sourceId,
        ),
      );
      return { ok: true } as never;
    },
  };
  return {
    hosts: {
      list: async () => {
        failIf(state, "hosts.list");
        return [SERVER_HOST, MAC_HOST].map((id) => ({
          id,
          name: hostName(id),
          status: state.connectedHosts.has(id) ? "connected" : "disconnected",
        })) as never;
      },
      get: async ({ hostId }: { hostId: string }) => ({
        ...makeHostResponse({ id: hostId, name: hostName(hostId) }),
        connectMachineId: null,
        threadStorageRootPath: hostId === SERVER_HOST ? state.storageRoot : null,
      }),
    },
    projects: {
      list: async () => {
        failIf(state, "projects.list");
        return [
          ...state.internal.bbProjects.map((project) => ({
            ...project,
            sources: repoSources(state, project.id, project.name),
          })),
          ...[...state.createdProjects.entries()].map(([path, project]) =>
            createdProject(path, project),
          ),
        ] as never;
      },
      get: async ({ projectId }: { projectId: string }) => {
        await state.projectRead.wait?.();
        failIf(state, "projects.get");
        const created = [...state.createdProjects.entries()].find(([, p]) => p.id === projectId);
        if (created !== undefined) return createdProject(created[0], created[1]) as never;
        return {
          id: projectId,
          name: projectId,
          kind: state.projectKinds.get(projectId) ?? "standard",
          sources: state.projectSources.get(projectId) ?? [
            { hostId: SERVER_HOST, isDefault: true },
          ],
        } as never;
      },
      sources: state.internal.options.noProjectFolders === true ? {} : { experimental_folders },
      branches: async ({ projectId, hostId }: { projectId: string; hostId?: string }) => {
        if (state.sdkFailing.has("projects.branches")) {
          throw httpError("HTTP 409: Host is not connected", 409, "host_unavailable");
        }
        const key =
          hostId !== undefined && state.projectBranches.has(`${projectId}:${hostId}`)
            ? `${projectId}:${hostId}`
            : projectId;
        const defaultWorktreeBaseBranch = state.projectBranches.has(key)
          ? (state.projectBranches.get(key) ?? null)
          : "main";
        return { defaultWorktreeBaseBranch } as never;
      },
      create: async (args: { name: string; source: { hostId: string; path: string } }) => {
        const { path, hostId } = args.source;
        const project = state.createdProjects.get(path) ?? {
          id:
            path === state.captainsDir
              ? "proj_captains"
              : `proj_cap_${basename(path).replace(/[^a-z0-9]/gu, "_")}`,
          name: args.name,
          hostId,
        };
        state.createdProjects.set(path, project);
        return {
          id: project.id,
          name: project.name,
          sources: [{ ...args.source, id: `src_${project.id}`, isDefault: true }],
        } as never;
      },
    },
  };
}

function createFakeThreadsLifecycleSdk(state: FakeHostState) {
  const enqueue = (threadId: string, text: string, waitingOn: Parameters<typeof queuedRow>[2]) => {
    const row = queuedRow(`qm_${state.internal.nextSerial()}`, text, waitingOn);
    state.queued.set(threadId, [...(state.queued.get(threadId) ?? []), row]);
    return row;
  };
  return {
    spawn: async (args: SpawnArgs) => {
      const isCrew = !(args.pluginMetadata as Record<string, unknown> | undefined)?.["captain"];
      if (isCrew && state.spawn.mode === "refuse") {
        throw state.spawn.error ?? new Error("spawn refused: model not available");
      }
      const thread = makeFakeSpawnedThread(args, isCrew, state.internal.nextSerial(), state.now());
      state.threads.set(thread.id, thread);
      if (args.pluginMetadata !== undefined) {
        state.metadata.set(
          metaKey(thread.id, args.originPluginId ?? "captain"),
          structuredClone(args.pluginMetadata as Record<string, unknown>),
        );
      }
      if (isCrew) await state.spawn.onSpawn?.(thread.id);
      if (args.sendAt !== undefined) {
        enqueue(
          thread.id,
          args.prompt ?? "",
          state.internal.options.pluginHold === true
            ? { kind: "plugin", pluginId: "concurrency-limit", reason: "at its cap" }
            : { kind: "time" },
        );
      }
      return thread as never;
    },
    queuedMessages: {
      delete: async ({ threadId, queuedMessageId }: ThreadArg & { queuedMessageId: string }) => {
        state.queued.set(
          threadId,
          (state.queued.get(threadId) ?? []).filter((row) => row.id !== queuedMessageId),
        );
        return { ok: true } as never;
      },
      list: async ({ threadId }: ThreadArg) => (state.queued.get(threadId) ?? []) as never,
      send: async ({ threadId, queuedMessageId }: ThreadArg & { queuedMessageId: string }) => {
        if (state.internal.options.queueSendDown === true) {
          throw new Error("queued message is claimed");
        }
        const rows = state.queued.get(threadId) ?? [];
        const row = findBy(
          rows,
          (entry) => entry.id === queuedMessageId,
          `queued message ${queuedMessageId} not found`,
        );
        state.queued.set(
          threadId,
          rows.filter((entry) => entry !== row),
        );
        state.released.push({
          threadId,
          marked: state.metadata.has(metaKey(threadId, "genui")),
          registered: state.internal.serverRef.current?.registry.get(threadId) !== null,
        });
        return { ok: true, delivery: "sent" } as never;
      },
    },
    get: async ({ threadId, signal }: ThreadArg & { signal?: AbortSignal }) => {
      await waitGate(state.threadHolds.get, signal);
      if (state.threadFaults.get !== null) throw state.threadFaults.get;
      return requireThread(state, threadId) as never;
    },
    send: async (args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]) => {
      const held = state.internal.serverRef.current?.store.holdsDispatch(args.threadId);
      await state.threadHolds.send;
      if (state.sendFails.has(args.threadId)) throw new Error(`thread ${args.threadId} is busy`);
      if (args.senderThreadId !== undefined && state.refusedSenders.has(args.senderThreadId)) {
        throw httpError("sender is not a valid parent", undefined, "parent_thread_invalid");
      }
      if (state.threadFaults.send !== null) throw state.threadFaults.send;
      const target = state.threads.get(args.threadId);
      if (target !== undefined && disabledProviderIds(state).has(target.providerId)) {
        throw httpError(
          `HTTP 409: Provider "${target.providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
          409,
        );
      }
      const text = args.input[0]?.type === "text" ? args.input[0].text : "";
      if (held) {
        const row = enqueue(args.threadId, text, { kind: "plugin", pluginId: "captain" });
        Object.assign(row, {
          content: args.input,
          sendAt: args.sendAt ?? null,
          senderThreadId: args.senderThreadId ?? null,
        });
        return { ok: true, delivery: "queued", queuedMessage: row } as never;
      }
      if (args.sendAt !== undefined)
        return {
          ok: true,
          delivery: "queued",
          queuedMessage: enqueue(args.threadId, text, { kind: "time" }),
        } as never;
      state.sent.push({
        threadId: args.threadId,
        text,
        mode: args.mode,
        senderThreadId: args.senderThreadId,
      });
      if (args.mode === "queue-if-active" && state.busy.has(args.threadId)) {
        return {
          ok: true,
          delivery: "queued",
          queuedMessage: enqueue(args.threadId, text, { kind: "turn" }),
        } as never;
      }
      const events = state.events.get(args.threadId) ?? [];
      events.push({ type: "message", createdAt: state.now(), data: { text } });
      state.events.set(args.threadId, events);
      return { ok: true, delivery: "sent" } as never;
    },
    unarchive: async ({ threadId }: ThreadArg) => {
      patchThread(state, threadId, { archivedAt: null });
      return { ok: true } as never;
    },
    archive: async ({ threadId }: ThreadArg) => {
      if (state.archiveFails.has(threadId)) throw new Error(`archive of ${threadId} failed`);
      if (state.threads.has(threadId)) patchThread(state, threadId, { archivedAt: 5_000 });
      return { ok: true } as never;
    },
  };
}

function createFakeThreadsInspectSdk(state: FakeHostState) {
  return {
    interactions: {
      list: async ({ threadId }: ThreadArg) => {
        await state.interactionListHolds.get(threadId);
        return (state.interactions.get(threadId) ?? []).filter(
          (each) => (each as { status?: unknown }).status === "pending",
        ) as never;
      },
      get: async ({ threadId, interactionId }: ThreadArg & { interactionId: string }) => {
        const hold = state.interactionGetHold;
        if (hold.gate !== null) {
          hold.waiting += 1;
          await hold.gate;
          hold.waiting -= 1;
        }
        const found = (state.interactions.get(threadId) ?? []).find(
          (each) => (each as { id?: unknown }).id === interactionId,
        );
        if (found === undefined) throw httpError(`no interaction ${interactionId}`, 404);
        return found as never;
      },
    },
    defaultExecutionOptions: async ({ threadId }: ThreadArg) =>
      ({
        model: "claude-opus-5-5",
        permissionMode: state.permissionModes.get(threadId) ?? "full",
        reasoningLevel: "high",
        serviceTier: "default",
        source: "client/thread/start",
      }) as never,
    list: async (
      args: { parentThreadId?: string; archived?: boolean; offset?: number; limit?: number } = {},
    ) => {
      await state.threadHolds.list;
      if (state.threadFaults.list !== null) throw state.threadFaults.list;
      return [...state.threads.values()]
        .filter(
          (thread) =>
            (args.parentThreadId === undefined || thread.parentThreadId === args.parentThreadId) &&
            (args.archived === undefined || (thread.archivedAt !== null) === args.archived),
        )
        .slice(
          args.offset ?? 0,
          args.limit === undefined ? undefined : (args.offset ?? 0) + args.limit,
        ) as never;
    },
    update: async ({ threadId, ...patch }: ThreadArg & Partial<Thread>) => {
      failIf(state, "threads.update");
      return patchThread(state, threadId, patch) as never;
    },
    getPluginMetadata: async ({ threadId, pluginId }: PluginMetaArg) => {
      requireThread(state, threadId);
      return structuredClone(state.metadata.get(metaKey(threadId, pluginId)) ?? {}) as never;
    },
    experimental_listPluginMetadata: async ({
      threadIds,
      pluginId,
    }: {
      threadIds: string[];
      pluginId: string;
    }) =>
      ({
        threads: threadIds.flatMap((threadId) => {
          const entry = state.metadata.get(metaKey(threadId, pluginId));
          return entry === undefined ? [] : [{ threadId, metadata: structuredClone(entry) }];
        }),
      }) as never,
    updatePluginMetadata: async ({ threadId, pluginId, set = {}, remove = [] }: UpdateMetaArgs) => {
      if (state.internal.options.metadataDown === true) throw new Error("metadata write refused");
      if (state.internal.options.metadataDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, state.internal.options.metadataDelayMs));
      }
      requireThread(state, threadId);
      const key = metaKey(threadId, pluginId);
      const next: Record<string, unknown> = { ...state.metadata.get(key), ...set };
      for (const field of remove) delete next[field];
      state.metadata.set(key, next);
      return next as never;
    },
    events: {
      list: async ({ threadId, types, order, limit, signal, afterSeq, beforeSeq }: EventsArgs) => {
        if (
          limit !== undefined &&
          (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 100)
        )
          throw new Error("event limit must be 1 to 100");
        if (state.eventsFail.has(threadId)) throw new Error(`events of ${threadId} failed`);
        if (state.eventsHang.has(threadId)) await waitGate(NEVER, signal);
        const rows = (state.events.get(threadId) ?? [])
          .map((event, index) =>
            Object.assign(
              { id: `evt_${index}`, threadId, seq: index, scope: { kind: "thread" } },
              event,
            ),
          )
          .filter(
            (event) =>
              (afterSeq === undefined || event.seq > Number(afterSeq)) &&
              (beforeSeq === undefined || event.seq < Number(beforeSeq)) &&
              (types === undefined || types.includes(event.type)),
          );
        const ordered = order === "desc" ? rows.reverse() : rows;
        return (limit === undefined ? ordered : ordered.slice(0, Number(limit))) as never;
      },
    } as never,
    timeline: async ({ threadId, signal }: TimelineArgs) => {
      state.timelineHold.onCall?.();
      await waitGate(state.timelineHold.gate, signal);
      const entry = state.timelines.get(threadId);
      return {
        rows: entry?.rows ?? [],
        timelinePage: entry?.timelinePage ?? {
          historySnapshot: "snap_1",
          olderCursor: null,
          olderRowsSourceSeqEnd: null,
          returnedSegmentCount: entry?.rows.length ?? 0,
        },
        activeThinking: entry?.activeThinking ?? null,
        activeWorkflows: entry?.activeWorkflows ?? [],
        activeBackgroundCommands: entry?.activeBackgroundCommands ?? [],
      } as never;
    },
  };
}

async function resolveFakePluginRpc(state: FakeHostState, args: PluginRpcArgs): Promise<unknown> {
  const input = (args.input ?? {}) as Record<string, unknown>;
  switch (args.pluginId) {
    case "automations":
      return state.automations.call(args.method, input);
    case "scott-tasks":
      if (state.internal.options.v2 && (args.method.startsWith("v2") || args.method === "version"))
        return state.internal.options.v2.handle(args.method, input);
      return runTasksRpc(state, args.method, input, args.signal);
    case "account-pool":
      if (state.pool.status === null) throw new Error("plugin account-pool is not loaded");
      return { accepting: true, ...state.pool.status };
    case "provider-retry":
      return state.retryDecisions.get(String(input["threadId"])) ?? null;
    case "push-notifications":
      if (state.internal.options.pushDown === true) {
        throw new Error("plugin push-notifications is not loaded");
      }
      state.pushes.push({ method: args.method, input });
      return args.method === "notifications.send"
        ? { ok: true, channels: ["web"] }
        : { own: input["level"], ancestorCap: null };
    case "browser-automation":
      if (args.method === "list") return state.browserSessions.get(String(input["threadId"])) ?? [];
      break;
  }
  throw new Error(`unexpected plugin ${args.pluginId}`);
}

function createFakeSdk(state: FakeHostState) {
  return {
    ...createFakeSystemAndProvidersSdk(state),
    ...createFakeHostsAndProjectsSdk(state),
    threads: { ...createFakeThreadsLifecycleSdk(state), ...createFakeThreadsInspectSdk(state) },
    environments: {
      get: async () => ({ id: "env_mac", hostId: MAC_HOST, path: "/repo" }) as never,
    },
    files: {
      read: async ({ path }: { path: string }) =>
        ({ content: readFileSync(path, "utf8"), contentEncoding: "utf8" }) as never,
    },
    plugins: {
      callRpc: async (args: PluginRpcArgs) =>
        args.outputSchema.parse(await resolveFakePluginRpc(state, args)),
    },
  };
}

function listFakeTasks(state: FakeHostState, input: Record<string, unknown>) {
  const { tasks } = state;
  if (input["cursor"] !== undefined && tasks.staleTaskPages > 0) {
    tasks.staleTaskPages -= 1;
    throw httpError(
      "HTTP 500: task-list data changed after this cursor was issued; restart pagination without --cursor",
      undefined,
      "handler_error",
    );
  }
  const projectId = input["projectId"] as string | undefined;
  const statuses = input["statuses"] as string[] | undefined;
  const taskIds = input["taskIds"] as string[] | undefined;
  if (taskIds !== undefined && taskIds.length > 500) throw new Error("taskIds: too many ids");
  const search = input["search"] as string | undefined;
  const parentTaskId = input["parentTaskId"] as string | null | undefined;
  const prefix = projectId && tasks.projects.find((e) => e.id === projectId)?.prefix;
  const matching = tasks.tasks.filter(
    (t) =>
      (projectId === undefined || (prefix !== undefined && t.key.startsWith(`${prefix}-`))) &&
      (parentTaskId === undefined || (t.parentTaskId ?? null) === parentTaskId) &&
      (statuses === undefined || statuses.includes(t.status)) &&
      (taskIds === undefined || taskIds.includes(t.id)) &&
      (search === undefined || `${t.title}\n${t.description ?? ""}`.includes(search)),
  );
  const start = Number(input["cursor"] ?? 0);
  const end = start + Number(input["limit"] ?? 100);
  return {
    tasks: matching.slice(start, end).map((t) => snapshotFakeTask(state, t)),
    nextCursor: end < matching.length ? String(end) : null,
  };
}

function makeFakeSpawnedThread(
  args: SpawnArgs,
  isCrew: boolean,
  number: number,
  clock: number,
): Thread {
  const isWorktree =
    args.environment.type === "host" && args.environment.workspace.type === "managed-worktree";
  const slug = (args.title ?? "task").split(" · ")[0]?.toLowerCase() || "task";
  return makeThread({
    id: isCrew ? `thr_crew${number}` : `thr_captain${number}`,
    projectId: args.projectId,
    providerId: args.providerId ?? "claude-code",
    title: args.title ?? null,
    status: isCrew ? "starting" : "idle",
    parentThreadId: args.parentThreadId ?? null,
    parentNotifications: args.parentNotifications ?? "auto",
    originPluginId: args.originPluginId ?? null,
    environmentId: "env_mac",
    createdAt: clock,
    updatedAt: clock,
    ...(isCrew && {
      environmentIsWorktree: isWorktree,
      environmentBranchName: isWorktree ? `crew/${slug}-${number}` : "main",
    }),
  });
}

function hostHelpers(state: FakeHostState) {
  return {
    setFolderLimit: (limit: number) => void (state.internal.folderLimit = limit),
    addThread: (overrides: Partial<Thread> & { id: string }) => {
      const thread = makeThread(overrides);
      state.threads.set(thread.id, thread);
      return thread;
    },
    updateThread: (threadId: string, patch: Partial<Thread>) => patchThread(state, threadId, patch),
    addTask: (key: string, overrides?: Partial<Omit<FakeTask, "key">>) =>
      addFakeTask(state, key, overrides),
    attach: (taskId: string, threadId: string, presetName: string) =>
      attachTaskThread(state, taskId, threadId, presetName),
    report: (taskKey: string, threadId: string, body = "Final: done") =>
      pushComment(state, {
        taskId: findBy(state.tasks.tasks, (item) => item.key === taskKey, `no task ${taskKey}`).id,
        body,
        authorName: "agent",
        source: "agent",
        threadId,
        notifyParent: true,
      }),
  };
}

export async function captainHost(options: FakeOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "captain-test-"));
  const entry: (typeof built)[number] = { root, dispose: async () => undefined };
  built.push(entry);
  const state = createFakeHostState(options, root);
  const host = createFakePluginHost({
    pluginId: "captain",
    dataDir: root,
    agentSkillIds: manifestSkillIds(),
    sdk: createFakeSdk(state) as never,
  });
  let current = host;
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
    state.internal.serverRef.current = server;
    await server.ready;
    await server.defaultsReady;
  }
  await boot(host.bb);
  if (options.tasksMode === "v2" && options.manifest !== null)
    server.store.migrateReferences(
      JSON.stringify({
        version: 1,
        export: {
          digest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
          pages: [],
        },
        tasks: [],
        dependencies: [],
      }),
      "",
      true,
    );

  async function reload(duringGap?: () => Promise<void>): Promise<void> {
    if (duringGap !== undefined) {
      current = await current.harness.lifecycle.reload(() => {});
      await duringGap();
    }
    current = await current.harness.lifecycle.reload(boot);
  }

  const { internal: _internal, ...exposed } = state;

  return {
    ...host,
    ...exposed,
    ...hostHelpers(state),
    get server() {
      return server;
    },
    reload,
    database: () => current.bb.storage.database(),
    currentInspection: () => current.harness.inspection,
    sdkCalls: <T = Record<string, unknown>>(path: string) =>
      current.harness.inspection.sdk.callsTo(path).map(([args]) => (args ?? {}) as T),
    logs: () => current.harness.inspection.logEntries,
    rpcInvalidations: () => current.harness.inspection.experimental_rpcInvalidations,
    callRpc: (method: string, input: unknown) => current.harness.behavior.callRpc(method, input),
    runCli: (argv: string[], cliOptions: { threadId?: string; cwd?: string } = {}) =>
      current.harness.behavior.runCli(argv, cliOptions),
    resolveConfig: (overrides: Parameters<typeof makePluginAgentConfigurationContext>[0]) =>
      current.harness.behavior.resolveAgentConfiguration(
        makePluginAgentConfigurationContext(overrides),
      ),
  };
}

export type CaptainHost = Awaited<ReturnType<typeof captainHost>>;

export const crewSpawns = (host: CaptainHost): Record<string, unknown>[] =>
  host.harness.inspection.sdk
    .callsTo("threads.spawn")
    .map(([args]) => args as Record<string, unknown>)
    .filter(
      (args) => !(args["pluginMetadata"] as Record<string, unknown> | undefined)?.["captain"],
    );

export async function newCaptain(
  host: CaptainHost,
  args: string[] = ["--name", "Plugins", "--repo", "bb-plugins"],
): Promise<string> {
  const result = await host.runCli(["new", ...args, "--json"]);
  if (result.exitCode !== 0)
    throw new Error(`captain new failed: ${result.stdout}${result.stderr}`);
  const id = parseCliJson(result.stdout).results[0]?.["id"];
  if (typeof id !== "string") throw new Error("captain new printed no id");
  return id;
}

export function clearRoutines(host: CaptainHost, captainId: string): void {
  for (const routine of host.server.store.routinesOf(captainId)) {
    if (routine.automationId !== null) host.automations.rows.delete(routine.automationId);
    host.server.store.deleteRoutine(routine.id);
  }
  if (host.server.store.allRoutines().length === 0) {
    host.bb.storage.database().prepare("DELETE FROM sqlite_sequence WHERE name = 'routines'").run();
  }
  host.automations.calls.length = 0;
}

type CliJson = {
  ok: boolean;
  results: Record<string, unknown>[];
  blockers: { reason: string; fix: string }[];
};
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
  for (const task of tasks ?? []) {
    if (typeof task === "string") host.addTask(task);
    else host.addTask(task.key, task);
  }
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
  const rpc = <T = unknown>(method: string, input: unknown = {}) =>
    host.callRpc(method, input) as Promise<T>;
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
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

export function expectNoLeakedSecret(host: CaptainHost, secret: string) {
  const db = host.bb.storage.database();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  for (const suffix of ["", "-wal", "-shm"]) {
    const file = `${db.name}${suffix}`;
    let content = "";
    try {
      content = readFileSync(file, "utf8");
    } catch (error) {
      if (
        suffix !== "" &&
        error !== null &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ) {
        continue;
      }
      throw error;
    }
    expect(content).not.toContain(secret);
  }
  expect(JSON.stringify(host.sent)).not.toContain(secret);
  expect(JSON.stringify(host.logs())).not.toContain(secret);
}

export function expectUsesIndex(
  host: CaptainHost,
  sql: string,
  params: unknown[],
  indexName: string,
) {
  const plan = host.bb.storage
    .database()
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params) as { detail: string }[];
  expect(plan.map((r) => r.detail).join("\n")).toContain(`USING INDEX ${indexName}`);
}
