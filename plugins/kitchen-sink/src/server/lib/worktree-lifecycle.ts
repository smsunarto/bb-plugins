import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isAsyncWorktreeCreate, type ProjectScript } from "../../shared/thread-details.ts";
import { readResolvedProjectScripts } from "./project-scripts.ts";
import { clearT3JsonCache } from "./t3-json.ts";
import {
  createWorktreeLifecycleStore,
  normalizeWorktreePath,
  type LifecycleHookKind,
  type WorktreeLifecycleStore,
} from "./worktree-lifecycle-store.ts";

const DEFAULT_SDK_TIMEOUT_MS = 5_000;
const DEFAULT_SCRIPT_TIMEOUT_MS = 60_000;
const DEFAULT_PROVISION_WAIT_MS = 30_000;
const DEFAULT_POLL_INTERVAL_MS = 250;
const DEFAULT_PROVISION_POLL_MS = 500;
const DEFAULT_PENDING_THREAD_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_SETTLE_QUEUE = 64;

export interface WorktreeLifecycleOptions {
  sdkTimeoutMs?: number;
  scriptTimeoutMs?: number;
  provisionWaitMs?: number;
  pollIntervalMs?: number;
  provisionPollMs?: number;
  maxSettleQueue?: number;
  store?: WorktreeLifecycleStore;
}

export interface ThreadRef {
  id: string;
  projectId: string;
  environmentId: string | null;
}

export interface WorktreeLifecycleController {
  handleThreadCreated(thread: ThreadRef): Promise<void>;
  handleThreadActive(thread: ThreadRef): Promise<void>;
  handleThreadSettled(thread: ThreadRef): Promise<void>;
  waitForIdle(): Promise<void>;
  dispose(): void;
}

interface ResolvedWorktree {
  environmentId: string;
  hostId: string;
  path: string;
}

type ResolveWorktreeResult =
  | { kind: "worktree"; worktree: ResolvedWorktree }
  | { kind: "provisioning" }
  | { kind: "none" };

interface LifecycleConfig {
  bb: BbPluginApi;
  store: WorktreeLifecycleStore;
  signal: AbortSignal;
  sdkTimeoutMs: number;
  scriptTimeoutMs: number;
  provisionWaitMs: number;
  pollIntervalMs: number;
  provisionPollMs: number;
}

function safeSdk(bb: BbPluginApi): BbPluginApi["sdk"] | null {
  try {
    return bb.sdk ?? null;
  } catch {
    return null;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function combineSignals(parent: AbortSignal, timeoutMs: number): AbortSignal {
  return AbortSignal.any([parent, AbortSignal.timeout(timeoutMs)]);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Bounded, strictly sequential (concurrency = 1) server-wide queue for `runOnSettle` hooks.
 * Drops gracefully when full and drains cleanly on abort/dispose.
 */
class SequentialTaskQueue {
  private readonly maxPending: number;
  private readonly items: Array<() => Promise<void>> = [];
  private running = false;
  private idleWaiters: Array<() => void> = [];

  constructor(maxPending: number) {
    this.maxPending = Math.max(1, maxPending);
  }

  enqueue(task: () => Promise<void>): boolean {
    if (this.items.length >= this.maxPending) return false;
    this.items.push(task);
    if (!this.running) void this.drain();
    return true;
  }

  clear(): void {
    this.items.length = 0;
  }

  waitForIdle(): Promise<void> {
    if (!this.running && this.items.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.items.length > 0) {
        const next = this.items.shift();
        if (!next) continue;
        try {
          // Intentionally sequential: runOnSettle executes strictly one task at a time server-wide.
          // react-doctor-disable-next-line react-doctor/async-await-in-loop
          await next();
        } catch {
          // Each task logs its own errors; never break the queue loop.
        }
      }
    } finally {
      this.running = false;
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}

async function isMainProjectSource(
  cfg: LifecycleConfig,
  projectId: string,
  hostId: string,
  normalizedPath: string,
): Promise<boolean> {
  const sdk = safeSdk(cfg.bb);
  if (!sdk?.projects?.get) return false;
  try {
    const project = await sdk.projects.get({
      projectId,
      signal: combineSignals(cfg.signal, cfg.sdkTimeoutMs),
    });
    return project.sources.some(
      (source) => source.hostId === hostId && normalizeWorktreePath(source.path) === normalizedPath,
    );
  } catch (error) {
    cfg.bb.log.debug(
      `[worktree-lifecycle] project source guard check skipped for ${projectId}: ${errorMessage(error)}`,
    );
    return false;
  }
}

function isUsableWorktreePath(rawPath: string | null): string | null {
  if (!rawPath) return null;
  const normalized = normalizeWorktreePath(rawPath);
  if (!normalized || normalized === "/" || normalized === "\\") return null;
  return normalized;
}

type PolledEnvironment =
  | { kind: "ready"; env: Awaited<ReturnType<BbPluginApi["sdk"]["environments"]["get"]>> }
  | { kind: "provisioning" }
  | { kind: "none" };

async function pollEnvironmentUntilReady(
  cfg: LifecycleConfig,
  sdk: BbPluginApi["sdk"],
  environmentId: string,
  waitForProvisioning: boolean,
): Promise<PolledEnvironment> {
  const deadline = Date.now() + cfg.provisionWaitMs;
  while (!cfg.signal.aborted) {
    let env;
    try {
      env = await sdk.environments.get({
        environmentId,
        signal: combineSignals(cfg.signal, cfg.sdkTimeoutMs),
      });
    } catch (error) {
      cfg.bb.log.debug(
        `[worktree-lifecycle] environment ${environmentId} lookup failed: ${errorMessage(error)}`,
      );
      return { kind: "none" };
    }
    if (env.status === "destroyed" || env.status === "error") return { kind: "none" };
    if (env.status !== "creating" && env.status !== "provisioning") return { kind: "ready", env };
    if (!waitForProvisioning || Date.now() >= deadline) return { kind: "provisioning" };
    const slept = await abortableSleep(cfg.provisionPollMs, cfg.signal);
    if (!slept) return { kind: "none" };
  }
  return { kind: "none" };
}

async function resolveWorktreeEnvironment(
  cfg: LifecycleConfig,
  environmentId: string | null,
  options: { waitForProvisioning: boolean; verifyNotMainSourceForProjectId?: string },
): Promise<ResolveWorktreeResult> {
  const sdk = safeSdk(cfg.bb);
  if (!environmentId || cfg.signal.aborted || !sdk?.environments?.get) return { kind: "none" };

  const polled = await pollEnvironmentUntilReady(
    cfg,
    sdk,
    environmentId,
    options.waitForProvisioning,
  );
  if (polled.kind !== "ready") return polled;

  const { env } = polled;
  const normalizedPath = isUsableWorktreePath(env.path);
  if (!env.isWorktree || !normalizedPath || env.workspaceProvisionType === "personal") {
    return { kind: "none" };
  }

  if (options.verifyNotMainSourceForProjectId) {
    const isMain = await isMainProjectSource(
      cfg,
      options.verifyNotMainSourceForProjectId,
      env.hostId,
      normalizedPath,
    );
    if (isMain) {
      cfg.bb.log.warn(
        `[worktree-lifecycle] refusing runOnSettle on main checkout path ${normalizedPath} for project ${options.verifyNotMainSourceForProjectId}`,
      );
      return { kind: "none" };
    }
  }

  return {
    kind: "worktree",
    worktree: { environmentId: env.id, hostId: env.hostId, path: normalizedPath },
  };
}

interface TerminalExitOutcome {
  exited: boolean;
  exitCode: number | null;
  timedOut: boolean;
}

async function waitForTerminalExit(
  cfg: LifecycleConfig,
  terminalId: string,
): Promise<TerminalExitOutcome> {
  const sdk = safeSdk(cfg.bb);
  if (!sdk?.terminals?.get) return { exited: false, exitCode: null, timedOut: false };

  const deadline = Date.now() + cfg.scriptTimeoutMs;
  while (!cfg.signal.aborted) {
    try {
      const session = await sdk.terminals.get({
        terminalId,
        signal: combineSignals(cfg.signal, cfg.sdkTimeoutMs),
      });
      if (session.status === "exited" || session.status === "disconnected") {
        return { exited: true, exitCode: session.exitCode, timedOut: false };
      }
    } catch {
      return { exited: true, exitCode: null, timedOut: false };
    }
    if (Date.now() >= deadline) return { exited: false, exitCode: null, timedOut: true };
    const slept = await abortableSleep(cfg.pollIntervalMs, cfg.signal);
    if (!slept) return { exited: false, exitCode: null, timedOut: false };
  }
  return { exited: false, exitCode: null, timedOut: false };
}

function recordTerminalOutcome(
  cfg: LifecycleConfig,
  args: {
    hookKind: LifecycleHookKind;
    worktree: ResolvedWorktree;
    script: ProjectScript;
    terminalId: string;
    outcome: TerminalExitOutcome;
  },
): void {
  const label = args.hookKind === "worktree_create" ? "sync create hook" : "settle hook";
  if (args.outcome.timedOut) {
    cfg.bb.log.warn(
      `[worktree-lifecycle] ${label} "${args.script.name}" timed out after ${cfg.scriptTimeoutMs}ms in ${args.worktree.path}`,
    );
    cfg.store.updateRun({
      hostId: args.worktree.hostId,
      worktreePath: args.worktree.path,
      hookKind: args.hookKind,
      scriptId: args.script.id,
      status: "failed",
      terminalId: args.terminalId,
      error: `Timed out after ${cfg.scriptTimeoutMs}ms`,
    });
    return;
  }

  if (args.outcome.exitCode !== null && args.outcome.exitCode !== 0) {
    cfg.bb.log.warn(
      `[worktree-lifecycle] ${label} "${args.script.name}" exited with code ${args.outcome.exitCode} in ${args.worktree.path}`,
    );
    cfg.store.updateRun({
      hostId: args.worktree.hostId,
      worktreePath: args.worktree.path,
      hookKind: args.hookKind,
      scriptId: args.script.id,
      status: "failed",
      terminalId: args.terminalId,
      error: `Exited with code ${args.outcome.exitCode}`,
    });
    return;
  }

  cfg.bb.log.info(
    `[worktree-lifecycle] ${label} "${args.script.name}" completed in ${args.worktree.path}`,
  );
  cfg.store.updateRun({
    hostId: args.worktree.hostId,
    worktreePath: args.worktree.path,
    hookKind: args.hookKind,
    scriptId: args.script.id,
    status: "completed",
    terminalId: args.terminalId,
  });
}

async function runSingleCreateHook(
  cfg: LifecycleConfig,
  thread: { id: string; projectId: string },
  worktree: ResolvedWorktree,
  script: ProjectScript,
): Promise<void> {
  const sdk = safeSdk(cfg.bb);
  if (!sdk?.terminals?.create) return;

  const claimed = cfg.store.claimRun({
    hostId: worktree.hostId,
    worktreePath: worktree.path,
    hookKind: "worktree_create",
    scriptId: script.id,
    threadId: thread.id,
  });
  if (!claimed) {
    cfg.bb.log.debug(
      `[worktree-lifecycle] skipping already-executed create hook "${script.name}" (${script.id}) for ${worktree.path}`,
    );
    return;
  }

  const runAsync = isAsyncWorktreeCreate(script);
  cfg.bb.log.info(
    `[worktree-lifecycle] running create hook "${script.name}" (${runAsync ? "async" : "sync"}) in ${worktree.path} for thread ${thread.id}`,
  );

  let terminalId: string;
  try {
    const terminal = await sdk.terminals.create({
      scope: { kind: "thread", threadId: thread.id },
      cols: 120,
      rows: 32,
      title: script.name,
      start: { mode: "command", command: script.command },
    });
    terminalId = terminal.id;
    cfg.store.recordTerminal({
      terminalId,
      threadId: thread.id,
      scriptId: script.id,
      stopOnSettle: script.stopOnSettle === true,
    });
    cfg.store.updateRun({
      hostId: worktree.hostId,
      worktreePath: worktree.path,
      hookKind: "worktree_create",
      scriptId: script.id,
      status: runAsync ? "completed" : "started",
      terminalId,
    });
  } catch (error) {
    const message = errorMessage(error);
    cfg.bb.log.warn(
      `[worktree-lifecycle] create hook "${script.name}" failed to start in ${worktree.path}: ${message}`,
    );
    cfg.store.updateRun({
      hostId: worktree.hostId,
      worktreePath: worktree.path,
      hookKind: "worktree_create",
      scriptId: script.id,
      status: "failed",
      error: message,
    });
    return;
  }

  if (runAsync) return;
  const outcome = await waitForTerminalExit(cfg, terminalId);
  if (cfg.signal.aborted) return;
  if (outcome.timedOut) {
    await sdk.terminals.close({ terminalId, mode: "force" }).catch(() => undefined);
  }
  recordTerminalOutcome(cfg, {
    hookKind: "worktree_create",
    worktree,
    script,
    terminalId,
    outcome,
  });
}

async function runWorktreeCreateScripts(
  cfg: LifecycleConfig,
  thread: { id: string; projectId: string },
  worktree: ResolvedWorktree,
): Promise<void> {
  if (cfg.signal.aborted) return;
  const scripts = await readResolvedProjectScripts(cfg.bb, thread.projectId, {
    checkout: { hostId: worktree.hostId, rootPath: worktree.path },
    timeoutMs: cfg.sdkTimeoutMs,
    bypassCache: true,
  });
  for (const script of scripts) {
    if (cfg.signal.aborted) return;
    if (script.runOnWorktreeCreate !== true) continue;
    await runSingleCreateHook(cfg, thread, worktree, script);
  }
}

async function stopSettleTerminals(
  cfg: LifecycleConfig,
  threadId: string,
  scripts: readonly ProjectScript[],
): Promise<void> {
  const sdk = safeSdk(cfg.bb);
  const terminalIds = new Set(cfg.store.listStopOnSettleTerminals(threadId));
  const stopNames = new Set(
    scripts
      .filter((script) => script.stopOnSettle === true)
      .map((script) => script.name.trim().toLowerCase()),
  );

  if (sdk?.terminals?.list && stopNames.size > 0) {
    try {
      const listed = await sdk.terminals.list({
        scope: { kind: "thread", threadId },
        signal: combineSignals(cfg.signal, cfg.sdkTimeoutMs),
      });
      for (const session of listed.sessions) {
        if (session.status !== "running" && session.status !== "starting") continue;
        if (stopNames.has(session.title.trim().toLowerCase())) terminalIds.add(session.id);
      }
    } catch (error) {
      cfg.bb.log.debug(
        `[worktree-lifecycle] terminal list skipped while settling ${threadId}: ${errorMessage(error)}`,
      );
    }
  }

  if (sdk?.terminals?.close && terminalIds.size > 0) {
    cfg.bb.log.info(
      `[worktree-lifecycle] stopping ${terminalIds.size} stopOnSettle terminal(s) for thread ${threadId}`,
    );
    await Promise.all(
      [...terminalIds].map((terminalId) =>
        sdk.terminals.close({ terminalId, mode: "force" }).catch((error) => {
          cfg.bb.log.debug(
            `[worktree-lifecycle] close terminal ${terminalId} ignored: ${errorMessage(error)}`,
          );
        }),
      ),
    );
  }

  cfg.store.clearThreadTerminals(threadId);
}

async function launchSettleTerminal(
  sdk: BbPluginApi["sdk"],
  worktree: ResolvedWorktree,
  script: ProjectScript,
): Promise<{ id: string }> {
  try {
    return await sdk.terminals.create({
      scope: { kind: "environment", environmentId: worktree.environmentId },
      cols: 120,
      rows: 32,
      title: `Settle: ${script.name}`,
      start: { mode: "command", command: script.command },
    });
  } catch {
    // An archiving thread's environment may already be retiring; fall back to host_path.
    return await sdk.terminals.create({
      scope: { kind: "host_path", hostId: worktree.hostId, cwd: worktree.path },
      cols: 120,
      rows: 32,
      title: `Settle: ${script.name}`,
      start: { mode: "command", command: script.command },
    });
  }
}

async function runSingleSettleHook(
  cfg: LifecycleConfig,
  threadId: string,
  worktree: ResolvedWorktree,
  script: ProjectScript,
): Promise<void> {
  const sdk = safeSdk(cfg.bb);
  if (!sdk?.terminals?.create) return;

  const claimed = cfg.store.claimRun({
    hostId: worktree.hostId,
    worktreePath: worktree.path,
    hookKind: "settle",
    scriptId: script.id,
    threadId,
  });
  if (!claimed) {
    cfg.bb.log.debug(
      `[worktree-lifecycle] skipping already-executed settle hook "${script.name}" (${script.id}) for ${worktree.path}`,
    );
    return;
  }

  cfg.bb.log.info(
    `[worktree-lifecycle] running settle hook "${script.name}" in worktree ${worktree.path} for thread ${threadId}`,
  );

  let terminalId: string;
  try {
    const terminal = await launchSettleTerminal(sdk, worktree, script);
    terminalId = terminal.id;
    cfg.store.updateRun({
      hostId: worktree.hostId,
      worktreePath: worktree.path,
      hookKind: "settle",
      scriptId: script.id,
      status: "started",
      terminalId,
    });
  } catch (error) {
    const message = errorMessage(error);
    cfg.bb.log.warn(
      `[worktree-lifecycle] settle hook "${script.name}" failed to start in ${worktree.path}: ${message}`,
    );
    cfg.store.updateRun({
      hostId: worktree.hostId,
      worktreePath: worktree.path,
      hookKind: "settle",
      scriptId: script.id,
      status: "failed",
      error: message,
    });
    return;
  }

  const outcome = await waitForTerminalExit(cfg, terminalId);
  await sdk.terminals.close({ terminalId, mode: "force" }).catch(() => undefined);
  if (cfg.signal.aborted) return;
  recordTerminalOutcome(cfg, { hookKind: "settle", worktree, script, terminalId, outcome });
}

async function runWorktreeSettleScripts(
  cfg: LifecycleConfig,
  threadId: string,
  worktree: ResolvedWorktree,
  scripts: readonly ProjectScript[],
): Promise<void> {
  for (const script of scripts) {
    if (cfg.signal.aborted) return;
    if (script.runOnSettle !== true) continue;
    await runSingleSettleHook(cfg, threadId, worktree, script);
  }
}

function buildConfig(
  bb: BbPluginApi,
  signal: AbortSignal,
  options: WorktreeLifecycleOptions,
): LifecycleConfig {
  return {
    bb,
    store: options.store ?? createWorktreeLifecycleStore(bb),
    signal,
    sdkTimeoutMs: options.sdkTimeoutMs ?? DEFAULT_SDK_TIMEOUT_MS,
    scriptTimeoutMs: options.scriptTimeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS,
    provisionWaitMs: options.provisionWaitMs ?? DEFAULT_PROVISION_WAIT_MS,
    pollIntervalMs: options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    provisionPollMs: options.provisionPollMs ?? DEFAULT_PROVISION_POLL_MS,
  };
}

function pruneExpiredThreads(map: Map<string, number>): void {
  const now = Date.now();
  for (const [threadId, expiresAt] of map) {
    if (expiresAt <= now) map.delete(threadId);
  }
}

export function createWorktreeLifecycle(
  bb: BbPluginApi,
  options: WorktreeLifecycleOptions = {},
): WorktreeLifecycleController {
  const controller = new AbortController();
  const cfg = buildConfig(bb, controller.signal, options);
  const maxSettleQueue = options.maxSettleQueue ?? DEFAULT_MAX_SETTLE_QUEUE;
  const settleQueue = new SequentialTaskQueue(maxSettleQueue);
  const activeWork = new Set<Promise<void>>();
  const pendingProvisioning = new Map<string, number>();

  const track = <T>(promise: Promise<T>): Promise<T> => {
    const wrapped = promise.then(
      () => undefined,
      () => undefined,
    );
    activeWork.add(wrapped);
    void wrapped.finally(() => activeWork.delete(wrapped));
    return promise;
  };

  const handleThreadCreated = async (thread: ThreadRef): Promise<void> => {
    if (cfg.signal.aborted) return;
    pruneExpiredThreads(pendingProvisioning);
    if (!thread.environmentId) {
      pendingProvisioning.set(thread.id, Date.now() + DEFAULT_PENDING_THREAD_TTL_MS);
      return;
    }
    const resolved = await resolveWorktreeEnvironment(cfg, thread.environmentId, {
      waitForProvisioning: true,
    });
    if (cfg.signal.aborted) return;
    if (resolved.kind === "provisioning") {
      pendingProvisioning.set(thread.id, Date.now() + DEFAULT_PENDING_THREAD_TTL_MS);
      return;
    }
    pendingProvisioning.delete(thread.id);
    if (resolved.kind === "worktree") {
      await runWorktreeCreateScripts(cfg, thread, resolved.worktree);
    }
  };

  const handleThreadActive = async (thread: ThreadRef): Promise<void> => {
    if (cfg.signal.aborted) return;
    pruneExpiredThreads(pendingProvisioning);
    if (!pendingProvisioning.has(thread.id) || !thread.environmentId) return;
    const resolved = await resolveWorktreeEnvironment(cfg, thread.environmentId, {
      waitForProvisioning: false,
    });
    if (cfg.signal.aborted || resolved.kind === "provisioning") return;
    pendingProvisioning.delete(thread.id);
    if (resolved.kind === "worktree") {
      await runWorktreeCreateScripts(cfg, thread, resolved.worktree);
    }
  };

  const handleThreadSettled = async (thread: ThreadRef): Promise<void> => {
    if (cfg.signal.aborted) return;
    pendingProvisioning.delete(thread.id);
    const resolved = await resolveWorktreeEnvironment(cfg, thread.environmentId, {
      waitForProvisioning: false,
      verifyNotMainSourceForProjectId: thread.projectId,
    });
    if (cfg.signal.aborted) return;
    const worktree = resolved.kind === "worktree" ? resolved.worktree : null;

    const scripts = await readResolvedProjectScripts(bb, thread.projectId, {
      ...(worktree
        ? { checkout: { hostId: worktree.hostId, rootPath: worktree.path } }
        : { environmentId: thread.environmentId ?? undefined }),
      timeoutMs: cfg.sdkTimeoutMs,
    });
    if (cfg.signal.aborted) return;

    await stopSettleTerminals(cfg, thread.id, scripts);
    if (cfg.signal.aborted || !worktree) return;
    if (!scripts.some((script) => script.runOnSettle === true)) return;

    const accepted = settleQueue.enqueue(() =>
      runWorktreeSettleScripts(cfg, thread.id, worktree, scripts),
    );
    if (!accepted) {
      bb.log.warn(
        `[worktree-lifecycle] settle queue full (max ${maxSettleQueue}); skipping runOnSettle for thread ${thread.id} (${worktree.path})`,
      );
    }
  };

  return {
    handleThreadCreated: (thread) => track(handleThreadCreated(thread)),
    handleThreadActive: (thread) => track(handleThreadActive(thread)),
    handleThreadSettled: (thread) => track(handleThreadSettled(thread)),
    async waitForIdle() {
      await Promise.all(activeWork);
      await settleQueue.waitForIdle();
    },
    dispose() {
      controller.abort();
      settleQueue.clear();
      pendingProvisioning.clear();
      clearT3JsonCache();
    },
  };
}

/**
 * Subscribe to thread lifecycle events (`thread.created`, `thread.active`,
 * `thread.archived`, `thread.deleted`) and dispose cleanly on plugin unload.
 */
export function registerWorktreeLifecycle(
  bb: BbPluginApi,
  options?: WorktreeLifecycleOptions,
): WorktreeLifecycleController {
  const lifecycle = createWorktreeLifecycle(bb, options);

  bb.events.on("thread.created", ({ thread }) => {
    void lifecycle.handleThreadCreated(thread);
  });
  bb.events.on("thread.active", ({ thread }) => {
    void lifecycle.handleThreadActive(thread);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    void lifecycle.handleThreadSettled(thread);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    void lifecycle.handleThreadSettled(thread);
  });

  bb.onDispose(() => {
    lifecycle.dispose();
  });

  return lifecycle;
}
