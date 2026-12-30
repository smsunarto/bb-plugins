import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { heldLine } from "./held.ts";
import { isThreadWorking } from "./lifecycle.ts";

export type ActiveSection = "next-action" | "waiting";

/**
 * The active section whose next move can change the thread.
 *
 * A pending interaction always needs the user, even when background work is
 * still live. Otherwise the user waits only while the agent is working, or
 * while its next turn waits in line (`holdThread`).
 */
export function activeSectionFor(thread: PluginSidebarThread): ActiveSection {
  return thread.hasPendingInteraction || !isThreadWorking(thread) ? "next-action" : "waiting";
}

/** The thread waits on an answer: a question, an approval, a form. */
export function asksUser(thread: PluginSidebarThread): boolean {
  return thread.hasPendingInteraction || thread.indicator === "waiting-for-input";
}

/**
 * The thread as one whose next turn bb's concurrency limit holds: at work, with
 * nothing for the user to do, whatever its last turn left. A question it asks,
 * or work it already does, speaks first, and leaves it as it is.
 */
export function holdThread(thread: PluginSidebarThread, reason: string): PluginSidebarThread {
  if (asksUser(thread) || isThreadWorking(thread)) return thread;
  const held = { heldReason: reason, indicatorLabel: heldLine(reason) };
  return { ...thread, ...held, indicator: "queued-waiting" };
}

/** What speaks for a thread over its own blocked mark: a question, a failed turn, live or held work. */
export function outranksBlocked(thread: PluginSidebarThread): boolean {
  return asksUser(thread) || thread.indicator === "unread-error" || isThreadWorking(thread);
}

/**
 * The row that should receive focus when the active thread leaves its section.
 *
 * Prefer the row below it. When the settled row was last, use the row above so
 * focus still leaves the archived thread. A settle from an unfocused row must
 * not move the user's current thread.
 */
export function nextThreadIdAfterSettle<T extends { readonly id: string }>(
  sectionThreads: readonly T[],
  settledThreadId: string,
  activeThreadId: string | null,
): string | null {
  if (settledThreadId !== activeThreadId) return null;
  const settledIndex = sectionThreads.findIndex((thread) => thread.id === settledThreadId);
  if (settledIndex === -1) return null;
  return sectionThreads[settledIndex + 1]?.id ?? sectionThreads[settledIndex - 1]?.id ?? null;
}

/**
 * Picks the next visible thread id in the Next Action shelf after
 * `excludeThreadId`, or the first Next Action thread if `excludeThreadId` is
 * omitted or absent from the list. When `excludeThreadId` is last in the list,
 * falls back to the preceding thread so the caller advances away from it, or
 * `null` when no other Next Action thread exists.
 */
export function pickNextActionThreadId(
  orderedIds: readonly string[],
  excludeThreadId?: string,
): string | null {
  if (orderedIds.length === 0) return null;
  if (!excludeThreadId) return orderedIds[0] ?? null;
  const index = orderedIds.indexOf(excludeThreadId);
  if (index === -1) return orderedIds[0] ?? null;
  return orderedIds[index + 1] ?? orderedIds[index - 1] ?? null;
}

export function effectiveParentThreadId(
  thread: Pick<PluginSidebarThread, "originKind" | "parentThreadId">,
): string | null {
  return thread.originKind === "fork" ? null : thread.parentThreadId;
}

/**
 * The parent of one thread, or null when the thread is a root, when the id is
 * unknown, or when the parent row is gone (deleted). The parent may be
 * archived or in another project: the flat list hides those, but the child
 * still needs a way back to them.
 */
export function parentOf(
  threads: readonly PluginSidebarThread[],
  threadId: string,
): PluginSidebarThread | null {
  const thread = threads.find((candidate) => candidate.id === threadId);
  const parentThreadId = thread ? effectiveParentThreadId(thread) : null;
  if (!parentThreadId) return null;
  return threads.find((candidate) => candidate.id === parentThreadId) ?? null;
}

/** The children of one thread, oldest first (the order they were spawned). */
export function childrenOf(
  threads: readonly PluginSidebarThread[],
  parentThreadId: string,
): PluginSidebarThread[] {
  return threads
    .filter((thread) => effectiveParentThreadId(thread) === parentThreadId)
    .sort((left, right) => left.createdAt - right.createdAt);
}
