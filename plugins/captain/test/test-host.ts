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
  /** bb before project folders (0.50): `sources.experimental_folders` is missing. */
  noProjectFolders?: boolean;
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
    { id: "antigravity", available: true, permissionModes: all },
  ];
}

function defaultProviderCatalog(): FakeProviderCatalogEntry[] {
  return [
    { id: "claude-code", enabled: true, pluginEnabled: true, pluginName: "Claude Code provider" },
    { id: "codex", enabled: true, pluginEnabled: true, pluginName: "Codex provider" },
    { id: "acp-antigravity", enabled: true, pluginEnabled: true, pluginName: "Antigravity (ACP)" },
    { id: "antigravity", enabled: true, pluginEnabled: true, pluginName: "Antigravity" },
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
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
  /** The plugin that sent it, as bb records a plugin's send. */
  originPluginId?: string | null;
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
  // As bb queues a spawn's first message: with the settings its turn will run on.
  model: "claude-opus-5-5",
  reasoningLevel: "high",
  permissionMode: "full",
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
    /** Methods whose every call fails while listed. */
    failing: new Set<string>(),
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
  /** A failure a test asked for: once with `failNext`, every call with `failing`. */
  const throwInjected = (method: string) => {
    if (state.failNext.delete(method)) throw new Error(`${method} failed once`);
    if (state.failing.has(method)) throw new Error(`${method} is failing`);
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
    throwInjected(method);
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

function waitForAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason as Error));
  });
}

function createFakeHostState(options: FakeOptions, root: string) {
  const storageRoot = join(root, "thread-storage");
  const captainsDir = join(root, "Captains");
  const bbProjects = options.bbProjects ?? [
    { id: "proj_plugins", name: "bb-plugins" },
    { id: "proj_rampage", name: "rampage" },
  ];
  let clock = 1_000;
  let serial = 0;
  const nextSerial = () => ++serial;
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
  const sent: {
    threadId: string;
    text: string;
    mode: string;
    senderThreadId?: string;
    model?: string;
  }[] = [];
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
  const events = new Map<
    string,
    { type: string; createdAt: number; data: unknown; scope?: { kind: string; turnId?: string } }[]
  >();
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
  /** Threads whose `threads.events.list` rejects. */
  const eventsFail = new Set<string>();
  /** Threads whose `threads.events.list` never answers, until its signal aborts. */
  const eventsHang = new Set<string>();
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
  const projectSources = new Map<string, { hostId: string; isDefault: boolean; path?: string }[]>();
  /** Projects `projects.create` made, by main folder: the shared Captains folder is `proj_captains`. */
  const createdProjects = new Map<string, { id: string; name: string; hostId: string }>();
  /** Threads whose `threads.update` rejects. */
  const updateFails = new Set<string>();
  /** Each project's extra folders, as `sources.experimental_folders` serves them. */
  const projectFolders = new Map<string, { id: string; path: string; sourceId: string }[]>();
  /** Projects `projects.delete` removed, in order. */
  const deletedProjects: string[] = [];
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
  /** How many times `projects.list` ran. */
  const projectLists = { count: 0 };
  /** The parent of every `threads.list` read, in order, to count crew polls. */
  const threadLists: (string | undefined)[] = [];
  /** While `gate` is set, Tasks' `crewSnapshot` waits for it. */
  const crewSnapshotHold: {
    gate: Promise<void> | null;
    afterCapture: Promise<void> | null;
  } = { gate: null, afterCapture: null };
  /** Each `interactions.list` call's thread, in order. */
  const interactionReads: string[] = [];
  /** While `gate` is set, `interactions.get` waits for it, as a slow bb would. */
  const interactionGetHold: { gate: Promise<void> | null; waiting: number } = {
    gate: null,
    waiting: 0,
  };
  /** `interactions.list` for a thread here waits for its promise, as a hung bb would. */
  const interactionListHolds = new Map<string, Promise<void>>();
  /** browser-automation's sessions by owning thread, as its `list` RPC returns them. */
  const browserSessions = new Map<string, Record<string, unknown>[]>();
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
  const threadFaults: { list: unknown; send: unknown; get: unknown } = {
    list: null,
    send: null,
    get: null,
  };
  const automations = fakeAutomations(() => clock);
  /** Each send-now, with whether the thread was marked and registered by then. */
  const released: { threadId: string; marked: boolean; registered: boolean }[] = [];

  return {
    options,
    root,
    storageRoot,
    captainsDir,
    bbProjects,
    now: () => clock,
    setNow(at: number) {
      clock = at;
    },
    iso,
    nextSerial,
    tasks,
    spawn,
    pushes,
    sent,
    permissionModes,
    sendFails,
    refusedSenders,
    interactions,
    pool,
    retryDecisions,
    events,
    eventsFail,
    eventsHang,
    timelines,
    timelineCalls,
    timelineHold,
    archiveFails,
    threads,
    providerModels,
    providerList,
    providerCatalog,
    providerStates,
    projectSources,
    createdProjects,
    projectFolders,
    deletedProjects,
    folderLimit: 64,
    /** Project sources bb deleted: their folder calls answer 404. */
    goneSources: new Set<string>(),
    /** Threads whose next sends bb queues behind another plugin's cap. */
    queueSends: new Set<string>(),
    updateFails,
    projectKinds,
    projectBranches,
    connectedHosts,
    sdkFailing,
    sdkReads,
    projectLists,
    threadLists,
    crewSnapshotHold,
    interactionReads,
    interactionGetHold,
    interactionListHolds,
    browserSessions,
    metadata,
    queued,
    busy,
    threadHolds,
    threadFaults,
    automations,
    released,
    serverRef: { current: null as Awaited<ReturnType<typeof start>> | null },
    /** Captain's `message.dispatch` hook, which the fake's `threads.send` runs as bb does. */
    dispatchHook: { current: null as (() => unknown) | null },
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
    existing.presetName = presetName;
    existing.liveStatus = liveStatus;
    existing.updatedAt = state.iso();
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
    fields: new Map(),
    ...overrides,
  };
  state.tasks.tasks.push(task);
  return task;
}

function serializeTaskFields(task: FakeTask) {
  return [...task.fields].map(([key, { value, head, writtenAt }]) => ({
    key,
    value,
    head,
    writtenAt,
  }));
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
    // Tasks' presets.name is unique.
    if (state.tasks.presets.some((entry) => entry.name === input["name"]))
      throw new Error("SqliteError: UNIQUE constraint failed: presets.name");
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
  listTasks: (state, input) =>
    listFakeTasks(state.tasks, input, (task) => snapshotFakeTask(state, task)),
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
  listTaskPullRequests: (state, input) =>
    listFakeTaskPullRequests(state.tasks, String(input["taskId"])),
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
    if (state.tasks.createTaskHangs) await waitForAbort(signal);
    return { ok: true, task: snapshotFakeTask(state, task) };
  },
  updateTask: (state, input) => {
    const task = taskById(state, input["taskId"]);
    if (typeof input["status"] === "string") task.status = input["status"];
    task.updatedAt = state.iso();
    return { ok: true, task: snapshotFakeTask(state, task) };
  },
  taskFields: (state, input) => {
    const ids = input["taskIds"] as string[];
    return {
      tasks: state.tasks.tasks
        .filter((task) => ids.includes(task.id))
        .map((task) => ({ taskId: task.id, fields: serializeTaskFields(task) })),
    };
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
      await waitForAbort(signal);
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
    if (state.crewSnapshotHold.gate !== null) await state.crewSnapshotHold.gate;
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
          fields: serializeTaskFields(task),
          lastNotifyingComment:
            report === undefined
              ? null
              : { id: report.id, createdAt: report.createdAt, delivery: report.delivery },
        };
      });
    if (state.crewSnapshotHold.afterCapture !== null) await state.crewSnapshotHold.afterCapture;
    return { rows };
  },
  defineField: (state, input) => {
    state.tasks.fieldDefinitions.set(String(input["key"]), input["values"] as string[]);
    return { field: { key: input["key"] } };
  },
  setField: (state, input) => {
    const task = taskById(state, input["taskId"]);
    const key = String(input["key"]);
    const values = state.tasks.fieldDefinitions.get(key);
    if (values === undefined) throw new Error(`field_not_found: ${key}`);
    if (!values.includes(String(input["value"]))) throw new Error("field_value_not_allowed");
    const field = {
      value: String(input["value"]),
      head: (input["head"] as string | null) ?? null,
      writtenAt: state.iso(),
    };
    task.fields.set(key, field);
    task.updatedAt = state.iso();
    return { field: { key, ...field }, taskUpdatedAt: task.updatedAt };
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

function disabledProviderIds(state: FakeHostState): Set<string> {
  return new Set(
    (state.providerCatalog.value ?? [])
      .filter((entry) => !entry.enabled || !entry.pluginEnabled)
      .map((entry) => entry.id),
  );
}

function createFakeSystemAndProvidersSdk(state: FakeHostState) {
  return {
    system: {
      config: async () => ({ primaryHostId: SERVER_HOST }) as never,
      providerStates: async (args?: { hostId?: string; providerId?: string }) => {
        const hostId = args?.hostId;
        const providerId = args?.providerId;
        state.providerStates.reads.push({ hostId, providerId });
        if (state.providerStates.hold !== null) await state.providerStates.hold;
        const list =
          hostId !== undefined && Object.hasOwn(state.providerStates.byHost, hostId)
            ? (state.providerStates.byHost[hostId] ?? null)
            : state.providerStates.value;
        if (list === null) throw new Error("provider states unavailable");
        const disabled = disabledProviderIds(state);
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
        state.providerCatalog.reads += 1;
        if (state.providerCatalog.value === null) throw new Error("provider catalog unavailable");
        return state.providerCatalog.value.map((entry) => ({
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
      list: async (args?: { hostId?: string }) => {
        const hostId = args?.hostId;
        state.providerList.reads.push(hostId);
        const list =
          hostId !== undefined && Object.hasOwn(state.providerList.byHost, hostId)
            ? (state.providerList.byHost[hostId] ?? null)
            : state.providerList.value;
        if (list === null) throw new Error("provider list unavailable");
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
      models: async () => {
        state.providerModels.calls += 1;
        if (state.providerModels.fails > 0) {
          state.providerModels.fails -= 1;
          throw new Error("provider catalog unavailable");
        }
        return {
          models: [{ model: "claude-opus-5-5", displayName: "Claude Opus 5.5" }],
        } as never;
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
      // Each repo project has a checkout on the server, `<root>/git/<name>`, unless `projectSources` says otherwise.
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
      update: async ({ projectId, name }: { projectId: string; name?: string }) => {
        for (const project of state.createdProjects.values()) {
          if (project.id === projectId && name !== undefined) project.name = name;
        }
        return { id: projectId } as never;
      },
      delete: async ({ projectId }: { projectId: string }) => {
        if (state.sdkFailing.has("projects.delete")) throw new Error("projects.delete timed out");
        for (const [path, project] of state.createdProjects) {
          if (project.id === projectId) state.createdProjects.delete(path);
        }
        // As bb does: a project's threads go with it.
        for (const [id, thread] of state.threads) {
          if (thread.projectId === projectId) {
            state.threads.delete(id);
            state.queued.delete(id);
          }
        }
        state.projectFolders.delete(projectId);
        state.deletedProjects.push(projectId);
        return { ok: true } as never;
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
                    throw Object.assign(new Error(`HTTP 404: source ${sourceId} not found`), {
                      status: 404,
                    });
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
                  // bb's two 409s: a listed path, and a source at its folder limit.
                  if (mine.some((folder) => folder.path === path)) {
                    throw Object.assign(new Error(`HTTP 409: Folder ${path} is already listed`), {
                      status: 409,
                      code: "project_source_folder_conflict",
                    });
                  }
                  if (mine.length >= state.folderLimit) {
                    throw Object.assign(
                      new Error(
                        `HTTP 409: A project checkout can have at most ${state.folderLimit} folders`,
                      ),
                      { status: 409, code: "invalid_request" },
                    );
                  }
                  // Its own counter: thread and task ids other tests pin must not shift.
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
            Object.assign(new Error("HTTP 409: Host is not connected"), {
              code: "host_unavailable",
              status: 409,
            })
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
      // As bb does: the project already at a path is returned, not made again.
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

/** A first message sent to a thread that ran nothing: its turn starts, and in the fake ends at once. */
function startTurn(state: FakeHostState, threadId: string) {
  const thread = state.threads.get(threadId);
  if (thread?.status === "pending") thread.status = "idle";
}

/** A Captain project's sources: any `projectSources` adds first, then its main folder on the machine it was made on. */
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

/** A repo project's sources with paths: `projectSources` when set, else one checkout on the server. */
function repoSources(state: FakeHostState, projectId: string, name: string) {
  const listed = state.projectSources.get(projectId);
  if (listed !== undefined) {
    return listed.map((source) =>
      Object.assign(
        { id: `src_${projectId}_${source.hostId}`, path: join(state.root, "git", name) },
        source,
      ),
    );
  }
  return [
    {
      id: `src_${projectId}`,
      hostId: SERVER_HOST,
      path: join(state.root, "git", name),
      isDefault: true,
    },
  ];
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
      const number = state.nextSerial();
      const thread = makeFakeSpawnedThread(args, isCrew, number, state.now(), withListFields);
      state.threads.set(thread.id, thread);
      if (args.pluginMetadata !== undefined) {
        const ownerPlugin = args.originPluginId ?? "captain";
        state.metadata.set(
          `${thread.id} ${ownerPlugin}`,
          structuredClone(args.pluginMetadata as Record<string, unknown>),
        );
      }
      if (isCrew) await state.spawn.onSpawn?.(thread.id);
      if (args.sendAt !== undefined) {
        const waitingOn: { kind: string; pluginId?: string; reason?: string } =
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
      delete: async ({
        threadId,
        queuedMessageId,
      }: {
        threadId: string;
        queuedMessageId: string;
      }) => {
        if (state.sdkFailing.has("queuedMessages.delete")) {
          throw new Error("queued message is claimed");
        }
        state.queued.set(
          threadId,
          (state.queued.get(threadId) ?? []).filter((entry) => entry.id !== queuedMessageId),
        );
        return { ok: true } as never;
      },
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
        startTurn(state, threadId);
        return { ok: true, delivery: "sent" } as never;
      },
    },
    get: async ({ threadId, signal }: { threadId: string; signal?: AbortSignal }) => {
      // A held read ends when its signal aborts, as bb's request does.
      if (state.threadHolds.get !== null && signal !== undefined) {
        await Promise.race([
          state.threadHolds.get,
          new Promise<never>((_, reject) => {
            signal.throwIfAborted();
            signal.addEventListener("abort", () => reject(signal.reason as Error), {
              once: true,
            });
          }),
        ]);
      } else await state.threadHolds.get;
      if (state.threadFaults.get !== null) throw state.threadFaults.get;
      const thread = state.threads.get(threadId);
      // As bb answers a thread it no longer has: HTTP 404.
      if (thread === undefined)
        throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
      return thread as never;
    },
    send: async (args: Parameters<BbPluginApi["sdk"]["threads"]["send"]>[0]) => {
      // Held before the write, as a slow bb is: the message lands when released.
      await state.threadHolds.send;
      if (state.sendFails.has(args.threadId)) throw new Error(`thread ${args.threadId} is busy`);
      if (args.senderThreadId !== undefined && state.refusedSenders.has(args.senderThreadId)) {
        throw Object.assign(new Error("sender is not a valid parent"), {
          code: "parent_thread_invalid",
        });
      }
      if (state.threadFaults.send !== null) throw state.threadFaults.send;
      const target = state.threads.get(args.threadId);
      const catalogEntry =
        target === undefined
          ? undefined
          : state.providerCatalog.value?.find((entry) => entry.id === target.providerId);
      if (catalogEntry !== undefined && (!catalogEntry.enabled || !catalogEntry.pluginEnabled)) {
        throw Object.assign(
          new Error(
            `HTTP 409: Provider "${target?.providerId}" is disabled. Enable it in Settings → Providers to start a new turn.`,
          ),
          { status: 409 },
        );
      }
      const [part] = args.input;
      const text = part !== undefined && part.type === "text" ? part.text : "";
      const held = await dispatchThroughHook(state, target, text);
      if (held !== null) return held as never;
      if (state.queueSends.has(args.threadId)) {
        const row: QueuedRow = {
          ...queuedRow(`qm_${state.nextSerial()}`, text, {
            kind: "plugin",
            pluginId: "concurrency-limit",
            reason: "at its cap",
          }),
          originPluginId: "captain",
        };
        state.queued.set(args.threadId, [...(state.queued.get(args.threadId) ?? []), row]);
        return { ok: true, delivery: "queued", queuedMessage: row } as never;
      }
      state.sent.push({
        threadId: args.threadId,
        text,
        mode: args.mode,
        senderThreadId: args.senderThreadId,
        ...(args.model === undefined ? {} : { model: args.model }),
      });
      startTurn(state, args.threadId);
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

type Decision = { action: string; message?: string; reason?: string; sendAt?: number };

/**
 * Captain's dispatch hook over one send from this plugin, as bb runs it: a
 * refusal throws, a wait queues the message behind the plugin and answers
 * `queued`. Null when it proceeds.
 */
async function dispatchThroughHook(
  state: FakeHostState,
  target: Thread | undefined,
  text: string,
): Promise<unknown> {
  const hook = state.dispatchHook.current?.() as ((context: unknown) => unknown) | null | undefined;
  if (hook == null || target === undefined) return null;
  const decision = (await hook({
    thread: target,
    parentThreadId: target.parentThreadId ?? null,
    input: { text, blocks: [] },
    originPluginId: "captain",
    queuedMessages: [],
  })) as Decision;
  if (decision.action === "reject") {
    throw Object.assign(new Error(decision.message ?? "rejected"), { status: 409 });
  }
  if (decision.action !== "wait") return null;
  const row: QueuedRow = {
    ...queuedRow(`qm_${state.nextSerial()}`, text, {
      kind: "plugin",
      pluginId: "captain",
      reason: decision.reason ?? "",
    }),
    originPluginId: "captain",
  };
  state.queued.set(target.id, [...(state.queued.get(target.id) ?? []), row]);
  return { ok: true, delivery: "queued", queuedMessage: row };
}

function createFakeThreadsInspectSdk(state: FakeHostState) {
  return {
    interactions: {
      list: async ({ threadId }: { threadId: string }) => {
        state.interactionReads.push(threadId);
        await state.interactionListHolds.get(threadId);
        // As bb does: the list holds pending interactions only; `get` reads any by id.
        return (state.interactions.get(threadId) ?? []).filter(
          (each) => (each as { status?: unknown }).status === "pending",
        ) as never;
      },
      /** One interaction by id, pending or resolved, from the thread's list. */
      get: async ({ threadId, interactionId }: { threadId: string; interactionId: string }) => {
        if (state.interactionGetHold.gate !== null) {
          state.interactionGetHold.waiting += 1;
          await state.interactionGetHold.gate;
          state.interactionGetHold.waiting -= 1;
        }
        const found = (state.interactions.get(threadId) ?? []).find(
          (each) => (each as { id?: unknown }).id === interactionId,
        );
        if (found === undefined) {
          throw Object.assign(new Error(`no interaction ${interactionId}`), { status: 404 });
        }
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
    list: async (
      args: { parentThreadId?: string; archived?: boolean; projectId?: string } = {},
    ) => {
      state.threadLists.push(args.parentThreadId ?? undefined);
      await state.threadHolds.list;
      if (state.threadFaults.list !== null) throw state.threadFaults.list;
      return [...state.threads.values()].filter(
        (thread) =>
          (args.parentThreadId === undefined || thread.parentThreadId === args.parentThreadId) &&
          (args.projectId === undefined || thread.projectId === args.projectId) &&
          (args.archived === undefined || (thread.archivedAt !== null) === args.archived),
      ) as never;
    },
    /** As bb deletes one thread by id; a thread it no longer has is a 404. */
    delete: async ({ threadId }: { threadId: string; childThreadsConfirmed: boolean }) => {
      if (state.sdkFailing.has("threads.delete")) throw new Error("threads.delete timed out");
      if (!state.threads.delete(threadId)) {
        throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
      }
      state.queued.delete(threadId);
      return { ok: true } as never;
    },
    update: async ({ threadId, ...patch }: { threadId: string } & Partial<Thread>) => {
      if (state.updateFails.has(threadId)) throw new Error(`update of ${threadId} failed`);
      const thread = state.threads.get(threadId);
      if (thread === undefined) throw new Error(`thread ${threadId} not found`);
      const next = { ...thread, ...patch } as Thread;
      state.threads.set(threadId, next);
      return next as never;
    },
    getPluginMetadata: async ({ threadId, pluginId }: { threadId: string; pluginId: string }) => {
      if (!state.threads.has(threadId))
        throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
      return structuredClone(state.metadata.get(`${threadId} ${pluginId}`) ?? {}) as never;
    },
    experimental_listPluginMetadata: async ({
      threadIds,
      pluginId,
    }: {
      threadIds: string[];
      pluginId: string;
    }) => {
      const rows = threadIds.flatMap((threadId) => {
        const entry = state.metadata.get(`${threadId} ${pluginId}`);
        return entry === undefined ? [] : [{ threadId, metadata: structuredClone(entry) }];
      });
      return { threads: rows } as never;
    },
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
      if (state.options.metadataDelayMs !== undefined)
        await new Promise((resolve) => setTimeout(resolve, state.options.metadataDelayMs));
      if (!state.threads.has(threadId))
        throw Object.assign(new Error(`thread ${threadId} not found`), { status: 404 });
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
        if (state.eventsHang.has(threadId)) {
          await new Promise((_, reject) => {
            signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
          });
        }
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
      if (state.timelineHold.gate !== null) {
        await waitForGate(state.timelineHold.gate, signal);
      }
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
  if (args.pluginId === "automations")
    return args.outputSchema.parse(await state.automations.call(args.method, input));
  if (args.pluginId === "scott-tasks")
    return args.outputSchema.parse(await runTasksRpc(state, args.method, input, args.signal));
  if (args.pluginId === "account-pool") {
    if (state.pool.status === null) throw new Error("plugin account-pool is not loaded");
    return args.outputSchema.parse({ accepting: true, ...state.pool.status });
  }
  if (args.pluginId === "provider-retry")
    return args.outputSchema.parse(state.retryDecisions.get(String(input["threadId"])) ?? null);
  if (args.pluginId === "push-notifications") {
    if (state.options.pushDown === true) throw new Error("plugin push-notifications is not loaded");
    state.pushes.push({ method: args.method, input });
    return args.outputSchema.parse(
      args.method === "notifications.send"
        ? { ok: true, channels: ["web"] }
        : { own: input["level"], ancestorCap: null },
    );
  }
  if (args.pluginId === "browser-automation" && args.method === "list") {
    return args.outputSchema.parse(state.browserSessions.get(String(input["threadId"])) ?? []);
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
    // Every fake thread's environment is one checkout, `/repo`, on the Mac.
    environments: {
      get: async () => ({ id: "env_mac", hostId: MAC_HOST, path: "/repo" }) as never,
    },
    files: {
      read: async ({ path }: { path: string }) =>
        ({ content: readFileSync(path, "utf8"), contentEncoding: "utf8" }) as never,
    },
    plugins: {
      callRpc: (args: {
        pluginId: string;
        method: string;
        input?: unknown;
        outputSchema: z.ZodType<unknown>;
        signal?: AbortSignal;
      }) => callFakePluginRpc(state, args),
    },
  };
}

function buildStartOptions(state: FakeHostState, options: FakeOptions): StartOptions {
  return {
    captainsDir: state.captainsDir,
    now: state.now,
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
    shipData: options.shipData ?? noopShipDataProvider(state.tasks.pullRequests),
  };
}

function addFakeThread(state: FakeHostState, overrides: Partial<Thread> & { id: string }): Thread {
  const { hasPendingInteraction, environmentIsWorktree, environmentBranchName, activity, ...rest } =
    overrides;
  const thread = withListFields(makeThreadResponse(rest), {
    ...(hasPendingInteraction === undefined ? {} : { hasPendingInteraction }),
    ...(environmentIsWorktree === undefined ? {} : { environmentIsWorktree }),
    ...(environmentBranchName === undefined ? {} : { environmentBranchName }),
    ...(activity === undefined ? {} : { activity }),
  });
  state.threads.set(thread.id, thread);
  return thread;
}

function updateFakeThread(state: FakeHostState, threadId: string, patch: Partial<Thread>): Thread {
  const thread = state.threads.get(threadId);
  if (thread === undefined) throw new Error(`no thread ${threadId}`);
  const next = { ...thread, ...patch };
  state.threads.set(threadId, next);
  return next;
}

function addFakeReport(
  state: FakeHostState,
  taskKey: string,
  threadId: string,
  body = "Final: done",
): FakeComment {
  const task = state.tasks.tasks.find((entry) => entry.key === taskKey);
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
}

export async function captainHost(options: FakeOptions = {}) {
  const root = mkdtempSync(join(tmpdir(), "captain-test-"));
  // Registered before anything can throw; `dispose` is bound once the fake host exists.
  const entry: (typeof built)[number] = { root, dispose: async () => undefined };
  built.push(entry);
  const state = createFakeHostState(options, root);
  const host = createFakePluginHost({
    pluginId: "captain",
    dataDir: root,
    agentSkillIds: manifestSkillIds(),
    sdk: createFakeSdk(state) as never,
  });
  /** The host a reload made current, whose `bb.log` the reloaded plugin writes to. */
  let current = host;
  state.dispatchHook.current = () =>
    (current.harness.registrations as unknown as { hooks: Record<string, unknown> }).hooks[
      "message.dispatch"
    ] ?? null;
  // Bound before startup, so a start that throws still has its fake host disposed.
  entry.dispose = () => current.harness.lifecycle.dispose();
  const startOptions = buildStartOptions(state, options);
  let server = await start(host.bb, startOptions);
  state.serverRef.current = server;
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
      state.serverRef.current = server;
      await server.ready;
      await server.audienceReady;
      await server.defaultsReady;
    });
  }

  return {
    ...host,
    get server() {
      return server;
    },
    reload,
    tasks: state.tasks,
    spawn: state.spawn,
    pushes: state.pushes,
    sent: state.sent,
    sendFails: state.sendFails,
    refusedSenders: state.refusedSenders,
    threadFaults: state.threadFaults,
    permissionModes: state.permissionModes,
    interactions: state.interactions,
    pool: state.pool,
    retryDecisions: state.retryDecisions,
    events: state.events,
    eventsFail: state.eventsFail,
    eventsHang: state.eventsHang,
    timelines: state.timelines,
    timelineCalls: state.timelineCalls,
    timelineHold: state.timelineHold,
    archiveFails: state.archiveFails,
    goneSources: state.goneSources,
    queueSends: state.queueSends,
    /** Ask Captain's `message.dispatch` hook about one send from this plugin, as bb does. */
    dispatch: (threadId: string, text = "hello") =>
      dispatchThroughHook(state, state.threads.get(threadId), text),
    threads: state.threads,
    threadLists: state.threadLists,
    providerModels: state.providerModels,
    providerList: state.providerList,
    providerCatalog: state.providerCatalog,
    providerStates: state.providerStates,
    projectSources: state.projectSources,
    /** Projects `projects.create` made, by main folder. */
    createdProjects: state.createdProjects,
    /** Each project's extra folders, by project id. */
    projectFolders: state.projectFolders,
    deletedProjects: state.deletedProjects,
    /** How many folders one project source takes before bb refuses another (bb's is 64). */
    setFolderLimit: (limit: number) => {
      state.folderLimit = limit;
    },
    /** Threads whose `threads.update` rejects. */
    updateFails: state.updateFails,
    projectKinds: state.projectKinds,
    projectBranches: state.projectBranches,
    connectedHosts: state.connectedHosts,
    sdkFailing: state.sdkFailing,
    sdkReads: state.sdkReads,
    projectLists: state.projectLists,
    crewSnapshotHold: state.crewSnapshotHold,
    interactionReads: state.interactionReads,
    interactionGetHold: state.interactionGetHold,
    interactionListHolds: state.interactionListHolds,
    browserSessions: state.browserSessions,
    metadata: state.metadata,
    queued: state.queued,
    busy: state.busy,
    threadHolds: state.threadHolds,
    automations: state.automations,
    /** The Captain's turn ends: its first queued message starts the next turn. */
    drainQueue(threadId: string) {
      const [, ...rest] = state.queued.get(threadId) ?? [];
      state.queued.set(threadId, rest);
    },
    released: state.released,
    /** Every `bb.log` line of the current plugin instance. */
    logs: () => current.harness.inspection.logEntries,
    /** RPC tags the current plugin instance invalidated, the reloaded one's after `reload`. */
    rpcInvalidations: () => current.harness.inspection.experimental_rpcInvalidations,
    /** Call an RPC on the current plugin instance, the reloaded one after `reload`. */
    callRpc: (method: string, input: unknown) => current.harness.behavior.callRpc(method, input),
    /** Run a CLI command on the current plugin instance, the reloaded one after `reload`. */
    runCli: (argv: string[], options: { threadId?: string } = {}) =>
      current.harness.behavior.runCli(argv, options),
    /** Add a thread to the fake bb, such as a crew child of a Captain. */
    addThread: (overrides: Partial<Thread> & { id: string }) => addFakeThread(state, overrides),
    /** Patch a thread in the fake bb, such as its status. */
    updateThread: (threadId: string, patch: Partial<Thread>) =>
      updateFakeThread(state, threadId, patch),
    /** Add a task to the fake Tasks, in a project by its key prefix. */
    addTask: (key: string, overrides?: Partial<Omit<FakeTask, "key">>) =>
      addFakeTask(state, key, overrides),
    attach: (taskId: string, threadId: string, presetName: string) =>
      attachTaskThread(state, taskId, threadId, presetName),
    /** A crew thread's notifying comment: its report. */
    report: (taskKey: string, threadId: string, body?: string) =>
      addFakeReport(state, taskKey, threadId, body),
    now: state.now,
    setNow: state.setNow,
    storageRoot: state.storageRoot,
    captainsDir: state.captainsDir,
    root: state.root,
  };
}

export type CaptainHost = Awaited<ReturnType<typeof captainHost>>;

function listFakeTasks<
  P extends { id: string; prefix: string },
  T extends {
    id: string;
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
  const taskIds = input["taskIds"] as string[] | undefined;
  // Tasks' contract caps `taskIds` at its page limit.
  if (taskIds !== undefined && taskIds.length > 500) throw new Error("taskIds: too many ids");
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
    .filter((task) => taskIds === undefined || taskIds.includes(task.id))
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
  wrap: (thread: ReturnType<typeof makeThreadResponse>, extra?: Partial<Thread>) => Thread,
): Thread {
  const isWorktree =
    args.environment.type === "host" && args.environment.workspace.type === "managed-worktree";
  const slug = (args.title ?? "task").split(" · ")[0]?.toLowerCase() || "task";
  const base = makeThreadResponse({
    id: isCrew ? `thr_crew${number}` : `thr_captain${number}`,
    projectId: args.projectId,
    providerId: args.providerId ?? "claude-code",
    title: args.title ?? null,
    // As bb does: a thread whose first message is held has run nothing yet.
    status: isCrew ? "starting" : args.sendAt === undefined ? "idle" : "pending",
    parentThreadId: args.parentThreadId ?? null,
    parentNotifications: args.parentNotifications ?? "auto",
    originPluginId: args.originPluginId ?? null,
    // bb gives every spawned thread an environment; its files are on that machine.
    environmentId: "env_mac",
    createdAt: clock,
    updatedAt: clock,
  });
  return wrap(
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
