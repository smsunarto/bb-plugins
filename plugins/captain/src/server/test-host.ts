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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import type { z } from "zod";
import { EMPTY_CHECKS, type ShipDataProvider } from "./ship-data.ts";
import { start, type StartOptions } from "./server.ts";

export const SERVER_HOST = "host_server";
export const MAC_HOST = "host_mac";

const SKILLS_DIR = fileURLToPath(new URL("../../skills", import.meta.url));

/** The manifest skill names, read from each SKILL.md's frontmatter as bb reads them. */
export function manifestSkillIds(): string[] {
  return readdirSync(SKILLS_DIR)
    .filter((entry) => statSync(join(SKILLS_DIR, entry)).isDirectory())
    .map((entry) => {
      const text = readFileSync(join(SKILLS_DIR, entry, "SKILL.md"), "utf8");
      const name = /^name:\s*(.+)$/mu.exec(text)?.[1]?.trim();
      if (name === undefined) throw new Error(`skills/${entry}/SKILL.md has no name`);
      return name;
    });
}

type TasksProject = { id: string; name: string; prefix: string; linkedBbProjectId: string | null };
type Preset = { id: string; name: string } & Record<string, unknown>;
/** A bb thread row with the list-only fields Captain reads. */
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
  fields: Map<string, { value: string; head: string | null; writtenAt: string }>;
  /** Keys the task had before a move; Tasks still answers them with the new key. */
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
  /** Posted with `--notify-parent`: the crew report. */
  notifyParent: boolean;
  delivery: { state: string; reason?: string };
  createdAt: string;
  attachments?: { id: string; fileName: string }[];
};
/** How the fake Tasks answers `taskThreadsAttach`. */
export type AttachMode =
  | "ok"
  /** Attaches, then never answers. */
  | "hang"
  /** Never attaches, never answers. */
  | "hang-unattached";
/** How the fake bb answers crew `threads.spawn`. */
export type SpawnMode = "ok" | "refuse";

const ULID = (n: number) => `01J${String(n).padStart(23, "0")}`;

export type FakeOptions = {
  bbProjects?: { id: string; name: string }[];
  tasksProjects?: TasksProject[];
  presets?: Preset[];
  /** Tasks does not answer: every call rejects. */
  tasksDown?: boolean;
  /** Push notifications is not loaded. */
  pushDown?: boolean;
  /** Plugin metadata writes reject, as when bb refuses them. */
  metadataDown?: boolean;
  /** Sending a queued message now rejects. */
  queueSendDown?: boolean;
  /** Plugin metadata writes resolve this late. */
  metadataDelayMs?: number;
  /** Another plugin holds a spawn's first message, as concurrency-limit does at its cap. */
  pluginHold?: boolean;
  /** Captain's Tasks deadline; short, so a hung call fails fast. */
  tasksDeadlineMs?: number;
  /** How often a watched banner rechecks the crew. */
  crewPollMs?: number;
  pokeDebounceMs?: number;
  /** Override one Captain's background check deadline; tests shorten it. */
  captainDeadlineMs?: number;
  /** Override fallback check deadlines/budget; tests shorten them. */
  fallbackCheck?: StartOptions["fallbackCheck"];
  /** How long one routine maintenance item runs before Captain warns. */
  maintenanceDeadlineMs?: number;
  /** How long a routine fire waits on one bb thread call. */
  threadDeadlineMs?: number;
  /** How often a watched Drive is scanned. */
  driveScanMs?: number;
  /** How often a watched Overview rechecks Tasks. */
  tasksPollMs?: number;
  /** Override the bb server's time zone for default routines. */
  defaultTimezone?: string;
  /** Override GitHub/git ship-data reads; defaults to an offline stub that never calls `gh`. */
  shipData?: ShipDataProvider;
};

/** Offline test default so unit tests never shell out to live GitHub. */
function noopShipDataProvider(
  pullRequests: Map<
    string,
    {
      url: string;
      number: number;
      title: string;
      state: "open" | "draft" | "merged" | "closed";
      threadIds: string[];
    }[]
  >,
): ShipDataProvider {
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
      patches: new Map(),
    }),
    readFilePatch: async () => null,
    readChecks: async () => EMPTY_CHECKS,
    readBranchHead: async () => null,
  };
}

/** One provider as bb's `providers.list` reports it, in the fields Captain reads. */
export type FakeProvider = {
  id: string;
  available: boolean;
  permissionModes: string[];
  reportsHealth?: boolean;
};

/** One provider as bb's `providers.catalog` reports it, in the fields Captain reads. */
export type FakeProviderCatalogEntry = {
  id: string;
  enabled: boolean;
  pluginEnabled: boolean;
  pluginName: string;
};

/** One provider readiness row as bb's `system.providerStates` reports it. */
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

/** Claude Code and Codex take every permission mode; ACP agents such as Antigravity take no `auto`. */
function defaultProviders(): FakeProvider[] {
  const all = ["accept-edits", "auto", "full"];
  return [
    { id: "claude-code", available: true, permissionModes: all },
    { id: "codex", available: true, permissionModes: all },
    { id: "acp-antigravity", available: true, permissionModes: ["accept-edits", "full"] },
  ];
}

function defaultProviderCatalog(): FakeProviderCatalogEntry[] {
  return [
    { id: "claude-code", enabled: true, pluginEnabled: true, pluginName: "Claude Code provider" },
    { id: "codex", enabled: true, pluginEnabled: true, pluginName: "Codex provider" },
    { id: "acp-antigravity", enabled: true, pluginEnabled: true, pluginName: "Antigravity (ACP)" },
  ];
}

function defaultProviderStates(): FakeProviderState[] {
  return defaultProviders().map((provider) => ({
    providerId: provider.id,
    status: "ready",
  }));
}

/** The Account Pooler's `status.get` fields Captain reads; null when the pool is not loaded. */
export type FakePool = {
  routing: Record<string, boolean>;
  accounts: {
    provider: string;
    enabled: boolean;
    status: string;
    familyWeekly?: Record<string, { utilization: number; resetAt: number; status: string } | null>;
  }[];
} | null;

/** A queued row as bb lists it, with the fields Captain reads. */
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
export function fakeAutomations(now: () => number = Date.now) {
  const rows = new Map<string, FakeAutomation>();
  let next = 0;
  let runs = 0;
  const state = {
    rows,
    down: false,
    /** Refuse creates with this message. */
    refuseCreate: null as string | null,
    /** Called after a manual run is recorded, as the stored script would run. */
    onRun: null as null | ((row: FakeAutomation, runId: string) => Promise<void> | void),
    calls: [] as { method: string; input: unknown }[],
    /** Methods whose next call fails once. */
    failNext: new Set<string>(),
    /** While set, calls to `methods` (every call when absent) wait for `until`, as a slow Automations would. */
    gate: null as { until: Promise<void>; methods?: ReadonlySet<string> } | null,
    /** Calls started and not yet answered. */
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
    if (row === undefined || row.projectId !== input["projectId"])
      throw new Error("Automation not found");
    return row;
  };
  /** As the real plugin validates every trigger it is given. */
  const checkTrigger = (trigger: unknown) => {
    const runAt = (trigger as { runAt?: number } | undefined)?.runAt;
    if (runAt !== undefined && runAt <= now())
      throw new Error("One-shot run time must be in the future");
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
    if (state.failNext.has(method)) {
      state.failNext.delete(method);
      throw new Error(`${method} failed once`);
    }
    if (input["trigger"] !== undefined) checkTrigger(input["trigger"]);
    switch (method) {
      case "automations_create": {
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
      }
      case "automations_update": {
        const row = find(input);
        if (input["name"] !== undefined) row.name = String(input["name"]);
        if (input["trigger"] !== undefined)
          row.trigger = input["trigger"] as FakeAutomation["trigger"];
        return status(row);
      }
      case "automations_get":
        return Object.assign(status(find(input)), { execution: find(input).execution });
      case "automations_pause":
        find(input).enabled = false;
        return status(find(input));
      case "automations_resume":
        find(input).enabled = true;
        return status(find(input));
      case "automations_delete":
        find(input);
        rows.delete(String(input["automationId"]));
        return { ok: true };
      case "automations_run": {
        const row = find(input);
        const run = { id: `arun_${++runs}`, trigger: "manual" as const };
        row.runs.push(run);
        // Like the real plugin: the script starts after the run is returned.
        setTimeout(() => void state.onRun?.(row, run.id), 0);
        return { run: { ...run, status: "running", startedAt: 1 } };
      }
      case "automations_list":
        return [...rows.values()]
          .filter((row) => row.projectId === input["projectId"])
          .map((row) => Object.assign(status(row), { execution: row.execution }));
      default:
        throw new Error(`unexpected Automations method ${method}`);
    }
  }
  return Object.assign(state, { call });
}

/**
 * Every host this test file built. After its last test each one is disposed,
 * which removes the SDK harness's storage, and its root is removed, so no
 * temp directory outlives the run.
 */
const built: { root: string; dispose(): Promise<void> }[] = [];
afterAll(async () => {
  for (const { root, dispose } of built.splice(0)) {
    await dispose().catch(() => undefined);
    rmSync(root, { recursive: true, force: true });
  }
});

async function waitForGate(gate: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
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

export function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

export async function captainHost(options: FakeOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "captain-test-"));
  // Registered before anything can throw; `dispose` is bound once the fake host exists.
  const entry: (typeof built)[number] = { root, dispose: async () => undefined };
  built.push(entry);
  const storageRoot = join(root, "thread-storage");
  const captainsDir = join(root, "Captains");
  const bbProjects = options.bbProjects ?? [
    { id: "proj_plugins", name: "bb-plugins" },
    { id: "proj_rampage", name: "rampage" },
  ];
  let clock = 1_000;
  const iso = () => new Date(clock).toISOString();
  const tasks = {
    projects: [...(options.tasksProjects ?? [])],
    presets: [...(options.presets ?? [])],
    calls: [] as { method: string; input: unknown }[],
    tasks: [] as FakeTask[],
    taskThreads: [] as FakeTaskThread[],
    pullRequests: new Map<
      string,
      {
        url: string;
        number: number;
        title: string;
        state: "open" | "draft" | "merged" | "closed";
        threadIds: string[];
      }[]
    >(),
    unavailablePullRequestThreads: new Map<string, string[]>(),
    listTaskPullRequestsFails: false,
    attachments: new Map<string, { id: string; fileName: string }[]>(),
    comments: [] as FakeComment[],
    fieldDefinitions: new Map<string, string[]>(),
    attachMode: "ok" as AttachMode,
    /** Runs after a comment is stored, before `createComment` returns. */
    onComment: undefined as ((body: string) => Promise<void> | void) | undefined,
    down: options.tasksDown === true,
    /** Methods that fail while listed; `listTasks:<projectId>` fails one project's list. */
    failing: new Set<string>(),
    staleTaskPages: 0,
    /** `createTask` creates the task, then answers only after Captain's deadline. */
    createTaskHangs: false,
  };
  /** Controls crew `threads.spawn` in the fake bb. */
  const spawn = {
    mode: "ok" as SpawnMode,
    /** Custom error thrown when `mode === "refuse"`. */
    error: null as Error | null,
    /** Custom error thrown when `sdkFailing.has("projects.branches")`. */
    branchesError: null as Error | null,
    /** Runs after the crew thread is created, before `threads.spawn` returns: where bb builds the first session. */
    onSpawn: undefined as ((threadId: string) => Promise<void> | void) | undefined,
  };
  const pushes: { method: string; input: unknown }[] = [];
  /** Messages sent into threads, in order, with the sender exactly as the send passed it. */
  const sent: { threadId: string; text: string; mode: string; senderThreadId?: string }[] = [];
  /** Permission mode per thread, as `threads.defaultExecutionOptions` reports it; `full` when unset. */
  const permissionModes = new Map<string, "accept-edits" | "auto" | "full">();
  /** Threads whose sends fail. */
  const sendFails = new Set<string>();
  /** Sender threads bb refuses as `parent_thread_invalid`; a send without a sender still lands. */
  const refusedSenders = new Set<string>();
  const interactions = new Map<string, unknown[]>();
  /** The Account Pooler as `status.get` reports it; no routing by default, so every rung is eligible. */
  const pool: { status: FakePool } = { status: { routing: {}, accounts: [] } };
  /** bb's provider-retry decision per thread; absent reads as no decision. */
  const retryDecisions = new Map<string, unknown>();
  /** Thread events per thread, oldest first, as `threads.events.list` serves them. */
  const events = new Map<string, { type: string; createdAt: number; data: unknown }[]>();
  /** Rendered timelines per thread, as `threads.timeline` serves them. */
  const timelines = new Map<
    string,
    {
      rows: unknown[];
      timelinePage?: { olderCursor: { anchorId: string; anchorSeq: number } | null };
      activeThinking?: unknown;
      activeWorkflows?: { turnId?: string | null }[];
      activeBackgroundCommands?: { turnId?: string | null }[];
    }
  >();
  /** Recorded `threads.timeline` calls for coalescing, signal, and scan-bound assertions. */
  const timelineCalls: {
    threadId: string;
    includeNestedRows?: string;
    signal?: AbortSignal;
  }[] = [];
  /** While set, `threads.timeline` waits for it (or aborts if `signal` fires). */
  const timelineHold: { gate: Promise<void> | null; onCall?: () => void } = { gate: null };
  /** Threads whose archive fails. */
  const archiveFails = new Set<string>();
  const threads = new Map<string, Thread>();
  /** `providers.models` calls, and how many of the next ones fail. */
  const providerModels = { calls: 0, fails: 0 };
  /**
   * bb's providers as `providers.list` serves them per machine: `byHost` when
   * it names the machine, else `value`; null makes the read fail.
   */
  const providerList: {
    value: FakeProvider[] | null;
    byHost: Record<string, FakeProvider[] | null>;
    reads: (string | undefined)[];
  } = { value: defaultProviders(), byHost: {}, reads: [] };
  /**
   * bb's server-wide provider catalog as `providers.catalog` serves it; null makes the read fail.
   */
  const providerCatalog: {
    value: FakeProviderCatalogEntry[] | null;
    reads: number;
  } = { value: defaultProviderCatalog(), reads: 0 };
  /**
   * bb's per-machine provider readiness as `system.providerStates` serves it:
   * `byHost` when it names the machine, else `value`; null makes the read fail.
   */
  const providerStates: {
    value: FakeProviderState[] | null;
    byHost: Record<string, FakeProviderState[] | null>;
    reads: { hostId: string | undefined; providerId: string | undefined }[];
    /** While set, `system.providerStates` waits for it (ignoring abort, like a hung RPC). */
    hold: Promise<void> | null;
  } = { value: defaultProviderStates(), byHost: {}, reads: [], hold: null };
  /** Each bb project's source machines, as `projects.get` serves them; every project lives on the server by default. */
  const projectSources = new Map<string, { hostId: string; isDefault: boolean }[]>();
  /** Each bb project's kind, as `projects.get` serves it; `"standard"` by default. */
  const projectKinds = new Map<string, "standard" | "personal">();
  /** Default worktree base branch per `<projectId>:<hostId>` (or `<projectId>`), as `projects.branches` serves it. */
  const projectBranches = new Map<string, string | null>();
  /** Machines `hosts.list` reports as connected. */
  const connectedHosts = new Set<string>([SERVER_HOST]);
  /** bb reads that fail while listed: `hosts.list`, `projects.get`. */
  const sdkFailing = new Set<string>();
  /** How many times each of those reads ran. */
  const sdkReads = { hostsList: 0, projectsGet: 0 };
  /** The parent of every `threads.list` read, in order, to count crew polls. */
  const threadLists: (string | undefined)[] = [];
  /** While `gate` is set, Tasks' `crewSnapshot` waits for it. */
  const crewSnapshotHold: {
    gate: Promise<void> | null;
    afterCapture: Promise<void> | null;
  } = { gate: null, afterCapture: null };
  /** Each `interactions.list` call's thread, in order. */
  const interactionReads: string[] = [];
  /** Thread metadata by `<threadId> <pluginId>`, as other plugins read it. */
  const metadata = new Map<string, Record<string, unknown>>();
  /** Messages held by a spawn's `sendAt`, until sent now. */
  const queued = new Map<string, QueuedRow[]>();
  /** Threads with a turn running: a `queue-if-active` send to one is queued. */
  const busy = new Set<string>();
  /** While set, `threads.get`, `threads.send` or `threads.list` waits for it, as a slow bb would. */
  const threadHolds: {
    get: Promise<void> | null;
    send: Promise<void> | null;
    list: Promise<void> | null;
  } = {
    get: null,
    send: null,
    list: null,
  };
  /** While set, `threads.list` and `threads.send` throw it, as bb does for a stale plugin context or a refusal. */
  const threadFaults: { list: unknown; send: unknown } = { list: null, send: null };
  const automations = fakeAutomations(() => clock);
  /** Each send-now, with whether the thread was marked and registered by then. */
  const released: { threadId: string; marked: boolean; registered: boolean }[] = [];
  let serial = 0;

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

  function taskById(id: unknown): FakeTask {
    const task = tasks.tasks.find((entry) => entry.id === id);
    if (task === undefined) throw new Error(`Task not found: ${String(id)}`);
    return task;
  }

  function liveStatusFor(row: FakeTaskThread): string {
    if (
      threads.get(row.threadId)?.status === "error" &&
      (row.liveStatus === "starting" || row.liveStatus === "working" || row.liveStatus === "idle")
    ) {
      return "failed";
    }
    return row.liveStatus;
  }

  function attach(taskId: string, threadId: string, presetName: string): void {
    const existing = tasks.taskThreads.find(
      (row) => row.taskId === taskId && row.threadId === threadId,
    );
    const liveStatus = threads.get(threadId)?.status === "error" ? "failed" : "starting";
    if (existing !== undefined) {
      existing.presetName = presetName;
      existing.liveStatus = liveStatus;
      existing.updatedAt = iso();
      return;
    }
    tasks.taskThreads.push({
      taskId,
      threadId,
      presetName,
      liveStatus,
      attachedAt: iso(),
      updatedAt: iso(),
    });
  }

  function snapshotTask(task: FakeTask) {
    const projectId =
      task.projectId ?? tasks.projects.find((entry) => task.key.startsWith(`${entry.prefix}-`))?.id;
    return {
      id: task.id,
      ...(projectId === undefined ? {} : { projectId }),
      key: task.key,
      title: task.title,
      description: task.description,
      status: task.status,
      statusChangedAt: task.updatedAt,
      updatedAt: task.updatedAt,
    };
  }

  async function tasksRpc(
    method: string,
    input: Record<string, unknown>,
    signal: AbortSignal | undefined,
  ): Promise<unknown> {
    tasks.calls.push({ method, input });
    if (tasks.down) throw new Error("plugin scott-tasks is not loaded");
    if (tasks.failing.has(method) || tasks.failing.has(`${method}:${String(input["projectId"])}`)) {
      throw new Error(`${method} is failing`);
    }
    switch (method) {
      case "listProjects":
        return { projects: tasks.projects };
      case "createProject": {
        const project = {
          id: `tp_${++serial}`,
          name: String(input["name"]),
          prefix: String(input["prefix"]),
          linkedBbProjectId: (input["linkedBbProjectId"] as string | null) ?? null,
        };
        tasks.projects.push(project);
        return { project };
      }
      case "updateProject": {
        const project = tasks.projects.find((entry) => entry.id === input["projectId"]);
        if (project === undefined) throw new Error("project not found");
        project.linkedBbProjectId = input["linkedBbProjectId"] as string;
        return { project };
      }
      case "listPresets":
        return { presets: tasks.presets };
      case "createPreset": {
        // Tasks' presets.name is unique.
        if (tasks.presets.some((entry) => entry.name === input["name"]))
          throw new Error("SqliteError: UNIQUE constraint failed: presets.name");
        const preset = { id: `pr_${++serial}`, ...input } as Preset;
        tasks.presets.push(preset);
        return { preset };
      }
      case "updatePreset": {
        const preset = tasks.presets.find((entry) => entry.id === input["presetId"]);
        if (preset === undefined) throw new Error("preset not found");
        const { presetId: _id, ...patch } = input;
        Object.assign(preset, patch);
        return { preset };
      }
      case "getTask": {
        const task = tasks.tasks.find((entry) => entry.id === input["taskId"]);
        return { task: task === undefined ? null : snapshotTask(task) };
      }
      case "getTaskByKey": {
        const key = String(input["taskKey"]);
        const task =
          tasks.tasks.find((entry) => entry.key === key) ??
          tasks.tasks.find((entry) => entry.formerKeys?.includes(key) === true);
        return { task: task === undefined ? null : snapshotTask(task) };
      }
      case "listTasks":
        return listFakeTasks(tasks, input, snapshotTask);
      case "listTaskThreads":
        return {
          taskThreads: tasks.taskThreads
            .filter((row) => row.taskId === input["taskId"])
            .map((row) => ({
              threadId: row.threadId,
              liveStatus: liveStatusFor(row),
              presetName: row.presetName,
            })),
        };
      case "listAttachments":
        return { attachments: tasks.attachments.get(String(input["taskId"])) ?? [] };
      case "listTaskPullRequests":
        return listFakeTaskPullRequests(tasks, String(input["taskId"]));
      case "createTask": {
        const project = tasks.projects.find((entry) => entry.id === input["projectId"]);
        if (project === undefined) return { ok: false, error: { message: "project not found" } };
        const number =
          tasks.tasks.filter((task) => task.key.startsWith(`${project.prefix}-`)).length + 1;
        const task = addTask(`${project.prefix}-${number}`, {
          title: String(input["title"]),
          description: String(input["description"] ?? ""),
          status: (input["status"] as string | undefined) ?? "backlog",
          priority: (input["priority"] as string | undefined) ?? "none",
        });
        if (tasks.createTaskHangs) {
          await new Promise((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason as Error));
          });
        }
        return { ok: true, task: snapshotTask(task) };
      }
      case "updateTask": {
        const task = taskById(input["taskId"]);
        if (typeof input["status"] === "string") task.status = input["status"];
        task.updatedAt = iso();
        return { ok: true, task: snapshotTask(task) };
      }
      case "taskFields": {
        const ids = input["taskIds"] as string[];
        return {
          tasks: tasks.tasks
            .filter((task) => ids.includes(task.id))
            .map((task) => ({
              taskId: task.id,
              fields: [...task.fields].map(([key, { value, head, writtenAt }]) => ({
                key,
                value,
                head,
                writtenAt,
              })),
            })),
        };
      }
      case "taskThreadsAttach": {
        if (tasks.attachMode !== "hang-unattached") {
          attach(
            taskById(input["taskId"]).id,
            String(input["threadId"]),
            String(input["presetName"]),
          );
        }
        if (tasks.attachMode === "hang" || tasks.attachMode === "hang-unattached") {
          await new Promise((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason as Error));
          });
        }
        return { threadId: input["threadId"] };
      }
      case "crewSnapshot": {
        if (crewSnapshotHold.gate !== null) await crewSnapshotHold.gate;
        const ids = new Set(input["threadIds"] as string[]);
        const rows = tasks.taskThreads
          .filter((row) => ids.has(row.threadId))
          .map((row) => {
            const task = taskById(row.taskId);
            const report = tasks.comments.findLast(
              (comment) => comment.notifyParent && comment.threadId === row.threadId,
            );
            return {
              threadId: row.threadId,
              presetName: row.presetName,
              liveStatus: liveStatusFor(row),
              liveStatusChangedAt: row.updatedAt,
              attachedAt: row.attachedAt,
              updatedAt: row.updatedAt,
              task: snapshotTask(task),
              parentTask: null,
              fields: [...task.fields].map(([key, { value, head, writtenAt }]) => ({
                key,
                value,
                head,
                writtenAt,
              })),
              lastNotifyingComment:
                report === undefined
                  ? null
                  : { id: report.id, createdAt: report.createdAt, delivery: report.delivery },
            };
          });
        if (crewSnapshotHold.afterCapture !== null) await crewSnapshotHold.afterCapture;
        return { rows };
      }
      case "defineField":
        tasks.fieldDefinitions.set(String(input["key"]), input["values"] as string[]);
        return { field: { key: input["key"] } };
      case "setField": {
        const task = taskById(input["taskId"]);
        const key = String(input["key"]);
        const values = tasks.fieldDefinitions.get(key);
        if (values === undefined) throw new Error(`field_not_found: ${key}`);
        if (!values.includes(String(input["value"]))) throw new Error("field_value_not_allowed");
        const field = {
          value: String(input["value"]),
          head: (input["head"] as string | null) ?? null,
          writtenAt: iso(),
        };
        task.fields.set(key, field);
        task.updatedAt = iso();
        return { field: { key, ...field }, taskUpdatedAt: task.updatedAt };
      }
      case "createComment": {
        const comment: FakeComment = {
          id: ULID(++serial),
          taskId: taskById(input["taskId"]).id,
          body: String(input["body"]),
          authorName: (input["author"] as string | undefined) ?? "You",
          source: input["source"] as string | undefined,
          threadId: input["threadId"] as string | undefined,
          notifyParent: false,
          delivery: { state: "delivered" },
          createdAt: iso(),
        };
        tasks.comments.push(comment);
        await tasks.onComment?.(comment.body);
        return { comment: { id: comment.id } };
      }
      case "listComments":
        return {
          comments: tasks.comments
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
        };
      default:
        throw new Error(`unexpected Tasks method ${method}`);
    }
  }

  const host = createFakePluginHost({
    pluginId: "captain",
    dataDir: root,
    agentSkillIds: manifestSkillIds(),
    sdk: {
      system: {
        config: async () => ({ primaryHostId: SERVER_HOST }) as never,
        providerStates: async (args) => {
          const hostId = args?.hostId;
          const providerId = args?.providerId;
          providerStates.reads.push({ hostId, providerId });
          if (providerStates.hold !== null) await providerStates.hold;
          const list =
            hostId !== undefined && Object.hasOwn(providerStates.byHost, hostId)
              ? (providerStates.byHost[hostId] ?? null)
              : providerStates.value;
          if (list === null) throw new Error("provider states unavailable");
          const disabled = new Set(
            (providerCatalog.value ?? [])
              .filter((entry) => !entry.enabled || !entry.pluginEnabled)
              .map((entry) => entry.id),
          );
          const filtered = list.filter(
            (entry) =>
              !disabled.has(entry.providerId) &&
              (providerId === undefined || entry.providerId === providerId),
          );
          return {
            providers: filtered.map((entry) => ({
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
          providerCatalog.reads += 1;
          if (providerCatalog.value === null) throw new Error("provider catalog unavailable");
          return providerCatalog.value.map((entry) => ({
            id: entry.id,
            displayName: entry.id,
            pluginId: entry.id,
            pluginName: entry.pluginName,
            pluginEnabled: entry.pluginEnabled,
            enabled: entry.enabled,
            available: entry.enabled && entry.pluginEnabled,
            logoUrl: null,
            info: null,
          })) as never;
        },
        list: async (args) => {
          const hostId = args?.hostId;
          providerList.reads.push(hostId);
          const list =
            hostId !== undefined && Object.hasOwn(providerList.byHost, hostId)
              ? (providerList.byHost[hostId] ?? null)
              : providerList.value;
          if (list === null) throw new Error("provider list unavailable");
          const disabled = new Set(
            (providerCatalog.value ?? [])
              .filter((entry) => !entry.enabled || !entry.pluginEnabled)
              .map((entry) => entry.id),
          );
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
        models: async () => {
          providerModels.calls += 1;
          if (providerModels.fails > 0) {
            providerModels.fails -= 1;
            throw new Error("provider catalog unavailable");
          }
          return {
            models: [{ model: "claude-opus-5-5", displayName: "Claude Opus 5.5" }],
          } as never;
        },
      },
      hosts: {
        list: async () => {
          sdkReads.hostsList += 1;
          if (sdkFailing.has("hosts.list")) throw new Error("hosts.list timed out");
          return [SERVER_HOST, MAC_HOST].map((id) => ({
            id,
            name: id === MAC_HOST ? "Local Mac" : id,
            status: connectedHosts.has(id) ? "connected" : "disconnected",
          })) as never;
        },
        get: async ({ hostId }) => ({
          ...makeHostResponse({ id: hostId, name: hostId === MAC_HOST ? "Local Mac" : hostId }),
          connectMachineId: null,
          threadStorageRootPath: hostId === SERVER_HOST ? storageRoot : null,
        }),
      },
      projects: {
        list: async () => bbProjects as never,
        get: async ({ projectId }) => {
          sdkReads.projectsGet += 1;
          if (sdkFailing.has("projects.get")) throw new Error("projects.get timed out");
          return {
            id: projectId,
            name: projectId,
            kind: projectKinds.get(projectId) ?? "standard",
            sources: projectSources.get(projectId) ?? [{ hostId: SERVER_HOST, isDefault: true }],
          } as never;
        },
        branches: async ({ projectId, hostId }) => {
          if (sdkFailing.has("projects.branches")) {
            throw (
              spawn.branchesError ??
              Object.assign(new Error("HTTP 409: Host is not connected"), {
                code: "host_unavailable",
                status: 409,
              })
            );
          }
          const keyed =
            hostId === undefined ? undefined : projectBranches.get(`${projectId}:${hostId}`);
          const defaultWorktreeBaseBranch =
            keyed !== undefined
              ? keyed
              : projectBranches.has(projectId)
                ? (projectBranches.get(projectId) ?? null)
                : "main";
          return { defaultWorktreeBaseBranch } as never;
        },
        create: async (args) =>
          ({
            id: "proj_captains",
            name: args.name,
            sources: [{ ...args.source, id: "src_1", isDefault: true }],
          }) as never,
      },
      threads: {
        spawn: async (args) => {
          const isCrew = !(args.pluginMetadata as Record<string, unknown> | undefined)?.["captain"];
          if (isCrew && spawn.mode === "refuse") {
            throw spawn.error ?? new Error("spawn refused: model not available");
          }
          const number = ++serial;
          const thread = makeFakeSpawnedThread(args, isCrew, number, clock, withListFields);
          threads.set(thread.id, thread);
          if (args.pluginMetadata !== undefined) {
            const ownerPlugin =
              (args as { originPluginId?: string | null }).originPluginId ?? "captain";
            metadata.set(
              `${thread.id} ${ownerPlugin}`,
              structuredClone(args.pluginMetadata as Record<string, unknown>),
            );
          }
          if (isCrew) await spawn.onSpawn?.(thread.id);
          if (args.sendAt !== undefined) {
            const waitingOn: { kind: string; pluginId?: string; reason?: string } =
              options.pluginHold === true
                ? { kind: "plugin", pluginId: "concurrency-limit", reason: "at its cap" }
                : { kind: "time" };
            queued.set(thread.id, [queuedRow(`qm_${++serial}`, args.prompt ?? "", waitingOn)]);
          }
          return thread as never;
        },
        queuedMessages: {
          list: async ({ threadId }) => (queued.get(threadId) ?? []) as never,
          send: async ({ threadId, queuedMessageId }) => {
            if (options.queueSendDown === true) throw new Error("queued message is claimed");
            const rows = queued.get(threadId) ?? [];
            const row = rows.find((entry) => entry.id === queuedMessageId);
            if (row === undefined) throw new Error(`queued message ${queuedMessageId} not found`);
            queued.set(
              threadId,
              rows.filter((entry) => entry !== row),
            );
            released.push({
              threadId,
              marked: metadata.has(`${threadId} genui`),
              registered: server.registry.get(threadId) !== null,
            });
            return { ok: true, delivery: "sent" } as never;
          },
        },
        get: async ({ threadId, signal }) => {
          // A held read ends when its signal aborts, as bb's request does.
          if (threadHolds.get !== null && signal !== undefined) {
            await Promise.race([
              threadHolds.get,
              new Promise<never>((_, reject) => {
                signal.throwIfAborted();
                signal.addEventListener("abort", () => reject(signal.reason as Error), {
                  once: true,
                });
              }),
            ]);
          } else await threadHolds.get;
          const thread = threads.get(threadId);
          // As bb answers a thread it no longer has: HTTP 404.
          if (thread === undefined)
            throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
          return thread as never;
        },
        send: async (args) => {
          // Held before the write, as a slow bb is: the message lands when released.
          await threadHolds.send;
          if (sendFails.has(args.threadId)) throw new Error(`thread ${args.threadId} is busy`);
          if (args.senderThreadId !== undefined && refusedSenders.has(args.senderThreadId)) {
            throw Object.assign(new Error("sender is not a valid parent"), {
              code: "parent_thread_invalid",
            });
          }
          if (threadFaults.send !== null) throw threadFaults.send;
          const target = threads.get(args.threadId);
          const catalogEntry =
            target === undefined
              ? undefined
              : providerCatalog.value?.find((entry) => entry.id === target.providerId);
          if (
            catalogEntry !== undefined &&
            (!catalogEntry.enabled || !catalogEntry.pluginEnabled)
          ) {
            throw Object.assign(
              new Error(
                `HTTP 409: Provider "${target?.providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
              ),
              { status: 409 },
            );
          }
          const [part] = args.input;
          const text = part !== undefined && part.type === "text" ? part.text : "";
          sent.push({
            threadId: args.threadId,
            text,
            mode: args.mode,
            senderThreadId: args.senderThreadId,
          });
          if (args.mode === "queue-if-active" && busy.has(args.threadId)) {
            const row = queuedRow(`qm_${++serial}`, text, { kind: "turn" });
            queued.set(args.threadId, [...(queued.get(args.threadId) ?? []), row]);
            return { ok: true, delivery: "queued", queuedMessage: row } as never;
          }
          return { ok: true, delivery: "sent" } as never;
        },
        interactions: {
          list: async ({ threadId }) => {
            interactionReads.push(threadId);
            return (interactions.get(threadId) ?? []) as never;
          },
        },
        defaultExecutionOptions: async ({ threadId }) =>
          ({
            model: "claude-opus-5-5",
            permissionMode: permissionModes.get(threadId) ?? "full",
            reasoningLevel: "high",
            serviceTier: "default",
            source: "client/thread/start",
          }) as never,
        list: async (args = {}) => {
          threadLists.push(args.parentThreadId ?? undefined);
          await threadHolds.list;
          if (threadFaults.list !== null) throw threadFaults.list;
          return [...threads.values()].filter(
            (thread) =>
              (args.parentThreadId === undefined ||
                thread.parentThreadId === args.parentThreadId) &&
              (args.archived === undefined || (thread.archivedAt !== null) === args.archived),
          ) as never;
        },
        update: async ({ threadId, ...patch }) => {
          const thread = threads.get(threadId);
          if (thread === undefined) throw new Error(`thread ${threadId} not found`);
          const next = { ...thread, ...patch } as Thread;
          threads.set(threadId, next);
          return next as never;
        },
        getPluginMetadata: async ({ threadId, pluginId }) => {
          if (!threads.has(threadId))
            throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
          return structuredClone(metadata.get(`${threadId} ${pluginId}`) ?? {}) as never;
        },
        experimental_listPluginMetadata: async ({ threadIds, pluginId }) => {
          const rows = threadIds.flatMap((threadId) => {
            const entry = metadata.get(`${threadId} ${pluginId}`);
            return entry === undefined ? [] : [{ threadId, metadata: structuredClone(entry) }];
          });
          return { threads: rows } as never;
        },
        updatePluginMetadata: async ({ threadId, pluginId, set = {}, remove = [] }) => {
          if (options.metadataDown === true) throw new Error("metadata write refused");
          if (options.metadataDelayMs !== undefined)
            await new Promise((resolve) => setTimeout(resolve, options.metadataDelayMs));
          if (!threads.has(threadId))
            throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
          const key = `${threadId} ${pluginId}`;
          const next: Record<string, unknown> = { ...metadata.get(key), ...set };
          for (const field of remove) delete next[field];
          metadata.set(key, next);
          return next as never;
        },
        events: {
          list: async ({
            threadId,
            types,
            order,
          }: {
            threadId: string;
            types?: readonly string[];
            order?: "asc" | "desc";
          }) => {
            const rows = (events.get(threadId) ?? [])
              .filter((event) => types === undefined || types.includes(event.type))
              .map((event, index) =>
                Object.assign({ id: `evt_${index}`, threadId, seq: index }, event),
              );
            return (order === "desc" ? rows.reverse() : rows) as never;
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
          timelineCalls.push({ threadId, includeNestedRows, signal });
          timelineHold.onCall?.();
          if (timelineHold.gate !== null) {
            await waitForGate(timelineHold.gate, signal);
          }
          const entry = timelines.get(threadId);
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
        archive: async ({ threadId }) => {
          if (archiveFails.has(threadId)) throw new Error(`archive of ${threadId} failed`);
          const thread = threads.get(threadId);
          if (thread !== undefined) threads.set(threadId, { ...thread, archivedAt: 5_000 });
          return { ok: true } as never;
        },
      },
      environments: { get: async () => ({ id: "env_mac", hostId: MAC_HOST }) as never },
      files: {
        read: async ({ path }) =>
          ({ content: readFileSync(path, "utf8"), contentEncoding: "utf8" }) as never,
      },
      plugins: {
        callRpc: async (args: {
          pluginId: string;
          method: string;
          input?: unknown;
          outputSchema: z.ZodType<unknown>;
          signal?: AbortSignal;
        }) => {
          const input = (args.input ?? {}) as Record<string, unknown>;
          if (args.pluginId === "automations")
            return args.outputSchema.parse(await automations.call(args.method, input));
          if (args.pluginId === "scott-tasks")
            return args.outputSchema.parse(await tasksRpc(args.method, input, args.signal));
          if (args.pluginId === "account-pool") {
            if (pool.status === null) throw new Error("plugin account-pool is not loaded");
            return args.outputSchema.parse({ accepting: true, ...pool.status });
          }
          if (args.pluginId === "provider-retry")
            return args.outputSchema.parse(retryDecisions.get(String(input["threadId"])) ?? null);
          if (args.pluginId === "push-notifications") {
            if (options.pushDown === true)
              throw new Error("plugin push-notifications is not loaded");
            pushes.push({ method: args.method, input });
            return args.outputSchema.parse(
              args.method === "notifications.send"
                ? { ok: true, channels: ["web"] }
                : { own: input["level"], ancestorCap: null },
            );
          }
          throw new Error(`unexpected plugin ${args.pluginId}`);
        },
      },
    },
  });
  /** The host a reload made current, whose `bb.log` the reloaded plugin writes to. */
  let current = host;
  // Bound before startup, so a start that throws still has its fake host disposed.
  entry.dispose = () => current.harness.lifecycle.dispose();
  const startOptions = {
    captainsDir,
    now: () => clock,
    ...(options.defaultTimezone === undefined ? {} : { defaultTimezone: options.defaultTimezone }),
    tasksDeadlineMs: options.tasksDeadlineMs ?? 500,
    ...(options.maintenanceDeadlineMs === undefined
      ? {}
      : { maintenanceDeadlineMs: options.maintenanceDeadlineMs }),
    ...(options.threadDeadlineMs === undefined
      ? {}
      : { threadDeadlineMs: options.threadDeadlineMs }),
    crewPollMs: options.crewPollMs ?? 20,
    ...(options.pokeDebounceMs === undefined ? {} : { pokeDebounceMs: options.pokeDebounceMs }),
    ...(options.captainDeadlineMs === undefined
      ? {}
      : { captainDeadlineMs: options.captainDeadlineMs }),
    ...(options.fallbackCheck === undefined ? {} : { fallbackCheck: options.fallbackCheck }),
    driveScanMs: options.driveScanMs ?? 40,
    tasksPollMs: options.tasksPollMs ?? 40,
    shipData: options.shipData ?? noopShipDataProvider(tasks.pullRequests),
  };
  let server = await start(host.bb, startOptions);
  await server.ready;
  await server.fieldsReady;
  await server.audienceReady;
  await server.defaultsReady;
  await server.issuesReady;
  await server.ownersReady;

  /**
   * Reload the plugin as `bb plugin reload` does: same data.db, new instance.
   * The CLI harness stays bound to the first instance, so drive the reloaded
   * one through `server`.
   */
  async function reload(duringGap?: () => Promise<void>): Promise<void> {
    if (duringGap !== undefined) {
      // The watcher can unload Captain before it builds and starts the replacement.
      current = await current.harness.lifecycle.reload(() => {});
      await duringGap();
    }
    current = await current.harness.lifecycle.reload(async (bb) => {
      server = await start(bb, startOptions);
      await server.ready;
      await server.audienceReady;
      await server.defaultsReady;
    });
  }
  /** Every `bb.log` line of the current plugin instance. */
  const logs = () => current.harness.inspection.logEntries;
  /** RPC tags the current plugin instance invalidated, the reloaded one's after `reload`. */
  const rpcInvalidations = () => current.harness.inspection.experimental_rpcInvalidations;
  /** Call an RPC on the current plugin instance, the reloaded one after `reload`. */
  const callRpc = (method: string, input: unknown) =>
    current.harness.behavior.callRpc(method, input);
  /** Run a CLI command on the current plugin instance, the reloaded one after `reload`. */
  const runCli = (argv: string[], options: { threadId?: string } = {}) =>
    current.harness.behavior.runCli(argv, options);

  /** Add a thread to the fake bb, such as a crew child of a Captain. */
  function addThread(overrides: Partial<Thread> & { id: string }): Thread {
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
    threads.set(thread.id, thread);
    return thread;
  }

  /** Patch a thread in the fake bb, such as its status. */
  function updateThread(threadId: string, patch: Partial<Thread>): Thread {
    const thread = threads.get(threadId);
    if (thread === undefined) throw new Error(`no thread ${threadId}`);
    const next = { ...thread, ...patch };
    threads.set(threadId, next);
    return next;
  }

  /** Add a task to the fake Tasks, in a project by its key prefix. */
  function addTask(key: string, overrides: Partial<Omit<FakeTask, "key">> = {}): FakeTask {
    const task: FakeTask = {
      id: ULID(++serial),
      key,
      title: `Task ${key}`,
      status: "todo",
      updatedAt: iso(),
      fields: new Map(),
      ...overrides,
    };
    tasks.tasks.push(task);
    return task;
  }

  /** A crew thread's notifying comment: its report. */
  function report(taskKey: string, threadId: string, body = "Final: done"): FakeComment {
    const task = tasks.tasks.find((entry) => entry.key === taskKey);
    if (task === undefined) throw new Error(`no task ${taskKey}`);
    const comment: FakeComment = {
      id: ULID(++serial),
      taskId: task.id,
      body,
      authorName: "agent",
      source: "agent",
      threadId,
      notifyParent: true,
      delivery: { state: "delivered" },
      createdAt: iso(),
    };
    tasks.comments.push(comment);
    return comment;
  }

  return {
    ...host,
    get server() {
      return server;
    },
    reload,
    rpcInvalidations,
    tasks,
    spawn,
    pushes,
    sent,
    sendFails,
    refusedSenders,
    threadFaults,
    permissionModes,
    interactions,
    pool,
    retryDecisions,
    events,
    timelines,
    timelineCalls,
    timelineHold,
    archiveFails,
    threads,
    threadLists,
    providerModels,
    providerList,
    providerCatalog,
    providerStates,
    projectSources,
    projectKinds,
    projectBranches,
    connectedHosts,
    sdkFailing,
    sdkReads,
    crewSnapshotHold,
    interactionReads,
    metadata,
    queued,
    busy,
    threadHolds,
    automations,
    /** The Captain's turn ends: its first queued message starts the next turn. */
    drainQueue(threadId: string) {
      const [, ...rest] = queued.get(threadId) ?? [];
      queued.set(threadId, rest);
    },
    released,
    logs,
    callRpc,
    runCli,
    addThread,
    updateThread,
    addTask,
    attach,
    report,
    now: () => clock,
    setNow(at: number) {
      clock = at;
    },
    storageRoot,
    captainsDir,
    root,
  };
}

export type CaptainHost = Awaited<ReturnType<typeof captainHost>>;

function listFakeTasks<
  P extends { id: string; prefix: string },
  T extends {
    key: string;
    status: string;
    title: string;
    description?: string | null;
    parentTaskId?: string | null;
  },
  S,
>(
  tasks: { staleTaskPages: number; projects: P[]; tasks: T[] },
  input: Record<string, unknown>,
  snapshotTask: (task: T) => S,
) {
  if (input["cursor"] !== undefined && tasks.staleTaskPages > 0) {
    tasks.staleTaskPages -= 1;
    throw Object.assign(
      new Error(
        "HTTP 500: task-list data changed after this cursor was issued; restart pagination without --cursor",
      ),
      { code: "handler_error" },
    );
  }
  const project =
    input["projectId"] === undefined
      ? undefined
      : tasks.projects.find((entry) => entry.id === input["projectId"]);
  const statuses = input["statuses"] as string[] | undefined;
  const search = input["search"] as string | undefined;
  const parentTaskId = input["parentTaskId"] as string | null | undefined;
  const matching = tasks.tasks
    .filter(
      (task) =>
        input["projectId"] === undefined ||
        (project !== undefined && task.key.startsWith(`${project.prefix}-`)),
    )
    .filter((task) => parentTaskId === undefined || (task.parentTaskId ?? null) === parentTaskId)
    .filter((task) => statuses === undefined || statuses.includes(task.status))
    .filter(
      (task) => search === undefined || `${task.title}\n${task.description ?? ""}`.includes(search),
    );
  const start = Number(input["cursor"] ?? 0);
  const end = start + Number(input["limit"] ?? 100);
  return {
    tasks: matching.slice(start, end).map(snapshotTask),
    nextCursor: end < matching.length ? String(end) : null,
  };
}

function listFakeTaskPullRequests<T>(
  tasks: {
    listTaskPullRequestsFails: boolean;
    pullRequests: Map<string, T[]>;
    unavailablePullRequestThreads: Map<string, string[]>;
  },
  taskId: string,
) {
  if (tasks.listTaskPullRequestsFails) {
    throw new Error("listTaskPullRequests failed");
  }
  return {
    pullRequests: tasks.pullRequests.get(taskId) ?? [],
    unavailableThreadIds: tasks.unavailablePullRequestThreads.get(taskId) ?? [],
  };
}

function makeFakeSpawnedThread(
  args: Parameters<BbPluginApi["sdk"]["threads"]["spawn"]>[0] & { originPluginId?: string | null },
  isCrew: boolean,
  number: number,
  clock: number,
  withListFields: (
    thread: ReturnType<typeof makeThreadResponse>,
    extra?: Partial<Thread>,
  ) => Thread,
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
    // bb gives every spawned thread an environment; its files are on that machine.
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

/** Crew `threads.spawn` payloads (excluding the Captain thread's own spawn). */
export function crewSpawns(host: CaptainHost): Record<string, unknown>[] {
  return host.harness.inspection.sdk
    .callsTo("threads.spawn")
    .map(([args]) => args as Record<string, unknown>)
    .filter(
      (args) => !(args["pluginMetadata"] as Record<string, unknown> | undefined)?.["captain"],
    );
}

/** Run `bb captain new` and return the new Captain's thread id. */
export async function newCaptain(
  host: CaptainHost,
  args: string[] = ["--name", "Plugins", "--repo", "bb-plugins"],
): Promise<string> {
  const result = await host.harness.behavior.runCli(["new", ...args, "--json"]);
  if (result.exitCode !== 0)
    throw new Error(`captain new failed: ${result.stdout}${result.stderr}`);
  const parsed = JSON.parse(result.stdout) as { results: { id: string }[] };
  const id = parsed.results[0]?.id;
  if (id === undefined) throw new Error("captain new printed no id");
  return id;
}

/**
 * Remove seeded routines for a test Captain so unit tests of routine CRUD,
 * limits, and reconciliation start from an empty routine table (keeping the
 * Captain marked seeded so reloads do not recreate them).
 */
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
