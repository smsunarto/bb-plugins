import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  PROMPT_SUGGESTIONS_TAG,
  promptSuggestionContract,
  promptSuggestionTag,
  type PromptSuggestion,
} from "./contract";
import { createClaudeCliGenerator, type PromptSuggestionGenerator } from "./generator";
import {
  buildPromptSuggestionTranscript,
  DEFAULT_MAX_ASSISTANT_CHARS,
  fetchPromptSuggestionTurn,
  truncateHeadTail,
  type PromptSuggestionTurn,
} from "./transcript";

type ThreadSummary = PluginThreadEventPayloads["thread.idle"]["thread"];

export const MAX_CACHED_SUGGESTIONS = 200;
export const MAX_PENDING_QUEUE = 2;
export const MAX_ABORTED_RETRIES_PER_TURN = 1;
export const DEFAULT_REQUEST_FRESHNESS_MS = 10_000;
const SDK_FETCH_TIMEOUT_MS = 5_000;

interface ActiveRun {
  readonly threadId: string;
  readonly controller: AbortController;
}

interface AbortedRetryState {
  readonly turnKey: string;
  readonly count: number;
}

export interface RegisterPromptSuggestionsOptions {
  readonly generator?: PromptSuggestionGenerator;
  readonly maxCacheSize?: number;
  readonly requestFreshnessMs?: number;
  readonly now?: () => number;
}

function setLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function addLruSet<K>(set: Set<K>, key: K, maxSize: number): void {
  set.delete(key);
  set.add(key);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function boundedSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(SDK_FETCH_TIMEOUT_MS)]);
}

export function isEligiblePromptSuggestionThread(thread: ThreadSummary): boolean {
  return (
    thread.status === "idle" &&
    thread.parentThreadId === null &&
    thread.originPluginId === null &&
    thread.queuedMessageCount === 0 &&
    thread.archivedAt === null &&
    thread.deletedAt === null &&
    thread.visibility === "visible"
  );
}

class PromptSuggestionController {
  private enabled: boolean;
  private readonly cache = new Map<string, PromptSuggestion>();
  private readonly attemptedTurnKey = new Map<string, string>();
  private readonly abortedRetries = new Map<string, AbortedRetryState>();
  private readonly recentIdleAssistantText = new Map<string, string>();
  private readonly lastRequestedAt = new Map<string, number>();
  private readonly activeThreads = new Set<string>();
  private readonly staleThreads = new Set<string>();
  private readonly evaluatedThreads = new Set<string>();
  private readonly evictedThreads = new Set<string>();
  // Global concurrency cap of 1 CLI process across the entire server. Held until any spawned
  // child process actually closes so abort/timeout/clearAll never overlap two live children.
  private activeRun: ActiveRun | null = null;
  // LIFO queue bounded to MAX_PENDING_QUEUE so the newest viewed thread always runs next.
  private readonly pendingQueue: string[] = [];

  constructor(
    private readonly bb: BbPluginApi,
    private readonly generator: PromptSuggestionGenerator,
    private readonly maxCacheSize: number,
    private readonly requestFreshnessMs: number,
    private readonly now: () => number,
    initialEnabled: boolean,
  ) {
    this.enabled = initialEnabled;
  }

  private invalidateThread(threadId: string) {
    this.bb.rpc.experimental_invalidate([promptSuggestionTag(threadId)]);
  }

  private invalidateAll() {
    this.bb.rpc.experimental_invalidate([PROMPT_SUGGESTIONS_TAG]);
  }

  private abortThreadRun(threadId: string) {
    const index = this.pendingQueue.indexOf(threadId);
    if (index !== -1) this.pendingQueue.splice(index, 1);
    if (this.activeRun?.threadId === threadId) {
      this.activeRun.controller.abort();
    }
  }

  private markEvaluated(threadId: string) {
    this.staleThreads.delete(threadId);
    this.evictedThreads.delete(threadId);
    addLruSet(this.evaluatedThreads, threadId, this.maxCacheSize * 2);
  }

  private isRunCurrent(threadId: string, controller: AbortController): boolean {
    return this.enabled && !controller.signal.aborted && !this.activeThreads.has(threadId);
  }

  private dropCachedSuggestion(threadId: string) {
    if (this.cache.delete(threadId)) {
      this.invalidateThread(threadId);
    }
  }

  private recordAbortedRun(threadId: string, turnKey: string) {
    const prev = this.abortedRetries.get(threadId);
    const nextCount = prev?.turnKey === turnKey ? prev.count + 1 : 1;
    setLru(this.abortedRetries, threadId, { turnKey, count: nextCount }, this.maxCacheSize);
    // Allow at most MAX_ABORTED_RETRIES_PER_TURN retry after an aborted run (initial + 1 retry).
    if (nextCount > MAX_ABORTED_RETRIES_PER_TURN) {
      setLru(this.attemptedTurnKey, threadId, turnKey, this.maxCacheSize);
    }
  }

  setEnabled(nextEnabled: boolean) {
    const wasEnabled = this.enabled;
    this.enabled = nextEnabled;
    if (wasEnabled && !nextEnabled) {
      this.clearAll(true);
    } else if (!wasEnabled && nextEnabled) {
      this.invalidateAll();
    }
  }

  clearThread(threadId: string, forgetHistory = false) {
    this.abortThreadRun(threadId);
    this.staleThreads.delete(threadId);
    this.evaluatedThreads.delete(threadId);
    this.evictedThreads.delete(threadId);
    this.dropCachedSuggestion(threadId);
    if (forgetHistory) {
      this.activeThreads.delete(threadId);
      this.attemptedTurnKey.delete(threadId);
      this.abortedRetries.delete(threadId);
      this.recentIdleAssistantText.delete(threadId);
      this.lastRequestedAt.delete(threadId);
    }
  }

  clearAll(shouldInvalidate: boolean) {
    this.pendingQueue.length = 0;
    // Abort any running process, but leave `activeRun` occupied until its child actually closes.
    this.activeRun?.controller.abort();
    this.cache.clear();
    this.attemptedTurnKey.clear();
    this.abortedRetries.clear();
    this.recentIdleAssistantText.clear();
    this.lastRequestedAt.clear();
    this.staleThreads.clear();
    this.evaluatedThreads.clear();
    this.evictedThreads.clear();
    if (shouldInvalidate) {
      this.invalidateAll();
    }
  }

  onThreadIdle(thread: ThreadSummary, lastAssistantText: string | null) {
    this.activeThreads.delete(thread.id);
    if (!this.enabled) return;
    if (!isEligiblePromptSuggestionThread(thread)) {
      this.clearThread(thread.id);
      return;
    }
    const trimmed = lastAssistantText?.trim() ?? "";
    if (trimmed.length > 0) {
      setLru(
        this.recentIdleAssistantText,
        thread.id,
        truncateHeadTail(trimmed, DEFAULT_MAX_ASSISTANT_CHARS),
        this.maxCacheSize,
      );
    } else {
      this.recentIdleAssistantText.delete(thread.id);
    }
    // Never spawn eagerly on idle: mark stale and invalidate only this thread's RPC tag so only a
    // currently mounted composer triggers on-demand evaluation.
    addLruSet(this.staleThreads, thread.id, this.maxCacheSize * 2);
    this.invalidateThread(thread.id);
  }

  onThreadActive(threadId: string) {
    this.activeThreads.add(threadId);
    this.abortThreadRun(threadId);
    this.staleThreads.delete(threadId);
    this.evictedThreads.delete(threadId);
    // Keep `cache` and `attemptedTurnKey` intact so a non-turn active→idle cycle (such as
    // compaction) can restore the cached suggestion without re-spawning the CLI.
    if (this.enabled) {
      this.invalidateThread(threadId);
    }
  }

  onThreadFailed(threadId: string) {
    this.activeThreads.delete(threadId);
    this.clearThread(threadId);
  }

  readSuggestion(threadId: string): { readonly suggestion: PromptSuggestion | null } {
    if (!this.enabled || this.activeThreads.has(threadId)) {
      return { suggestion: null };
    }
    setLru(this.lastRequestedAt, threadId, this.now(), this.maxCacheSize * 2);
    if (this.staleThreads.has(threadId)) {
      this.requestEvaluation(threadId);
      return { suggestion: null };
    }
    const cached = this.cache.get(threadId) ?? null;
    if (cached === null && !this.evaluatedThreads.has(threadId)) {
      this.requestEvaluation(threadId);
    }
    return { suggestion: cached };
  }

  private requestEvaluation(threadId: string) {
    if (!this.enabled || this.activeThreads.has(threadId)) return;
    if (this.activeRun?.threadId === threadId && !this.activeRun.controller.signal.aborted) return;
    this.evictedThreads.delete(threadId);
    const existingIndex = this.pendingQueue.indexOf(threadId);
    if (existingIndex !== -1) this.pendingQueue.splice(existingIndex, 1);
    this.pendingQueue.push(threadId);
    while (this.pendingQueue.length > MAX_PENDING_QUEUE) {
      const evicted = this.pendingQueue.shift();
      if (evicted !== undefined) {
        // Defer invalidation until the queue drains so mounted composers cannot loop while busy.
        addLruSet(this.evictedThreads, evicted, this.maxCacheSize * 2);
      }
    }
    this.drainQueue();
  }

  private flushEvictedThreads() {
    if (this.evictedThreads.size === 0) return;
    const evicted = [...this.evictedThreads];
    this.evictedThreads.clear();
    for (const threadId of evicted) {
      if (!this.activeThreads.has(threadId)) {
        this.invalidateThread(threadId);
      }
    }
  }

  private popFreshThread(): string | null {
    const currentTime = this.now();
    while (this.pendingQueue.length > 0) {
      // Serve newest request first so the currently viewed thread never waits behind skimmed ones.
      const candidate = this.pendingQueue.pop()!;
      if (this.activeThreads.has(candidate)) continue;
      const requestedAt = this.lastRequestedAt.get(candidate);
      if (requestedAt === undefined || currentTime - requestedAt > this.requestFreshnessMs) {
        // Invalidate the skipped thread's tag: if a composer is still mounted on it, it will
        // re-read and re-enter with a fresh timestamp; unviewed threads cost nothing.
        this.invalidateThread(candidate);
        continue;
      }
      return candidate;
    }
    return null;
  }

  private drainQueue() {
    if (!this.enabled || this.activeRun !== null) return;
    const nextThreadId = this.popFreshThread();
    if (nextThreadId === null) {
      this.flushEvictedThreads();
      return;
    }

    const controller = new AbortController();
    const run: ActiveRun = { threadId: nextThreadId, controller };
    this.activeRun = run;

    void this.evaluateThread(nextThreadId, controller).finally(() => {
      if (this.activeRun === run) {
        this.activeRun = null;
      }
      this.drainQueue();
    });
  }

  private async fetchEligibleTurn(
    threadId: string,
    controller: AbortController,
  ): Promise<
    | { readonly outcome: "ready"; readonly turn: PromptSuggestionTurn }
    | { readonly outcome: "ineligible" }
    | { readonly outcome: "abort" }
  > {
    let thread: ThreadSummary;
    try {
      thread = await this.bb.sdk.threads.get({
        threadId,
        signal: boundedSignal(controller.signal),
      });
    } catch (error) {
      if (this.isRunCurrent(threadId, controller)) {
        this.bb.log.warn(
          `prompt-suggestion: failed to load thread (thread=${threadId}): ${formatError(error)}`,
        );
      }
      return { outcome: "abort" };
    }

    if (!this.isRunCurrent(threadId, controller)) return { outcome: "abort" };
    if (!isEligiblePromptSuggestionThread(thread)) return { outcome: "ineligible" };

    try {
      const turn = await fetchPromptSuggestionTurn(
        (args) => this.bb.sdk.threads.events.list(args),
        threadId,
        { signal: boundedSignal(controller.signal) },
      );
      if (!this.isRunCurrent(threadId, controller)) return { outcome: "abort" };
      return turn === null ? { outcome: "ineligible" } : { outcome: "ready", turn };
    } catch (error) {
      if (this.isRunCurrent(threadId, controller)) {
        this.bb.log.warn(
          `prompt-suggestion: failed to read thread events (thread=${threadId}): ${formatError(error)}`,
        );
      }
      return { outcome: "abort" };
    }
  }

  private async resolveAssistantText(
    threadId: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const cachedText = this.recentIdleAssistantText.get(threadId);
    if (cachedText && cachedText.length > 0) return cachedText;
    try {
      const output = await this.bb.sdk.threads.output({
        threadId,
        signal: boundedSignal(signal),
      });
      const trimmed = output.output?.trim() ?? "";
      if (trimmed.length > 0) {
        const bounded = truncateHeadTail(trimmed, DEFAULT_MAX_ASSISTANT_CHARS);
        setLru(this.recentIdleAssistantText, threadId, bounded, this.maxCacheSize);
        return bounded;
      }
      return null;
    } catch (error) {
      if (!signal.aborted) {
        this.bb.log.warn(
          `prompt-suggestion: failed to read thread output (thread=${threadId}): ${formatError(error)}`,
        );
      }
      return null;
    }
  }

  private restoreIfAlreadyAttempted(threadId: string, turnKey: string): boolean {
    if (this.attemptedTurnKey.get(threadId) !== turnKey) return false;
    const wasStale = this.staleThreads.has(threadId);
    this.markEvaluated(threadId);
    const cached = this.cache.get(threadId);
    if (cached && cached.turnKey !== turnKey) {
      this.dropCachedSuggestion(threadId);
    } else if (wasStale && cached !== undefined) {
      this.invalidateThread(threadId);
    }
    return true;
  }

  private async evaluateThread(threadId: string, controller: AbortController) {
    const fetched = await this.fetchEligibleTurn(threadId, controller);
    if (fetched.outcome === "abort") return;
    if (fetched.outcome === "ineligible") {
      this.markEvaluated(threadId);
      this.dropCachedSuggestion(threadId);
      return;
    }

    if (this.restoreIfAlreadyAttempted(threadId, fetched.turn.turnKey)) return;

    const assistantText = await this.resolveAssistantText(threadId, controller.signal);
    if (!this.isRunCurrent(threadId, controller)) return;

    const transcript = buildPromptSuggestionTranscript(fetched.turn, assistantText);
    if (transcript === null) {
      this.markEvaluated(threadId);
      this.dropCachedSuggestion(threadId);
      return;
    }

    if (this.cache.get(threadId)?.turnKey !== transcript.turnKey) {
      this.dropCachedSuggestion(threadId);
    }

    let childClosed: Promise<void> | undefined;
    try {
      const result = await this.generator.generate(
        {
          threadId,
          turnKey: transcript.turnKey,
          lastUserMessage: transcript.lastUserMessage,
          lastAssistantReply: transcript.lastAssistantReply,
        },
        { signal: controller.signal },
      );
      childClosed = result.closed;
      if (!this.isRunCurrent(threadId, controller)) {
        if (this.enabled) {
          this.recordAbortedRun(threadId, transcript.turnKey);
        }
        return;
      }
      this.abortedRetries.delete(threadId);
      setLru(this.attemptedTurnKey, threadId, transcript.turnKey, this.maxCacheSize);
      this.markEvaluated(threadId);
      if (result.text === null) return;
      const suggestion: PromptSuggestion = {
        threadId,
        turnKey: transcript.turnKey,
        text: result.text,
      };
      setLru(this.cache, threadId, suggestion, this.maxCacheSize);
      this.invalidateThread(threadId);
    } catch (error) {
      if (this.isRunCurrent(threadId, controller)) {
        this.abortedRetries.delete(threadId);
        setLru(this.attemptedTurnKey, threadId, transcript.turnKey, this.maxCacheSize);
        this.markEvaluated(threadId);
        this.bb.log.warn(
          `prompt-suggestion: generator threw (thread=${threadId}): ${formatError(error)}`,
        );
      }
    } finally {
      if (childClosed) {
        await childClosed.catch(() => undefined);
      }
    }
  }
}

export async function registerPromptSuggestions(
  bb: BbPluginApi,
  options: RegisterPromptSuggestionsOptions = {},
): Promise<void> {
  const maxCacheSize = options.maxCacheSize ?? MAX_CACHED_SUGGESTIONS;
  const requestFreshnessMs = options.requestFreshnessMs ?? DEFAULT_REQUEST_FRESHNESS_MS;
  const now = options.now ?? (() => Date.now());
  const generator = options.generator ?? createClaudeCliGenerator({ log: bb.log });

  const settings = bb.settings.define({
    [PROMPT_SUGGESTIONS_SETTING_KEY]: {
      type: "boolean",
      label: "Suggest next prompt",
      description:
        "Show a predicted next message in the empty composer after a completed turn. Press Tab to accept or Escape to dismiss. Runs a stateless `claude -p --model haiku` call on your Claude plan.",
      default: false,
    },
  });

  const initialEnabled = (await settings.get())[PROMPT_SUGGESTIONS_SETTING_KEY];
  const controller = new PromptSuggestionController(
    bb,
    generator,
    maxCacheSize,
    requestFreshnessMs,
    now,
    initialEnabled,
  );

  settings.onChange((next) => {
    controller.setEnabled(next[PROMPT_SUGGESTIONS_SETTING_KEY]);
  });

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    controller.onThreadIdle(thread, lastAssistantText);
  });
  bb.events.on("thread.active", ({ thread }) => {
    controller.onThreadActive(thread.id);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    controller.onThreadFailed(thread.id);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    controller.clearThread(thread.id, true);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    controller.clearThread(thread.id, true);
  });
  bb.events.on("message.queued", ({ entry }) => {
    controller.clearThread(entry.threadId);
  });

  bb.rpc.register(promptSuggestionContract, {
    async promptSuggestion({ threadId }) {
      return controller.readSuggestion(threadId);
    },
  });

  bb.onDispose(() => {
    controller.clearAll(false);
  });
}
