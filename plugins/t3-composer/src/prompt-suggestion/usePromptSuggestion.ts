import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  experimental_useRpcQuery as useRpcQuery,
  useRealtime,
  useRealtimeConnectionState,
  useSettings,
} from "@get-bb/plugin-sdk/app";
import {
  PROMPT_SUGGESTION_CHANNEL,
  PROMPT_SUGGESTIONS_SETTING_KEY,
  promptSuggestionContract,
  promptSuggestionRealtimePayloadSchema,
  type PromptSuggestion,
} from "./contract";

// Dismissed suggestions, keyed by thread and turn, shared by every mounted composer and kept
// across remounts (adapted from T3 Code's usePromptSuggestion.ts).
const MAX_DISMISSED_KEYS = 200;
let dismissedKeys: ReadonlySet<string> = new Set();
const dismissedListeners = new Set<() => void>();

function subscribeDismissed(listener: () => void) {
  dismissedListeners.add(listener);
  return () => {
    dismissedListeners.delete(listener);
  };
}

function readDismissed() {
  return dismissedKeys;
}

export function promptSuggestionKey(threadId: string, turnKey: string): string {
  return `${threadId}\u0000${turnKey}`;
}

function addDismissedKey(key: string) {
  if (dismissedKeys.has(key)) return;
  const next = new Set(dismissedKeys);
  next.add(key);
  while (next.size > MAX_DISMISSED_KEYS) {
    const oldest = next.values().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  dismissedKeys = next;
  for (const listener of dismissedListeners) listener();
}

export function resetDismissedPromptSuggestionsForTest() {
  dismissedKeys = new Set();
  for (const listener of dismissedListeners) listener();
}

export interface PromptSuggestionGate {
  readonly enabled: boolean;
  readonly threadId: string | null;
  readonly isRunning: boolean;
  readonly isSubmitting: boolean;
  readonly inputLocked: boolean;
  readonly isDraftEmpty: boolean;
  readonly hasAttachments: boolean;
  readonly hasPendingUploads: boolean;
  readonly isCompactLayout: boolean;
  readonly isVoiceActive: boolean;
  readonly isDisabled: boolean;
  readonly dismissed: ReadonlySet<string>;
}

/**
 * Returns the suggestion only when it belongs to the active thread, has not been dismissed,
 * and the composer is idle, unlocked, and showing its default empty placeholder state.
 */
export function offeredPromptSuggestion(
  suggestion: PromptSuggestion | null | undefined,
  gate: PromptSuggestionGate,
): PromptSuggestion | null {
  if (!suggestion || !gate.enabled || gate.threadId === null) return null;
  if (suggestion.threadId !== gate.threadId) return null;
  if (
    gate.isRunning ||
    gate.isSubmitting ||
    gate.inputLocked ||
    !gate.isDraftEmpty ||
    gate.hasAttachments ||
    gate.hasPendingUploads ||
    gate.isCompactLayout ||
    gate.isVoiceActive ||
    gate.isDisabled
  ) {
    return null;
  }
  if (gate.dismissed.has(promptSuggestionKey(suggestion.threadId, suggestion.turnKey))) {
    return null;
  }
  return suggestion;
}

/**
 * The suggestion to insert when Tab or the accept affordance runs. The overlay unmounts a render
 * after typing starts, so a late accept must not prepend the suggestion to a non-empty draft.
 */
export function promptSuggestionToAccept(
  suggestion: string | null,
  draftText: string,
): string | null {
  return draftText.length === 0 ? suggestion : null;
}

export interface UsePromptSuggestionArgs {
  readonly threadId: string | null;
  readonly isRunning: boolean;
  readonly isSubmitting: boolean;
  readonly inputLocked: boolean;
  readonly isDraftEmpty: boolean;
  readonly hasAttachments: boolean;
  readonly hasPendingUploads: boolean;
  readonly isCompactLayout: boolean;
  readonly isVoiceActive: boolean;
  readonly isDisabled: boolean;
}

interface RealtimeSuggestionOverride {
  readonly threadId: string;
  readonly suggestion: PromptSuggestion | null;
}

export function usePromptSuggestion(args: UsePromptSuggestionArgs): {
  readonly suggestion: string | null;
  readonly dismiss: () => void;
} {
  const settings = useSettings();
  const enabled = settings.values?.[PROMPT_SUGGESTIONS_SETTING_KEY] === true;
  const threadId = args.threadId;
  const queryEnabled = enabled && threadId !== null && !args.isRunning;

  const queryInput = useMemo(() => ({ threadId: threadId ?? "" }), [threadId]);
  const query = useRpcQuery({
    contract: promptSuggestionContract,
    method: "promptSuggestion",
    input: queryInput,
    enabled: queryEnabled,
  });

  const [liveOverride, setLiveOverride] = useState<RealtimeSuggestionOverride | null>(null);
  const realtimeGenerationRef = useRef(0);

  // Reconcile server state after a realtime disconnect/reconnect without letting a stale
  // response overwrite a newer realtime signal that arrived while refetching.
  const connectionState = useRealtimeConnectionState();
  const previousConnectionStateRef = useRef(connectionState);
  const refetch = query.refetch;
  useEffect(() => {
    const previous = previousConnectionStateRef.current;
    previousConnectionStateRef.current = connectionState;
    if (previous !== "reconnecting" || connectionState !== "connected" || !queryEnabled) {
      return;
    }
    const generationAtStart = realtimeGenerationRef.current;
    const reconcile = async () => {
      await refetch();
      if (realtimeGenerationRef.current === generationAtStart) {
        setLiveOverride(null);
      }
    };
    void reconcile();
  }, [connectionState, queryEnabled, refetch]);

  useRealtime(PROMPT_SUGGESTION_CHANNEL, (rawPayload) => {
    if (!enabled || threadId === null) return;
    const parsed = promptSuggestionRealtimePayloadSchema.safeParse(rawPayload);
    if (!parsed.success) return;
    const event = parsed.data;
    if (event.kind === "updated") {
      if (event.suggestion.threadId === threadId) {
        realtimeGenerationRef.current += 1;
        setLiveOverride({ threadId, suggestion: event.suggestion });
      }
      return;
    }
    if (event.threadId === null || event.threadId === threadId) {
      realtimeGenerationRef.current += 1;
      setLiveOverride({ threadId, suggestion: null });
    }
  });

  const dismissed = useSyncExternalStore(
    subscribeDismissed,
    readDismissed,
    () => new Set<string>(),
  );

  const candidate =
    enabled && liveOverride !== null && liveOverride.threadId === threadId
      ? liveOverride.suggestion
      : (query.data?.suggestion ?? null);

  const offered = offeredPromptSuggestion(candidate, {
    enabled,
    threadId,
    isRunning: args.isRunning,
    isSubmitting: args.isSubmitting,
    inputLocked: args.inputLocked,
    isDraftEmpty: args.isDraftEmpty,
    hasAttachments: args.hasAttachments,
    hasPendingUploads: args.hasPendingUploads,
    isCompactLayout: args.isCompactLayout,
    isVoiceActive: args.isVoiceActive,
    isDisabled: args.isDisabled,
    dismissed,
  });

  const offeredThreadId = offered?.threadId ?? null;
  const offeredTurnKey = offered?.turnKey ?? null;

  const dismiss = useCallback(() => {
    if (offeredThreadId === null || offeredTurnKey === null) return;
    addDismissedKey(promptSuggestionKey(offeredThreadId, offeredTurnKey));
  }, [offeredThreadId, offeredTurnKey]);

  return {
    suggestion: offered?.text ?? null,
    dismiss,
  };
}
