import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { experimental_useRpcQuery as useRpcQuery, useSettings } from "@get-bb/plugin-sdk/app";
import {
  PROMPT_SUGGESTIONS_SETTING_KEY,
  promptSuggestionContract,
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
 * Returns whether the composer should query the server for a suggestion. Gates on composer states
 * that can never render a suggestion (compact layout, disabled, voice active, running), while
 * leaving draft text and dismissal out so clearing a draft or receiving a new turnKey still works.
 */
export function shouldQueryPromptSuggestion(
  enabled: boolean,
  args: Pick<
    UsePromptSuggestionArgs,
    "threadId" | "isRunning" | "isCompactLayout" | "isDisabled" | "isVoiceActive"
  >,
): boolean {
  return (
    enabled &&
    args.threadId !== null &&
    !args.isRunning &&
    !args.isCompactLayout &&
    !args.isDisabled &&
    !args.isVoiceActive
  );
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

/**
 * Single transition gate: hides cached `query.data` synchronously on mount, `running → idle`, or
 * a thread switch until one fresh read completes, without cancelling an already in-flight TanStack
 * fetch and without blinking an already-visible suggestion during unrelated background refetches.
 */
export function useAwaitingFreshSuggestion(
  threadId: string | null,
  isRunning: boolean,
  queryEnabled: boolean,
  isFetching: boolean,
  refetch: () => Promise<void>,
): boolean {
  // Start unsettled on mount: BB remounts the composer per thread (`key={thread.id}`), so cached
  // data from an earlier turn must stay hidden until the first read completes.
  const [transition, setTransition] = useState({
    threadId,
    isRunning,
    id: 1,
    settledId: 0,
  });
  const observedFetchIdRef = useRef(0);

  let currentId = transition.id;
  if (transition.threadId !== threadId || transition.isRunning !== isRunning) {
    const returnedToIdle = transition.isRunning && !isRunning;
    const switchedThread = transition.threadId !== null && transition.threadId !== threadId;
    currentId = returnedToIdle || switchedThread ? transition.id + 1 : transition.id;
    setTransition({ threadId, isRunning, id: currentId, settledId: transition.settledId });
  }

  const awaiting = currentId !== transition.settledId;

  useEffect(() => {
    if (!queryEnabled || !awaiting) return;
    if (isFetching) {
      observedFetchIdRef.current = currentId;
      return;
    }
    if (observedFetchIdRef.current === currentId) {
      setTransition((prev) => (prev.id === currentId ? { ...prev, settledId: currentId } : prev));
      return;
    }
    observedFetchIdRef.current = currentId;
    let cancelled = false;
    void refetch()
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) {
          setTransition((prev) =>
            prev.id === currentId ? { ...prev, settledId: currentId } : prev,
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [awaiting, currentId, isFetching, queryEnabled, refetch]);

  return awaiting;
}

export function usePromptSuggestion(args: UsePromptSuggestionArgs): {
  readonly suggestion: string | null;
  readonly dismiss: () => void;
} {
  const settings = useSettings();
  const enabled = settings.values?.[PROMPT_SUGGESTIONS_SETTING_KEY] === true;
  const threadId = args.threadId;
  const queryEnabled = shouldQueryPromptSuggestion(enabled, args);

  const queryInput = useMemo(() => ({ threadId: threadId ?? "" }), [threadId]);
  const query = useRpcQuery({
    contract: promptSuggestionContract,
    method: "promptSuggestion",
    input: queryInput,
    enabled: queryEnabled,
  });

  const awaitingFreshFetch = useAwaitingFreshSuggestion(
    threadId,
    args.isRunning,
    queryEnabled,
    query.isFetching,
    query.refetch,
  );

  const dismissed = useSyncExternalStore(
    subscribeDismissed,
    readDismissed,
    () => new Set<string>(),
  );

  const candidate = enabled && !awaitingFreshFetch ? (query.data?.suggestion ?? null) : null;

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
