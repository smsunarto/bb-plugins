/**
 * A fake bb for Captain's tests: the SDK harness, a real thread-storage
 * directory on disk, and in-memory stand-ins for the Tasks and push RPCs that
 * record what they were sent. Not imported by the server.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  createFakePluginHost,
  makeHostResponse,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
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
type Thread = ReturnType<typeof makeThreadResponse> & {
  hasPendingInteraction: boolean;
  environmentIsWorktree: boolean | null;
  environmentBranchName: string | null;
  activity: {
    activeBackgroundAgentCount: number;
    activeBackgroundCommandCount: number;
    activePlanModeCount: number;
    activeWorkflowCount: number;
  };
};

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
export type AttachMode = "ok" | "hang" | "hang-unattached";
export type SpawnMode = "ok" | "refuse";

export type FakeOptions = {
  bbProjects?: { id: string; name: string }[];
  tasksProjects?: TasksProject[];
  presets?: Preset[];
  tasksDown?: boolean;
  pushDown?: boolean;
  metadataDown?: boolean;
  queueSendDown?: boolean;
  metadataDelayMs?: number;
  pluginHold?: boolean;
  noProjectFolders?: boolean;
  tasksDeadlineMs?: number;
  crewPollMs?: number;
  pokeDebounceMs?: number;
  captainDeadlineMs?: number;
  fallbackCheck?: StartOptions["fallbackCheck"];
  maintenanceDeadlineMs?: number;
  threadDeadlineMs?: number;
  driveScanMs?: number;
  tasksPollMs?: number;
  defaultTimezone?: string;
  shipData?: ShipDataProvider;
};

type FakePr = {
  url: string;
  number: number;
  title: string;
  state: "open" | "draft" | "merged" | "closed";
  threadIds: string[];
};

function noopShipDataProvider(pullRequests: Map<string, FakePr[]>): ShipDataProvider {
  return {
    readRepoInfo: async (repo) => ({
      nameWithOwner: repo,
      isFork: false,
      parent: null,
      defaultBranch: "main",
    }),
    readPullRequest: async (_repo, prNumber) => {
      for (const list of pullRequests.values()) {
        const hit = list.find((pr) => pr.number === prNumber);
        if (hit !== undefined) {
          return {
            number: hit.number,
            title: hit.title,
            url: hit.url,
            state: hit.state,
            baseBranch: "main",
            headSha: null,
          };
        }
      }
      return null;
    },
    findPullRequestForHead: async () => null,
    readCompare: async (_repo, _baseRef, head) => ({
      mergeBase: "0".repeat(40),
      commits: [{ sha: head, subject: "stub commit" }],
      commitsTruncated: false,
      files: [],
      filesTruncated: false,
      totalAdditions: 0,
      totalDeletions: 0,
    }),
    readChecks: async () => EMPTY_CHECKS,
    readBranchHead: async () => null,
  };
}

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

type QueuedRow = {
  id: string;
  text: string;
  state: string;
  content: { type: "text"; text: string; mentions: [] }[];
  waitingOn: { kind: string; pluginId?: string; reason?: string };
};

export const queuedRow = (
  id: string,
  text: string,
  waitingOn: QueuedRow["waitingOn"],
): QueuedRow => ({
  id,
  text,
  state: waitingOn.kind === "time" ? "scheduled" : "queued",
  content: [{ type: "text", text, mentions: [] }],
  waitingOn,
});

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
    automations_get: (input) => {
      const row = find(input);
      return { ...status(row), execution: row.execution };
    },
    automations_pause: (input) => setEnabled(input, false),
    automations_resume: (input) => setEnabled(input, true),
    automations_delete: (input) => {
      find(input);
      rows.delete(String(input["automationId"]));
      return { ok: true };
    },
    automations_run: (input) => {
      const row = find(input);
      const run = { id: `arun_${++runs}`, trigger: "manual" as const };
      row.runs.push(run);
      setTimeout(() => void state.onRun?.(row, run.id), 0);
      return { run: { ...run, status: "running", startedAt: 1 } };
    },
    automations_list: (input) =>
      [...rows.values()]
        .filter((row) => row.projectId === input["projectId"])
        .map((row) => Object.assign(status(row), { execution: row.execution })),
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
    if (runAt !== undefined && runAt <= now()) {
      throw new Error("One-shot run time must be in the future");
    }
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
  if (signal === undefined) {
    await gate;
    return;
  }
  let onAbort!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([gate, aborted]);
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

function withListFields(
  thread: ReturnType<typeof makeThreadResponse>,
  extra: Partial<Thread> = {},
): Thread {
  return {
    hasPendingInteraction: false,
    environmentIsWorktree: null,
    environmentBranchName: null,
    activity: {
      activeBackgroundAgentCount: 0,
      activeBackgroundCommandCount: 0,
      activePlanModeCount: 0,
      activeWorkflowCount: 0,
    },
    ...thread,
    ...extra,
  } as Thread;
}

function createFakeHostState(options: FakeOptions, root: string) {
  let clock = 1_000;
  let serial = 0;
  return {
    options,
    root,
    storageRoot: join(root, "thread-storage"),
    captainsDir: join(root, "Captains"),
    bbProjects: options.bbProjects ?? [
      { id: "proj_plugins", name: "bb-plugins" },
      { id: "proj_rampage", name: "rampage" },
    ],
    now: () => clock,
    setNow(at: number) {
      clock = at;
    },
    iso: () => new Date(clock).toISOString(),
    nextSerial: () => ++serial,
    tasks: {
      projects: [...(options.tasksProjects ?? [])],
      presets: [...(options.presets ?? [])],
      calls: [] as { method: string; input: unknown }[],
      tasks: [] as FakeTask[],
      taskThreads: [] as FakeTaskThread[],
      pullRequests: new Map<string, FakePr[]>(),
      unavailablePullRequestThreads: new Map<string, string[]>(),
      listTaskPullRequestsFails: false,
      attachments: new Map<string, { id: string; fileName: string }[]>(),
      comments: [] as FakeComment[],
      attachMode: "ok" as AttachMode,
      onComment: undefined as ((body: string) => Promise<void> | void) | undefined,
      down: options.tasksDown === true,
      failing: new Set<string>(),
      staleTaskPages: 0,
      createTaskHangs: false,
    },
    spawn: {
      mode: "ok" as SpawnMode,
      error: null as Error | null,
      branchesError: null as Error | null,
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
    events: new Map<
      string,
      {
        type: string;
        createdAt: number;
        data: unknown;
        scope?: { kind: string; turnId?: string };
      }[]
    >(),
    eventsFail: new Set<string>(),
    eventsHang: new Set<string>(),
    timelines: new Map<
      string,
      {
        rows: unknown[];
        timelinePage?: { olderCursor: { anchorId: string; anchorSeq: number } | null };
        activeThinking?: unknown;
        activeWorkflows?: { turnId?: string | null }[];
        activeBackgroundCommands?: { turnId?: string | null }[];
      }
    >(),
    timelineCalls: [] as { threadId: string; includeNestedRows?: string; signal?: AbortSignal }[],
    timelineHold: {
      gate: null as Promise<void> | null,
      onCall: undefined as (() => void) | undefined,
    },
    archiveFails: new Set<string>(),
    threads: new Map<string, Thread>(),
    providerList: {
      value: DEFAULT_PROVIDERS.map(({ id, modes }): FakeProvider => ({
        id,
        available: true,
        permissionModes: [...modes],
      })) as FakeProvider[] | null,
      byHost: {} as Record<string, FakeProvider[] | null>,
      reads: [] as (string | undefined)[],
    },
    providerCatalog: {
      value: DEFAULT_PROVIDERS.map(({ id, pluginName }): FakeProviderCatalogEntry => ({
        id,
        enabled: true,
        pluginEnabled: true,
        pluginName,
      })) as FakeProviderCatalogEntry[] | null,
      reads: 0,
    },
    providerStates: {
      value: DEFAULT_PROVIDERS.map(({ id }): FakeProviderState => ({
        providerId: id,
        status: "ready",
      })) as FakeProviderState[] | null,
      byHost: {} as Record<string, FakeProviderState[] | null>,
      reads: [] as { hostId: string | undefined; providerId: string | undefined }[],
      hold: null as Promise<void> | null,
    },
    projectSources: new Map<string, { hostId: string; isDefault: boolean; path?: string }[]>(),
    createdProjects: new Map<string, { id: string; name: string; hostId: string }>(),
    projectFolders: new Map<string, { id: string; path: string; sourceId: string }[]>(),
    folderLimit: 64,
    goneSources: new Set<string>(),
    projectKinds: new Map<string, "standard" | "personal">(),
    projectBranches: new Map<string, string | null>(),
    connectedHosts: new Set<string>([SERVER_HOST]),
    sdkFailing: new Set<string>(),
    sdkReads: { hostsList: 0, projectsGet: 0 },
    projectLists: { count: 0 },
    threadLists: [] as (string | undefined)[],
    crewSnapshotHold: {
      gate: null as Promise<void> | null,
      afterCapture: null as Promise<void> | null,
    },
    interactionReads: [] as string[],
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
    serverRef: { current: null as Awaited<ReturnType<typeof start>> | null },
  };
}

type FakeHostState = ReturnType<typeof createFakeHostState>;

function taskById(state: FakeHostState, id: unknown): FakeTask {
  const task = state.tasks.tasks.find((entry) => entry.id === id);
  if (task === undefined) throw new Error(`Task not found: ${String(id)}`);
  return task;
}

function liveStatusFor(state: FakeHostState, row: FakeTaskThread): string {
  if (
    state.threads.get(row.threadId)?.status === "error" &&
    (row.liveStatus === "starting" || row.liveStatus === "working" || row.liveStatus === "idle")
  ) {
    return "failed";
  }
  return row.liveStatus;
}

function attachTaskThread(
  state: FakeHostState,
  taskId: string,
  threadId: string,
  presetName: string,
): void {
  const existing = state.tasks.taskThreads.find(
    (row) => row.taskId === taskId && row.threadId === threadId,
  );
  const liveStatus = state.threads.get(threadId)?.status === "error" ? "failed" : "starting";
  if (existing !== undefined) {
    Object.assign(existing, { presetName, liveStatus, updatedAt: state.iso() });
    return;
  }
  state.tasks.taskThreads.push({
    taskId,
    threadId,
    presetName,
    liveStatus,
    attachedAt: state.iso(),
    updatedAt: state.iso(),
  });
}

function snapshotFakeTask(state: FakeHostState, task: FakeTask) {
  const projectId =
    task.projectId ??
    state.tasks.projects.find((entry) => task.key.startsWith(`${entry.prefix}-`))?.id;
  return {
    id: task.id,
    ...(projectId === undefined ? {} : { projectId }),
    key: task.key,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority ?? "none",
    statusChangedAt: task.updatedAt,
    updatedAt: task.updatedAt,
  };
}

function addFakeTask(
  state: FakeHostState,
  key: string,
  overrides: Partial<Omit<FakeTask, "key">> = {},
): FakeTask {
  const task: FakeTask = {
    id: ULID(state.nextSerial()),
    key,
    title: `Task ${key}`,
    status: "todo",
    updatedAt: state.iso(),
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
      id: `tp_${state.nextSerial()}`,
      name: String(input["name"]),
      prefix: String(input["prefix"]),
      linkedBbProjectId: (input["linkedBbProjectId"] as string | null) ?? null,
    };
    state.tasks.projects.push(project);
    return { project };
  },
  updateProject: (state, input) => {
    const project = state.tasks.projects.find((entry) => entry.id === input["projectId"]);
    if (project === undefined) throw new Error("project not found");
    project.linkedBbProjectId = input["linkedBbProjectId"] as string;
    return { project };
  },
  listPresets: (state) => ({ presets: state.tasks.presets }),
  createPreset: (state, input) => {
    if (state.tasks.presets.some((entry) => entry.name === input["name"])) {
      throw new Error("SqliteError: UNIQUE constraint failed: presets.name");
    }
    const preset = { id: `pr_${state.nextSerial()}`, ...input } as Preset;
    state.tasks.presets.push(preset);
    return { preset };
  },
  updatePreset: (state, input) => {
    const preset = state.tasks.presets.find((entry) => entry.id === input["presetId"]);
    if (preset === undefined) throw new Error("preset not found");
    const { presetId: _id, ...patch } = input;
    Object.assign(preset, patch);
    return { preset };
  },
  getTask: (state, input) => {
    const task = state.tasks.tasks.find((entry) => entry.id === input["taskId"]);
    return { task: task === undefined ? null : snapshotFakeTask(state, task) };
  },
  getTaskByKey: (state, input) => {
    const key = String(input["taskKey"]);
    const task =
      state.tasks.tasks.find((entry) => entry.key === key) ??
      state.tasks.tasks.find((entry) => entry.formerKeys?.includes(key) === true);
    return { task: task === undefined ? null : snapshotFakeTask(state, task) };
  },
  listTasks: (state, input) => listFakeTasks(state, input),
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
    if (state.tasks.listTaskPullRequestsFails) throw new Error("listTaskPullRequests failed");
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
    task.updatedAt = state.iso();
    return { ok: true, task: snapshotFakeTask(state, task) };
  },
  taskThreadsAttach: async (state, input, signal) => {
    if (state.tasks.attachMode !== "hang-unattached") {
      attachTaskThread(
        state,
        taskById(state, input["taskId"]).id,
        String(input["threadId"]),
        String(input["presetName"]),
      );
    }
    if (state.tasks.attachMode === "hang" || state.tasks.attachMode === "hang-unattached") {
      await waitGate(NEVER, signal);
    }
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
        const task = taskById(state, row.taskId);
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
          task: snapshotFakeTask(state, task),
          parentTask: null,
          lastNotifyingComment:
            report === undefined
              ? null
              : { id: report.id, createdAt: report.createdAt, delivery: report.delivery },
        };
      });
    await state.crewSnapshotHold.afterCapture;
    return { rows };
  },
  createComment: async (state, input) => {
    const comment: FakeComment = {
      id: ULID(state.nextSerial()),
      taskId: taskById(state, input["taskId"]).id,
      body: String(input["body"]),
      authorName: (input["author"] as string | undefined) ?? "You",
      source: input["source"] as string | undefined,
      threadId: input["threadId"] as string | undefined,
      notifyParent: false,
      delivery: { state: "delivered" },
      createdAt: state.iso(),
    };
    state.tasks.comments.push(comment);
    await state.tasks.onComment?.(comment.body);
    return { comment: { id: comment.id } };
  },
  listComments: (state, input) => ({
    comments: state.tasks.comments
      .filter((comment) => comment.taskId === input["taskId"])
      .map((comment) =>
        Object.assign({}, comment, {
          attachments: comment.attachments ?? [],
          source:
            typeof comment.source === "object" && comment.source !== null
              ? comment.source
              : {
                  ...(comment.source === undefined ? {} : { kind: comment.source }),
                  ...(comment.threadId === undefined ? {} : { threadId: comment.threadId }),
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

const pickByHost = <T>(
  bucket: { value: T[] | null; byHost: Record<string, T[] | null> },
  hostId: string | undefined,
  unavailable: string,
): T[] => {
  const list =
    hostId !== undefined && Object.hasOwn(bucket.byHost, hostId)
      ? (bucket.byHost[hostId] ?? null)
      : bucket.value;
  if (list === null) throw new Error(unavailable);
  return list;
};

function createFakeSystemAndProvidersSdk(state: FakeHostState) {
  return {
    system: {
      config: async () => ({ primaryHostId: SERVER_HOST }) as never,
      providerStates: async ({
        hostId,
        providerId,
      }: { hostId?: string; providerId?: string } = {}) => {
        state.providerStates.reads.push({ hostId, providerId });
        await state.providerStates.hold;
        const list = pickByHost(state.providerStates, hostId, "provider states unavailable");
        const disabled = disabledProviderIds(state);
        return {
          providers: list
            .filter(
              (entry) =>
                !disabled.has(entry.providerId) &&
                (providerId === undefined || entry.providerId === providerId),
            )
            .map((entry) => ({
              providerId: entry.providerId,
              displayName: entry.providerId,
              status: entry.status,
              statusMessage: entry.statusMessage ?? null,
              accountEmail: entry.status === "ready" ? "user@example.com" : null,
              planLabel: null,
              installedVersion: entry.status === "not_installed" ? null : "1.0.0",
              minimumSupportedVersion: null,
              canInstall: false,
              canUpdate: false,
              loginCommand: entry.loginCommand ?? null,
              localLoginCommand: entry.localLoginCommand ?? null,
              internal_DO_NOT_USE_guidedSignIn: false,
              internal_DO_NOT_USE_setupGuidePlanLabel: null,
            })),
        } as never;
      },
    },
    providers: {
      catalog: async () => {
        state.providerCatalog.reads += 1;
        if (state.providerCatalog.value === null) throw new Error("provider catalog unavailable");
        return state.providerCatalog.value.map((entry) => ({
          ...entry,
          displayName: entry.id,
          pluginId: entry.id,
          available: entry.enabled && entry.pluginEnabled,
          logoUrl: null,
          info: null,
        })) as never;
      },
      list: async ({ hostId }: { hostId?: string } = {}) => {
        state.providerList.reads.push(hostId);
        const list = pickByHost(state.providerList, hostId, "provider list unavailable");
        const disabled = disabledProviderIds(state);
        return list
          .filter((provider) => !disabled.has(provider.id))
          .map((provider) => ({
            id: provider.id,
            available: provider.available,
            capabilities: { permissionModes: provider.permissionModes },
            maintenance: {
              health: provider.reportsHealth ?? true,
              installation: true,
              usage: true,
            },
          })) as never;
      },
    },
  };
}

function createFakeHostsAndProjectsSdk(state: FakeHostState) {
  let folderSerial = 0;
  return {
    hosts: {
      list: async () => {
        state.sdkReads.hostsList += 1;
        if (state.sdkFailing.has("hosts.list")) throw new Error("hosts.list timed out");
        return [SERVER_HOST, MAC_HOST].map((id) => ({
          id,
          name: id === MAC_HOST ? "Local Mac" : id,
          status: state.connectedHosts.has(id) ? "connected" : "disconnected",
        })) as never;
      },
      get: async ({ hostId }: { hostId: string }) => ({
        ...makeHostResponse({ id: hostId, name: hostId === MAC_HOST ? "Local Mac" : hostId }),
        connectMachineId: null,
        threadStorageRootPath: hostId === SERVER_HOST ? state.storageRoot : null,
      }),
    },
    projects: {
      list: async () => {
        state.projectLists.count += 1;
        if (state.sdkFailing.has("projects.list")) throw new Error("projects.list timed out");
        return [
          ...state.bbProjects.map((project) => ({
            ...project,
            sources: repoSources(state, project.id, project.name),
          })),
          ...[...state.createdProjects.entries()].map(([path, project]) => ({
            id: project.id,
            name: project.name,
            sources: createdSources(state, path, project),
          })),
        ] as never;
      },
      get: async ({ projectId }: { projectId: string }) => {
        state.sdkReads.projectsGet += 1;
        if (state.sdkFailing.has("projects.get")) throw new Error("projects.get timed out");
        const created = [...state.createdProjects.entries()].find(
          ([, project]) => project.id === projectId,
        );
        if (created !== undefined) {
          const [path, project] = created;
          return {
            id: project.id,
            name: project.name,
            kind: "standard",
            sources: createdSources(state, path, project),
          } as never;
        }
        return {
          id: projectId,
          name: projectId,
          kind: state.projectKinds.get(projectId) ?? "standard",
          sources: state.projectSources.get(projectId) ?? [
            { hostId: SERVER_HOST, isDefault: true },
          ],
        } as never;
      },
      sources:
        state.options.noProjectFolders === true
          ? {}
          : {
              experimental_folders: {
                list: async ({ projectId, sourceId }: { projectId: string; sourceId: string }) => {
                  if (state.goneSources.has(sourceId)) {
                    throw httpError(`HTTP 404: source ${sourceId} not found`, 404);
                  }
                  return (state.projectFolders.get(projectId) ?? [])
                    .filter((folder) => folder.sourceId === sourceId)
                    .map(({ id, path }) => ({ id, path })) as never;
                },
                add: async ({
                  projectId,
                  sourceId,
                  path,
                }: {
                  projectId: string;
                  sourceId: string;
                  path: string;
                }) => {
                  if (state.sdkFailing.has("folders.add")) throw new Error("folders.add timed out");
                  const folders = state.projectFolders.get(projectId) ?? [];
                  const mine = folders.filter((folder) => folder.sourceId === sourceId);
                  if (mine.some((folder) => folder.path === path)) {
                    throw httpError(
                      `HTTP 409: Folder ${path} is already listed`,
                      409,
                      "project_source_folder_conflict",
                    );
                  }
                  if (mine.length >= state.folderLimit) {
                    throw httpError(
                      `HTTP 409: A project checkout can have at most ${state.folderLimit} folders`,
                      409,
                      "invalid_request",
                    );
                  }
                  folderSerial += 1;
                  const folder = { id: `fld_${folderSerial}`, path, sourceId };
                  state.projectFolders.set(projectId, [...folders, folder]);
                  return { id: folder.id, path } as never;
                },
                remove: async ({
                  projectId,
                  sourceId,
                  folderId,
                }: {
                  projectId: string;
                  sourceId: string;
                  folderId: string;
                }) => {
                  if (state.sdkFailing.has("folders.remove")) {
                    throw new Error("folders.remove timed out");
                  }
                  state.projectFolders.set(
                    projectId,
                    (state.projectFolders.get(projectId) ?? []).filter(
                      (folder) => folder.id !== folderId || folder.sourceId !== sourceId,
                    ),
                  );
                  return { ok: true } as never;
                },
              },
            },
      branches: async ({ projectId, hostId }: { projectId: string; hostId?: string }) => {
        if (state.sdkFailing.has("projects.branches")) {
          throw (
            state.spawn.branchesError ??
            httpError("HTTP 409: Host is not connected", 409, "host_unavailable")
          );
        }
        const keyed =
          hostId === undefined ? undefined : state.projectBranches.get(`${projectId}:${hostId}`);
        const defaultWorktreeBaseBranch =
          keyed !== undefined
            ? keyed
            : state.projectBranches.has(projectId)
              ? (state.projectBranches.get(projectId) ?? null)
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

function createdSources(
  state: FakeHostState,
  path: string,
  project: { id: string; hostId: string },
) {
  const extra = (state.projectSources.get(project.id) ?? []).map((source) =>
    Object.assign({ id: `src_${project.id}_${source.hostId}`, path }, source),
  );
  return [
    ...extra,
    { id: `src_${project.id}`, hostId: project.hostId, path, isDefault: extra.length === 0 },
  ];
}

function repoSources(state: FakeHostState, projectId: string, name: string) {
  const path = join(state.root, "git", name);
  const listed = state.projectSources.get(projectId);
  return listed !== undefined
    ? listed.map((source) =>
        Object.assign({ id: `src_${projectId}_${source.hostId}`, path }, source),
      )
    : [{ id: `src_${projectId}`, hostId: SERVER_HOST, path, isDefault: true }];
}

function createFakeThreadsLifecycleSdk(state: FakeHostState) {
  return {
    spawn: async (
      args: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] & {
        originPluginId?: string | null;
      },
    ) => {
      const isCrew = !(args.pluginMetadata as Record<string, unknown> | undefined)?.["captain"];
      if (isCrew && state.spawn.mode === "refuse") {
        throw state.spawn.error ?? new Error("spawn refused: model not available");
      }
      const thread = makeFakeSpawnedThread(args, isCrew, state.nextSerial(), state.now());
      state.threads.set(thread.id, thread);
      if (args.pluginMetadata !== undefined) {
        state.metadata.set(
          `${thread.id} ${args.originPluginId ?? "captain"}`,
          structuredClone(args.pluginMetadata as Record<string, unknown>),
        );
      }
      if (isCrew) await state.spawn.onSpawn?.(thread.id);
      if (args.sendAt !== undefined) {
        const waitingOn =
          state.options.pluginHold === true
            ? { kind: "plugin", pluginId: "concurrency-limit", reason: "at its cap" }
            : { kind: "time" };
        state.queued.set(thread.id, [
          queuedRow(`qm_${state.nextSerial()}`, args.prompt ?? "", waitingOn),
        ]);
      }
      return thread as never;
    },
    queuedMessages: {
      list: async ({ threadId }: { threadId: string }) =>
        (state.queued.get(threadId) ?? []) as never,
      send: async ({
        threadId,
        queuedMessageId,
      }: {
        threadId: string;
        queuedMessageId: string;
      }) => {
        if (state.options.queueSendDown === true) throw new Error("queued message is claimed");
        const rows = state.queued.get(threadId) ?? [];
        const row = rows.find((entry) => entry.id === queuedMessageId);
        if (row === undefined) throw new Error(`queued message ${queuedMessageId} not found`);
        state.queued.set(
          threadId,
          rows.filter((entry) => entry !== row),
        );
        state.released.push({
          threadId,
          marked: state.metadata.has(`${threadId} genui`),
          registered: state.serverRef.current?.registry.get(threadId) !== null,
        });
        return { ok: true, delivery: "sent" } as never;
      },
    },
    get: async ({ threadId, signal }: { threadId: string; signal?: AbortSignal }) => {
      await waitGate(state.threadHolds.get, signal);
      if (state.threadFaults.get !== null) throw state.threadFaults.get;
      const thread = state.threads.get(threadId);
      if (thread === undefined) throw httpError(`thread ${threadId} not found`, 404);
      return thread as never;
    },
    send: async (args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]) => {
      await state.threadHolds.send;
      if (state.sendFails.has(args.threadId)) throw new Error(`thread ${args.threadId} is busy`);
      if (args.senderThreadId !== undefined && state.refusedSenders.has(args.senderThreadId)) {
        throw httpError("sender is not a valid parent", undefined, "parent_thread_invalid");
      }
      if (state.threadFaults.send !== null) throw state.threadFaults.send;
      const target = state.threads.get(args.threadId);
      const catalogEntry =
        target === undefined
          ? undefined
          : state.providerCatalog.value?.find((entry) => entry.id === target.providerId);
      if (catalogEntry !== undefined && (!catalogEntry.enabled || !catalogEntry.pluginEnabled)) {
        throw httpError(
          `HTTP 409: Provider "${target?.providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
          409,
        );
      }
      const [part] = args.input;
      const text = part !== undefined && part.type === "text" ? part.text : "";
      state.sent.push({
        threadId: args.threadId,
        text,
        mode: args.mode,
        senderThreadId: args.senderThreadId,
      });
      if (args.mode === "queue-if-active" && state.busy.has(args.threadId)) {
        const row = queuedRow(`qm_${state.nextSerial()}`, text, { kind: "turn" });
        state.queued.set(args.threadId, [...(state.queued.get(args.threadId) ?? []), row]);
        return { ok: true, delivery: "queued", queuedMessage: row } as never;
      }
      return { ok: true, delivery: "sent" } as never;
    },
    archive: async ({ threadId }: { threadId: string }) => {
      if (state.archiveFails.has(threadId)) throw new Error(`archive of ${threadId} failed`);
      const thread = state.threads.get(threadId);
      if (thread !== undefined) state.threads.set(threadId, { ...thread, archivedAt: 5_000 });
      return { ok: true } as never;
    },
  };
}

function createFakeThreadsInspectSdk(state: FakeHostState) {
  return {
    interactions: {
      list: async ({ threadId }: { threadId: string }) => {
        state.interactionReads.push(threadId);
        await state.interactionListHolds.get(threadId);
        return (state.interactions.get(threadId) ?? []).filter(
          (each) => (each as { status?: unknown }).status === "pending",
        ) as never;
      },
      get: async ({ threadId, interactionId }: { threadId: string; interactionId: string }) => {
        if (state.interactionGetHold.gate !== null) {
          state.interactionGetHold.waiting += 1;
          await state.interactionGetHold.gate;
          state.interactionGetHold.waiting -= 1;
        }
        const found = (state.interactions.get(threadId) ?? []).find(
          (each) => (each as { id?: unknown }).id === interactionId,
        );
        if (found === undefined) throw httpError(`no interaction ${interactionId}`, 404);
        return found as never;
      },
    },
    defaultExecutionOptions: async ({ threadId }: { threadId: string }) =>
      ({
        model: "claude-opus-5-5",
        permissionMode: state.permissionModes.get(threadId) ?? "full",
        reasoningLevel: "high",
        serviceTier: "default",
        source: "client/thread/start",
      }) as never,
    list: async (args: { parentThreadId?: string; archived?: boolean } = {}) => {
      state.threadLists.push(args.parentThreadId ?? undefined);
      await state.threadHolds.list;
      if (state.threadFaults.list !== null) throw state.threadFaults.list;
      return [...state.threads.values()].filter(
        (thread) =>
          (args.parentThreadId === undefined || thread.parentThreadId === args.parentThreadId) &&
          (args.archived === undefined || (thread.archivedAt !== null) === args.archived),
      ) as never;
    },
    update: async ({ threadId, ...patch }: { threadId: string } & Partial<Thread>) => {
      const thread = state.threads.get(threadId);
      if (thread === undefined) throw new Error(`thread ${threadId} not found`);
      const next = { ...thread, ...patch } as Thread;
      state.threads.set(threadId, next);
      return next as never;
    },
    getPluginMetadata: async ({ threadId, pluginId }: { threadId: string; pluginId: string }) => {
      if (!state.threads.has(threadId)) throw httpError(`thread ${threadId} not found`, 404);
      return structuredClone(state.metadata.get(`${threadId} ${pluginId}`) ?? {}) as never;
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
          const entry = state.metadata.get(`${threadId} ${pluginId}`);
          return entry === undefined ? [] : [{ threadId, metadata: structuredClone(entry) }];
        }),
      }) as never,
    updatePluginMetadata: async ({
      threadId,
      pluginId,
      set = {},
      remove = [],
    }: {
      threadId: string;
      pluginId: string;
      set?: Record<string, unknown>;
      remove?: string[];
    }) => {
      if (state.options.metadataDown === true) throw new Error("metadata write refused");
      if (state.options.metadataDelayMs !== undefined) {
        await new Promise((resolve) => setTimeout(resolve, state.options.metadataDelayMs));
      }
      if (!state.threads.has(threadId)) throw httpError(`thread ${threadId} not found`, 404);
      const key = `${threadId} ${pluginId}`;
      const next: Record<string, unknown> = { ...state.metadata.get(key), ...set };
      for (const field of remove) delete next[field];
      state.metadata.set(key, next);
      return next as never;
    },
    events: {
      list: async ({
        threadId,
        types,
        order,
        limit,
        signal,
      }: {
        threadId: string;
        types?: readonly string[];
        order?: "asc" | "desc";
        limit?: string;
        signal?: AbortSignal;
      }) => {
        if (state.eventsFail.has(threadId)) throw new Error(`events of ${threadId} failed`);
        if (state.eventsHang.has(threadId)) await waitGate(NEVER, signal);
        const rows = (state.events.get(threadId) ?? [])
          .map((event, index) =>
            Object.assign(
              { id: `evt_${index}`, threadId, seq: index, scope: { kind: "thread" } },
              event,
            ),
          )
          .filter((event) => types === undefined || types.includes(event.type));
        const ordered = order === "desc" ? rows.reverse() : rows;
        return (limit === undefined ? ordered : ordered.slice(0, Number(limit))) as never;
      },
    } as never,
    timeline: async ({
      threadId,
      includeNestedRows,
      signal,
    }: {
      threadId: string;
      includeNestedRows?: string;
      signal?: AbortSignal;
    }) => {
      state.timelineCalls.push({ threadId, includeNestedRows, signal });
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

async function callFakePluginRpc(
  state: FakeHostState,
  args: {
    pluginId: string;
    method: string;
    input?: unknown;
    outputSchema: z.ZodType<unknown>;
    signal?: AbortSignal;
  },
) {
  const input = (args.input ?? {}) as Record<string, unknown>;
  switch (args.pluginId) {
    case "automations":
      return args.outputSchema.parse(await state.automations.call(args.method, input));
    case "scott-tasks":
      return args.outputSchema.parse(await runTasksRpc(state, args.method, input, args.signal));
    case "account-pool":
      if (state.pool.status === null) throw new Error("plugin account-pool is not loaded");
      return args.outputSchema.parse({ accepting: true, ...state.pool.status });
    case "provider-retry":
      return args.outputSchema.parse(state.retryDecisions.get(String(input["threadId"])) ?? null);
    case "push-notifications":
      if (state.options.pushDown === true)
        throw new Error("plugin push-notifications is not loaded");
      state.pushes.push({ method: args.method, input });
      return args.outputSchema.parse(
        args.method === "notifications.send"
          ? { ok: true, channels: ["web"] }
          : { own: input["level"], ancestorCap: null },
      );
    case "browser-automation":
      if (args.method === "list") {
        return args.outputSchema.parse(state.browserSessions.get(String(input["threadId"])) ?? []);
      }
      break;
  }
  throw new Error(`unexpected plugin ${args.pluginId}`);
}

function createFakeSdk(state: FakeHostState) {
  return {
    ...createFakeSystemAndProvidersSdk(state),
    ...createFakeHostsAndProjectsSdk(state),
    threads: {
      ...createFakeThreadsLifecycleSdk(state),
      ...createFakeThreadsInspectSdk(state),
    },
    environments: {
      get: async () => ({ id: "env_mac", hostId: MAC_HOST, path: "/repo" }) as never,
    },
    files: {
      read: async ({ path }: { path: string }) =>
        ({ content: readFileSync(path, "utf8"), contentEncoding: "utf8" }) as never,
    },
    plugins: {
      callRpc: (args: Parameters<typeof callFakePluginRpc>[1]) => callFakePluginRpc(state, args),
    },
  };
}

function buildStartOptions(state: FakeHostState, options: FakeOptions): StartOptions {
  return {
    captainsDir: state.captainsDir,
    now: state.now,
    defaultTimezone: options.defaultTimezone,
    tasksDeadlineMs: options.tasksDeadlineMs ?? 500,
    maintenanceDeadlineMs: options.maintenanceDeadlineMs,
    threadDeadlineMs: options.threadDeadlineMs,
    crewPollMs: options.crewPollMs ?? 20,
    pokeDebounceMs: options.pokeDebounceMs,
    captainDeadlineMs: options.captainDeadlineMs,
    fallbackCheck: options.fallbackCheck,
    driveScanMs: options.driveScanMs ?? 40,
    tasksPollMs: options.tasksPollMs ?? 40,
    shipData: options.shipData ?? noopShipDataProvider(state.tasks.pullRequests),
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
  const project =
    input["projectId"] === undefined
      ? undefined
      : tasks.projects.find((entry) => entry.id === input["projectId"]);
  const statuses = input["statuses"] as string[] | undefined;
  const taskIds = input["taskIds"] as string[] | undefined;
  if (taskIds !== undefined && taskIds.length > 500) throw new Error("taskIds: too many ids");
  const search = input["search"] as string | undefined;
  const parentTaskId = input["parentTaskId"] as string | null | undefined;
  const matching = tasks.tasks.filter(
    (task) =>
      (input["projectId"] === undefined ||
        (project !== undefined && task.key.startsWith(`${project.prefix}-`))) &&
      (parentTaskId === undefined || (task.parentTaskId ?? null) === parentTaskId) &&
      (statuses === undefined || statuses.includes(task.status)) &&
      (taskIds === undefined || taskIds.includes(task.id)) &&
      (search === undefined || `${task.title}\n${task.description ?? ""}`.includes(search)),
  );
  const start = Number(input["cursor"] ?? 0);
  const end = start + Number(input["limit"] ?? 100);
  return {
    tasks: matching.slice(start, end).map((task) => snapshotFakeTask(state, task)),
    nextCursor: end < matching.length ? String(end) : null,
  };
}

function makeFakeSpawnedThread(
  args: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] & { originPluginId?: string | null },
  isCrew: boolean,
  number: number,
  clock: number,
): Thread {
  const isWorktree =
    args.environment.type === "host" && args.environment.workspace.type === "managed-worktree";
  const slug = (args.title ?? "task").split(" · ")[0]?.toLowerCase() || "task";
  const base = makeThreadResponse({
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
  });
  return withListFields(
    base,
    isCrew
      ? {
          environmentIsWorktree: isWorktree,
          environmentBranchName: isWorktree ? `crew/${slug}-${number}` : "main",
        }
      : {},
  );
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
  const startOptions = buildStartOptions(state, options);
  let server = await start(host.bb, startOptions);
  state.serverRef.current = server;
  await server.ready;
  await server.defaultsReady;

  async function reload(duringGap?: () => Promise<void>): Promise<void> {
    if (duringGap !== undefined) {
      current = await current.harness.lifecycle.reload(() => {});
      await duringGap();
    }
    current = await current.harness.lifecycle.reload(async (bb) => {
      server = await start(bb, startOptions);
      state.serverRef.current = server;
      await server.ready;
      await server.defaultsReady;
    });
  }

  const {
    options: _options,
    iso: _iso,
    nextSerial: _nextSerial,
    bbProjects: _bbProjects,
    folderLimit: _folderLimit,
    serverRef: _serverRef,
    ...exposed
  } = state;

  return {
    ...host,
    ...exposed,
    get server() {
      return server;
    },
    reload,
    setFolderLimit: (limit: number) => {
      state.folderLimit = limit;
    },
    drainQueue(threadId: string) {
      const [, ...rest] = state.queued.get(threadId) ?? [];
      state.queued.set(threadId, rest);
    },
    logs: () => current.harness.inspection.logEntries,
    rpcInvalidations: () => current.harness.inspection.experimental_rpcInvalidations,
    callRpc: (method: string, input: unknown) => current.harness.behavior.callRpc(method, input),
    runCli: (argv: string[], cliOptions: { threadId?: string; cwd?: string } = {}) =>
      current.harness.behavior.runCli(argv, cliOptions),
    addThread: (overrides: Partial<Thread> & { id: string }) => {
      const {
        hasPendingInteraction,
        environmentIsWorktree,
        environmentBranchName,
        activity,
        ...rest
      } = overrides;
      const thread = withListFields(makeThreadResponse(rest), {
        ...(hasPendingInteraction === undefined ? {} : { hasPendingInteraction }),
        ...(environmentIsWorktree === undefined ? {} : { environmentIsWorktree }),
        ...(environmentBranchName === undefined ? {} : { environmentBranchName }),
        ...(activity === undefined ? {} : { activity }),
      });
      state.threads.set(thread.id, thread);
      return thread;
    },
    updateThread: (threadId: string, patch: Partial<Thread>) => {
      const thread = state.threads.get(threadId);
      if (thread === undefined) throw new Error(`no thread ${threadId}`);
      const next = { ...thread, ...patch };
      state.threads.set(threadId, next);
      return next;
    },
    addTask: (key: string, overrides?: Partial<Omit<FakeTask, "key">>) =>
      addFakeTask(state, key, overrides),
    attach: (taskId: string, threadId: string, presetName: string) =>
      attachTaskThread(state, taskId, threadId, presetName),
    report: (taskKey: string, threadId: string, body = "Final: done") => {
      const task = state.tasks.tasks.find((item) => item.key === taskKey);
      if (task === undefined) throw new Error(`no task ${taskKey}`);
      const comment: FakeComment = {
        id: ULID(state.nextSerial()),
        taskId: task.id,
        body,
        authorName: "agent",
        source: "agent",
        threadId,
        notifyParent: true,
        delivery: { state: "delivered" },
        createdAt: state.iso(),
      };
      state.tasks.comments.push(comment);
      return comment;
    },
  };
}

export type CaptainHost = Awaited<ReturnType<typeof captainHost>>;

export function crewSpawns(host: CaptainHost): Record<string, unknown>[] {
  return host.harness.inspection.sdk
    .callsTo("threads.spawn")
    .map(([args]) => args as Record<string, unknown>)
    .filter(
      (args) => !(args["pluginMetadata"] as Record<string, unknown> | undefined)?.["captain"],
    );
}

export async function newCaptain(
  host: CaptainHost,
  args: string[] = ["--name", "Plugins", "--repo", "bb-plugins"],
): Promise<string> {
  const result = await host.harness.behavior.runCli(["new", ...args, "--json"]);
  if (result.exitCode !== 0) {
    throw new Error(`captain new failed: ${result.stdout}${result.stderr}`);
  }
  const id = (JSON.parse(result.stdout) as { results: { id: string }[] }).results[0]?.id;
  if (id === undefined) throw new Error("captain new printed no id");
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

export function parseCliJson<T = CliJson>(stdout: string): T {
  return JSON.parse(stdout) as T;
}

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
    else {
      const { key, ...overrides } = task;
      host.addTask(key, overrides);
    }
  }
  const run = (argv: string[], threadId?: string, cwd?: string) =>
    host.runCli(argv, {
      ...(threadId !== undefined ? { threadId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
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
  const invalidations = () => host.rpcInvalidations().flat();
  return { host, captainId, run, as, asJson, rpc, dispatch, invalidations };
}

export const lastCrew = (host: CaptainHost) =>
  [...host.threads.keys()].findLast((id) => id.startsWith("thr_crew")) ?? "";

export function pendingInteraction(threadId: string, id: string, title = "Approve") {
  return {
    id,
    threadId,
    status: "pending",
    createdAt: 1_000,
    payload: { kind: "plugin", title, data: null },
  };
}
