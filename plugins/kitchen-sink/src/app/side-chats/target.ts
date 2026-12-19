import type {
  ExperimentalPanelController,
  ExperimentalTabTargetReference,
} from "@get-bb/plugin-sdk/app";
import {
  SIDE_CHATS_TAB_ID,
  isSideChatTabTarget,
  type SideChatTabTarget,
} from "../../shared/side-chats-core.ts";

/** Fixed thread side-panel tab reference with session-only validated target delivery. */
export const SIDE_CHATS_TAB = {
  id: SIDE_CHATS_TAB_ID,
  context: { kind: "thread" as const },
  availability: "fixed" as const,
  experimental_target: {
    validate: isSideChatTabTarget,
  },
} satisfies ExperimentalTabTargetReference<SideChatTabTarget>;

export type SideChatOpener = (target?: SideChatTabTarget) => boolean;

interface RegisteredOpener {
  readonly threadId: string;
  readonly open: SideChatOpener;
  readonly inView: boolean;
}

const openers = new Map<string, RegisteredOpener>();
let primaryOpener: RegisteredOpener | null = null;
const availabilityListeners = new Set<() => void>();

function notifyAvailability(): void {
  for (const listener of availabilityListeners) listener();
}

function syncPrimary(): void {
  if (
    primaryOpener &&
    openers.get(primaryOpener.threadId) === primaryOpener &&
    primaryOpener.inView
  ) {
    return;
  }
  primaryOpener = null;
  for (const entry of openers.values()) {
    if (entry.inView) primaryOpener = entry;
  }
}

/** Lend a mounted thread surface's side-panel opener so content scripts can open Side chats. */
export function registerSideChatOpener(
  threadId: string,
  panel: ExperimentalPanelController,
  inView: boolean,
): () => void {
  const entry: RegisteredOpener = {
    threadId,
    inView,
    open: (target) =>
      panel.openTab(target ? { tab: SIDE_CHATS_TAB, target } : { tab: SIDE_CHATS_TAB }),
  };
  openers.set(threadId, entry);
  if (inView) primaryOpener = entry;
  else syncPrimary();
  notifyAvailability();
  return () => {
    if (openers.get(threadId) === entry) openers.delete(threadId);
    if (primaryOpener === entry) primaryOpener = null;
    syncPrimary();
    notifyAvailability();
  };
}

/** Whether any active thread view can currently open the Side chats tab. */
export function hasSideChatOpener(threadId?: string | null): boolean {
  if (threadId && openers.has(threadId)) return true;
  if (primaryOpener) return true;
  return openers.size > 0;
}

export function subscribeSideChatOpener(listener: () => void): () => void {
  availabilityListeners.add(listener);
  return () => {
    availabilityListeners.delete(listener);
  };
}

/** Open the Side chats tab for `threadId`, falling back to the primary in-view thread. */
export function openSideChatForThread(
  target?: SideChatTabTarget,
  threadId?: string | null,
): boolean {
  if (threadId) {
    const direct = openers.get(threadId);
    if (direct) return direct.open(target);
  }
  if (primaryOpener) return primaryOpener.open(target);
  for (const entry of openers.values()) {
    if (entry.open(target)) return true;
  }
  return false;
}

/** Open the Side chats tab directly through a surface's panel controller. */
export function openSideChatsTab(
  panel: ExperimentalPanelController,
  target?: SideChatTabTarget,
): boolean {
  return panel.openTab(target ? { tab: SIDE_CHATS_TAB, target } : { tab: SIDE_CHATS_TAB });
}
