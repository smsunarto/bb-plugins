// The palette row is registered at app definition time, outside React, while
// bb's archive action and the list's advance only exist inside a mounted
// inbox. The mounted list publishes its settle and New Captain actions here so
// the palette and navigation drive the same mounted inbox.
import { useEffect, useSyncExternalStore } from "react";

export interface PublishedSidebarActions {
  settle(threadId: string): void;
  /** False for a thread that stays open (lib/long-lived). */
  canSettle(threadId: string): boolean;
  /** Opens the New Captain dialog hosted by the mounted inbox. */
  openNewCaptain(): void;
}

let current: PublishedSidebarActions | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

export function publishSidebarActions(published: PublishedSidebarActions): void {
  current = published;
  notify();
}

export function forgetSidebarActions(published: PublishedSidebarActions): void {
  if (current === published) {
    current = null;
    notify();
  }
}

export function hasSidebarActions(): boolean {
  return current !== null;
}

export function canSettleThread(threadId: string): boolean {
  return current?.canSettle(threadId) ?? false;
}

export function settleThread(threadId: string): void {
  current?.settle(threadId);
}

export function openNewCaptain(): void {
  current?.openNewCaptain();
}

const subscribeBridge = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Whether a mounted inbox has published its actions (`settle`, `openNewCaptain`). */
export function useHasSidebarActions(): boolean {
  return useSyncExternalStore(subscribeBridge, hasSidebarActions, hasSidebarActions);
}

/**
 * The threads the mounted inbox can settle right now: listed, active, and not
 * staying open (lib/long-lived). Null while no inbox is mounted. Republished
 * whenever the roster changes, so a header action evaluated before the roster
 * arrived picks it up.
 */
let settleable: ReadonlySet<string> | null = null;
const settleableListeners = new Set<() => void>();

export function publishSettleableThreads(ids: ReadonlySet<string>): void {
  settleable = ids;
  for (const listener of settleableListeners) listener();
}

export function forgetSettleableThreads(ids: ReadonlySet<string>): void {
  if (settleable !== ids) return;
  settleable = null;
  for (const listener of settleableListeners) listener();
}

const subscribeSettleable = (listener: () => void) => {
  settleableListeners.add(listener);
  return () => {
    settleableListeners.delete(listener);
  };
};
const readSettleable = () => settleable;

/** {@link publishSettleableThreads}'s current set, or null without an inbox. */
export function useSettleableThreads(): ReadonlySet<string> | null {
  return useSyncExternalStore(subscribeSettleable, readSettleable, readSettleable);
}

// The palette row still asks for archiveThread; a settle is an archive plus
// advancing to the next visible row.
export const archiveThread = settleThread;

let nextCount = 0;
export function usePublishNextCount(count: number) {
  useEffect(() => {
    if (nextCount === count) return;
    nextCount = count;
    notify();
  }, [count]);
}
export function useNextCount() {
  return useSyncExternalStore(subscribeBridge, () => nextCount);
}
