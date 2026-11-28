import type { BbPluginApi, PluginThreadEventPayloads } from "@get-bb/plugin-sdk";
import {
  PROMPT_SUGGESTION_CHANNEL,
  PROMPT_SUGGESTIONS_SETTING_KEY,
  promptSuggestionContract,
  type PromptSuggestion,
  type PromptSuggestionRealtimePayload,
} from "./contract";
import { createClaudeCliGenerator, type PromptSuggestionGenerator } from "./generator";
import {
  extractPromptSuggestionTranscript,
  PROMPT_SUGGESTION_EVENT_TYPES,
  type PromptSuggestionTranscript,
} from "./transcript";

type ThreadSummary = PluginThreadEventPayloads["thread.idle"]["thread"];

export const MAX_CACHED_SUGGESTIONS = 200;
const EVENTS_FETCH_LIMIT = "100";
const EVENTS_FETCH_TIMEOUT_MS = 5_000;

interface InFlightGeneration {
  readonly turnKey: string;
  readonly controller: AbortController;
}

export interface RegisterPromptSuggestionsOptions {
  readonly generator?: PromptSuggestionGenerator;
  readonly maxCacheSize?: number;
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

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function registerPromptSuggestions(
  bb: BbPluginApi,
  options: RegisterPromptSuggestionsOptions = {},
): Promise<void> {
  const maxCacheSize = options.maxCacheSize ?? MAX_CACHED_SUGGESTIONS;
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

  let enabled = (await settings.get())[PROMPT_SUGGESTIONS_SETTING_KEY];
  let globalEpoch = 0;
  const cache = new Map<string, PromptSuggestion>();
  const lastAttemptedTurnKey = new Map<string, string>();
  const inFlight = new Map<string, InFlightGeneration>();
  const threadEpoch = new Map<string, number>();

  const currentEpoch = (threadId: string) => threadEpoch.get(threadId) ?? 0;

  const isFresh = (threadId: string, batchEpoch: number, epoch: number) =>
    enabled && globalEpoch === batchEpoch && currentEpoch(threadId) === epoch;

  const bumpEpoch = (threadId: string) => {
    setLru(threadEpoch, threadId, currentEpoch(threadId) + 1, maxCacheSize * 2);
  };

  const publish = (payload: PromptSuggestionRealtimePayload) => {
    bb.realtime.publish(PROMPT_SUGGESTION_CHANNEL, payload);
  };

  const abortInFlight = (threadId: string) => {
    const current = inFlight.get(threadId);
    if (!current) return;
    inFlight.delete(threadId);
    current.controller.abort();
  };

  const clearThread = (threadId: string, forgetTurnKey = false) => {
    bumpEpoch(threadId);
    const hadInFlight = inFlight.has(threadId);
    abortInFlight(threadId);
    const hadCached = cache.delete(threadId);
    if (forgetTurnKey) {
      lastAttemptedTurnKey.delete(threadId);
      threadEpoch.delete(threadId);
    }
    if (hadCached || hadInFlight) {
      publish({ kind: "cleared", threadId });
    }
  };

  const clearAll = () => {
    globalEpoch += 1;
    for (const current of inFlight.values()) {
      current.controller.abort();
    }
    inFlight.clear();
    const hadAny = cache.size > 0;
    cache.clear();
    lastAttemptedTurnKey.clear();
    threadEpoch.clear();
    if (hadAny) {
      publish({ kind: "cleared", threadId: null });
    }
  };

  settings.onChange((next) => {
    const wasEnabled = enabled;
    enabled = next[PROMPT_SUGGESTIONS_SETTING_KEY];
    if (wasEnabled && !enabled) {
      clearAll();
    }
  });

  const runGeneration = async (
    threadId: string,
    transcript: PromptSuggestionTranscript,
    batchEpoch: number,
    epoch: number,
  ) => {
    abortInFlight(threadId);
    setLru(lastAttemptedTurnKey, threadId, transcript.turnKey, maxCacheSize);
    const controller = new AbortController();
    const activeEntry: InFlightGeneration = { turnKey: transcript.turnKey, controller };
    inFlight.set(threadId, activeEntry);

    if (cache.delete(threadId)) {
      publish({ kind: "cleared", threadId });
    }

    try {
      const result = await generator.generate(
        {
          threadId,
          turnKey: transcript.turnKey,
          lastUserMessage: transcript.lastUserMessage,
          lastAssistantReply: transcript.lastAssistantReply,
        },
        { signal: controller.signal },
      );
      if (
        controller.signal.aborted ||
        !isFresh(threadId, batchEpoch, epoch) ||
        result.text === null
      ) {
        return;
      }
      const suggestion: PromptSuggestion = {
        threadId,
        turnKey: transcript.turnKey,
        text: result.text,
      };
      setLru(cache, threadId, suggestion, maxCacheSize);
      publish({ kind: "updated", suggestion });
    } catch (error) {
      if (!controller.signal.aborted) {
        bb.log.warn(
          `prompt-suggestion: generator threw (thread=${threadId}): ${formatError(error)}`,
        );
      }
    } finally {
      if (inFlight.get(threadId) === activeEntry) inFlight.delete(threadId);
    }
  };

  const handleThreadIdle = async (thread: ThreadSummary, lastAssistantText: string | null) => {
    if (!enabled || thread.parentThreadId !== null || thread.status !== "idle") return;

    const epoch = currentEpoch(thread.id);
    const batchEpoch = globalEpoch;

    let events;
    try {
      events = await bb.sdk.threads.events.list({
        threadId: thread.id,
        types: PROMPT_SUGGESTION_EVENT_TYPES,
        order: "desc",
        limit: EVENTS_FETCH_LIMIT,
        signal: AbortSignal.timeout(EVENTS_FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      if (isFresh(thread.id, batchEpoch, epoch)) {
        bb.log.warn(
          `prompt-suggestion: failed to read thread events (thread=${thread.id}): ${formatError(error)}`,
        );
      }
      return;
    }

    if (!isFresh(thread.id, batchEpoch, epoch)) return;

    const transcript = extractPromptSuggestionTranscript(events, {
      fallbackAssistantText: lastAssistantText,
    });
    if (transcript === null) {
      clearThread(thread.id);
      return;
    }

    // At most one run per completed turn; do not disturb an already-in-flight run for the same turn.
    if (lastAttemptedTurnKey.get(thread.id) === transcript.turnKey) return;

    await runGeneration(thread.id, transcript, batchEpoch, epoch);
  };

  bb.events.on("thread.idle", ({ thread, lastAssistantText }) => {
    void handleThreadIdle(thread, lastAssistantText);
  });
  bb.events.on("thread.active", ({ thread }) => {
    clearThread(thread.id);
  });
  bb.events.on("thread.failed", ({ thread }) => {
    clearThread(thread.id);
  });
  bb.events.on("thread.archived", ({ thread }) => {
    clearThread(thread.id, true);
  });
  bb.events.on("thread.deleted", ({ thread }) => {
    clearThread(thread.id, true);
  });

  bb.rpc.register(promptSuggestionContract, {
    async promptSuggestion({ threadId }) {
      if (!enabled) return { suggestion: null };
      return { suggestion: cache.get(threadId) ?? null };
    },
  });

  bb.onDispose(() => {
    clearAll();
  });
}
