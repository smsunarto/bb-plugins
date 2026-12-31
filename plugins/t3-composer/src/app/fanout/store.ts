import { useContext, useSyncExternalStore } from "react";
import { NewThreadPopupDispatchContext } from "../submission/context";
import type { FanoutModelTarget } from "../../core/fanout";

const EMPTY_TARGETS: readonly FanoutModelTarget[] = [];

const store = new Map<string, readonly FanoutModelTarget[]>();
const listenersByScope = new Map<string, Set<() => void>>();

export function fanoutTargetKey(providerId: string, model: string): string {
  return `${providerId}\u0000${model}`;
}

function notify(scopeKey: string) {
  const listeners = listenersByScope.get(scopeKey);
  if (!listeners) return;
  for (const listener of listeners) listener();
}

export function getFanoutTargets(scopeKey: string): readonly FanoutModelTarget[] {
  return store.get(scopeKey) ?? EMPTY_TARGETS;
}

export function subscribeFanoutTargets(scopeKey: string, listener: () => void): () => void {
  let listeners = listenersByScope.get(scopeKey);
  if (!listeners) {
    listeners = new Set();
    listenersByScope.set(scopeKey, listeners);
  }
  const subscription = () => listener();
  listeners.add(subscription);
  return () => {
    if (listeners.delete(subscription) && listeners.size === 0) {
      listenersByScope.delete(scopeKey);
    }
  };
}

export function setFanoutTargets(scopeKey: string, next: readonly FanoutModelTarget[]): void {
  if (next.length < 2) {
    if (!store.has(scopeKey)) return;
    store.delete(scopeKey);
    notify(scopeKey);
    return;
  }
  store.set(scopeKey, next);
  notify(scopeKey);
}

export function clearFanoutTargets(scopeKey: string): void {
  if (!store.has(scopeKey)) return;
  store.delete(scopeKey);
  notify(scopeKey);
}

export function clearAllFanoutTargets(): void {
  const keys = [...store.keys()];
  store.clear();
  for (const key of keys) notify(key);
}

/**
 * Toggles `toggled` in or out of the multi-model fan-out list for `scopeKey`.
 *
 * When starting from single-model mode, seeds the list with `activeCurrent`
 * plus `toggled` so Shift-clicking a second model immediately creates a 2-model
 * fan-out. Removing down to 1 target collapses back to single-model mode and
 * returns `collapsedTo` so the caller can sync the composer's single selection.
 */
export function toggleFanoutTarget(
  scopeKey: string,
  activeCurrent: FanoutModelTarget | null,
  toggled: FanoutModelTarget,
): { targets: readonly FanoutModelTarget[]; collapsedTo: FanoutModelTarget | null } {
  const current = getFanoutTargets(scopeKey);
  const toggledKey = fanoutTargetKey(toggled.providerId, toggled.model);

  if (current.length === 0) {
    if (
      activeCurrent &&
      fanoutTargetKey(activeCurrent.providerId, activeCurrent.model) !== toggledKey
    ) {
      const next = [activeCurrent, toggled];
      setFanoutTargets(scopeKey, next);
      return { targets: next, collapsedTo: null };
    }
    return { targets: EMPTY_TARGETS, collapsedTo: null };
  }

  const existingIndex = current.findIndex(
    (item) => fanoutTargetKey(item.providerId, item.model) === toggledKey,
  );
  if (existingIndex >= 0) {
    const remaining = current.filter((_, index) => index !== existingIndex);
    if (remaining.length <= 1) {
      clearFanoutTargets(scopeKey);
      return { targets: EMPTY_TARGETS, collapsedTo: remaining[0] ?? null };
    }
    setFanoutTargets(scopeKey, remaining);
    return { targets: remaining, collapsedTo: null };
  }

  const next = [...current, toggled];
  setFanoutTargets(scopeKey, next);
  return { targets: next, collapsedTo: null };
}

export function removeFanoutTarget(
  scopeKey: string,
  providerId: string,
  model: string,
): { targets: readonly FanoutModelTarget[]; collapsedTo: FanoutModelTarget | null } {
  const current = getFanoutTargets(scopeKey);
  if (current.length === 0) return { targets: EMPTY_TARGETS, collapsedTo: null };
  const targetKey = fanoutTargetKey(providerId, model);
  const remaining = current.filter(
    (item) => fanoutTargetKey(item.providerId, item.model) !== targetKey,
  );
  if (remaining.length === current.length) {
    return { targets: current, collapsedTo: null };
  }
  if (remaining.length <= 1) {
    clearFanoutTargets(scopeKey);
    return { targets: EMPTY_TARGETS, collapsedTo: remaining[0] ?? null };
  }
  setFanoutTargets(scopeKey, remaining);
  return { targets: remaining, collapsedTo: null };
}

export function updateFanoutReasoningLevel(
  scopeKey: string,
  providerId: string,
  model: string,
  reasoningLevel: string,
): void {
  const current = getFanoutTargets(scopeKey);
  if (current.length === 0) return;
  const targetKey = fanoutTargetKey(providerId, model);
  let changed = false;
  const next: FanoutModelTarget[] = [];
  for (const item of current) {
    if (
      fanoutTargetKey(item.providerId, item.model) === targetKey &&
      item.reasoningLevel !== reasoningLevel
    ) {
      changed = true;
      next.push({
        providerId: item.providerId,
        model: item.model,
        reasoningLevel,
        label: item.label,
      });
    } else {
      next.push(item);
    }
  }
  if (!changed) return;
  store.set(scopeKey, next);
  notify(scopeKey);
}

export function useFanoutScopeKey(composerKey: string | undefined): string {
  const popupDispatch = useContext(NewThreadPopupDispatchContext);
  return popupDispatch?.fanoutScopeKey ?? composerKey ?? "new-thread";
}

export function useFanoutTargets(scopeKey: string): readonly FanoutModelTarget[] {
  return useSyncExternalStore(
    (listener) => subscribeFanoutTargets(scopeKey, listener),
    () => getFanoutTargets(scopeKey),
    () => EMPTY_TARGETS,
  );
}
