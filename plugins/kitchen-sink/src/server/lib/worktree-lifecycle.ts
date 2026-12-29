import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { isAsyncWorktreeCreate } from "../../shared/script-fields.ts";
import type { ProjectScript } from "../../shared/thread-details.ts";
import type { RecordScriptTerminalInput } from "../../shared/worktree-lifecycle.ts";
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
  recordScriptTerminal(
    input: RecordScriptTerminalInput,
  ): Promise<{ recorded: true; settled?: boolean }>;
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
  closing: Map<string, Promise<void>>;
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

async function isSeparateCheckout(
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
    const sources = project.sources.filter((source) => source.hostId === hostId);
    return (
      project.id === projectId &&
      sources.length > 0 &&
      sources.every(
        (source) => source.path && normalizeWorktreePath(source.path) !== normalizedPath,
      )
    );
  } catch (error) {
    cfg.bb.log.debug(
      `[worktree-lifecycle] project sources unavailable for ${projectId}: ${errorMessage(error)}`,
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
  options: { waitForProvisioning: boolean; projectId: string },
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

  if (env.id !== environmentId || (env.projectId && env.projectId !== options.projectId)) {
    return { kind: "none" };
  }
  if (!(await isSeparateCheckout(cfg, options.projectId, env.hostId, normalizedPath))) {
    cfg.bb.log.warn(
      `[worktree-lifecycle] cannot confirm a separate worktree at ${normalizedPath} for ${options.projectId}, skipping hooks`,
    );
    return { kind: "none" };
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

type CreateConfig = LifecycleConfig & { settled: AbortSignal };

async function runSingleCreateHook(
  cfg: CreateConfig,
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
      scope: { kind: "thread", threadId: thread.id, environmentId: worktree.environmentId },
      cols: 120,
      rows: 32,
      title: script.name,
      start: { mode: "command", command: script.command },
    });
    terminalId = terminal.id;
    if (script.stopOnSettle) {
      cfg.store.recordTerminal({
        terminalId,
        threadId: thread.id,
        scriptId: script.id,
        stopOnSettle: true,
      });
    }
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

  // Terminal creation has no abort signal. Settlement may have already
  // drained the stored ids before this call returned its id.
  if (cfg.settled.aborted && script.stopOnSettle) {
    await stopTerminal(cfg, thread.id, terminalId);
  }
  if (runAsync || cfg.signal.aborted) return;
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
  cfg: CreateConfig,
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

function stopTerminal(cfg: LifecycleConfig, threadId: string, terminalId: string): Promise<void> {
  const pending = cfg.closing.get(terminalId);
  if (pending) return pending;
  const sdk = safeSdk(cfg.bb);
  if (!sdk?.terminals?.close) return Promise.resolve();

  const close = async () => {
    try {
      await sdk.terminals.close({ terminalId, mode: "force" });
      cfg.store.forgetTerminal(threadId, terminalId);
    } catch (error) {
      // Keep the exact id for a later archive or deletion notification.
      cfg.bb.log.warn(
        `[worktree-lifecycle] could not close terminal ${terminalId}: ${errorMessage(error)}`,
      );
    }
  };
  const task = close().finally(() => cfg.closing.delete(terminalId));
  cfg.closing.set(terminalId, task);
  return task;
}

async function stopSettleTerminals(cfg: LifecycleConfig, threadId: string): Promise<void> {
  // A title is editable and may also belong to an independent terminal.
  // Only the saved ids identify launches whose owners requested cleanup.
  cfg.store.forgetUnmanagedTerminals(threadId);
  const ids = cfg.store.listStopOnSettleTerminals(threadId);
  await Promise.all(ids.map((id) => stopTerminal(cfg, threadId, id)));
}

async function recordScriptTerminal(cfg: LifecycleConfig, input: RecordScriptTerminalInput) {
  const { terminalId, threadId } = input;
  const { sdk } = cfg.bb;
  const signal = combineSignals(cfg.signal, cfg.sdkTimeoutMs);
  const session = await sdk.terminals.get({ terminalId, signal });
  if (session.id !== terminalId || session.threadId !== threadId) {
    throw new Error("This terminal does not belong to the selected thread.");
  }
  cfg.store.recordTerminal(input);
  if (!input.stopOnSettle) return { recorded: true as const };
  // A manual launch happens in the client. Register before reading the thread:
  // either this read observes settlement or its event sees the saved id.
  const thread = await sdk.threads.get({ threadId, signal });
  if (thread.archivedAt != null || thread.deletedAt != null) {
    await stopTerminal(cfg, threadId, terminalId);
    return { recorded: true as const, settled: true };
  }
  return { recorded: true as const };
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
    closing: new Map(),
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

  const starts = new Map<string, AbortController>();

  const start = async (thread: ThreadRef, created: boolean): Promise<void> => {
    if (cfg.signal.aborted || starts.has(thread.id)) return;
    pruneExpiredThreads(pendingProvisioning);
    if (!created && !pendingProvisioning.has(thread.id)) return;
    if (!thread.environmentId) {
      if (created) pendingProvisioning.set(thread.id, Date.now() + DEFAULT_PENDING_THREAD_TTL_MS);
      return;
    }

    const settled = new AbortController();
    starts.set(thread.id, settled);
    const launch = {
      ...cfg,
      settled: settled.signal,
      signal: AbortSignal.any([cfg.signal, settled.signal]),
    };
    try {
      const resolved = await resolveWorktreeEnvironment(launch, thread.environmentId, {
        waitForProvisioning: created,
        projectId: thread.projectId,
      });
      if (launch.signal.aborted) return;
      if (resolved.kind === "provisioning") {
        if (created) pendingProvisioning.set(thread.id, Date.now() + DEFAULT_PENDING_THREAD_TTL_MS);
        return;
      }
      pendingProvisioning.delete(thread.id);
      if (resolved.kind === "worktree") {
        await runWorktreeCreateScripts(launch, thread, resolved.worktree);
      }
    } finally {
      starts.delete(thread.id);
    }
  };

  const handleThreadSettled = async (thread: ThreadRef): Promise<void> => {
    if (cfg.signal.aborted) return;
    starts.get(thread.id)?.abort();
    pendingProvisioning.delete(thread.id);
    // Terminal ownership survives unavailable project and checkout metadata.
    await stopSettleTerminals(cfg, thread.id);
    const resolved = await resolveWorktreeEnvironment(cfg, thread.environmentId, {
      waitForProvisioning: false,
      projectId: thread.projectId,
    });
    if (cfg.signal.aborted || resolved.kind !== "worktree") return;
    const { worktree } = resolved;
    const scripts = await readResolvedProjectScripts(bb, thread.projectId, {
      checkout: { hostId: worktree.hostId, rootPath: worktree.path },
      timeoutMs: cfg.sdkTimeoutMs,
    });
    if (cfg.signal.aborted) return;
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
    recordScriptTerminal: (input) => track(recordScriptTerminal(cfg, input)),
    handleThreadCreated: (thread) => track(start(thread, true)),
    handleThreadActive: (thread) => track(start(thread, false)),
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
