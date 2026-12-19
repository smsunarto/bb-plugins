import type { BbNavigate } from "@get-bb/plugin-sdk/app";

export interface BbGtdSidebarWindow {
  __bbGtdSidebarNextAction?: (excludeThreadId?: string) => string | null;
}

/**
 * Resolves the next "Next Action" thread ID published by `gtd-sidebar`,
 * excluding `currentThreadId` and rejecting empty or self-referential IDs.
 */
export function resolveNextActionThreadId(
  currentThreadId: string | undefined,
  win: BbGtdSidebarWindow | undefined = typeof window !== "undefined"
    ? (window as unknown as BbGtdSidebarWindow)
    : undefined,
): string | null {
  const resolver = win?.__bbGtdSidebarNextAction;
  if (typeof resolver !== "function") return null;
  try {
    const next = resolver(currentThreadId);
    if (typeof next !== "string") return null;
    const trimmed = next.trim();
    if (trimmed.length === 0 || trimmed === currentThreadId) return null;
    return trimmed;
  } catch {
    return null;
  }
}

export type AdvanceDestination =
  | { kind: "thread"; threadId: string }
  | { kind: "compose"; projectId: string | undefined };

/**
 * Navigates to the next Next Action thread after sending in an idle thread,
 * or falls back to opening a fresh New Thread draft if none remain.
 */
export function advanceAfterThreadSend(args: {
  currentThreadId: string | undefined;
  projectId: string | null | undefined;
  navigate: Pick<BbNavigate, "toThread" | "toCompose">;
  win?: BbGtdSidebarWindow;
}): AdvanceDestination {
  const nextThreadId = resolveNextActionThreadId(args.currentThreadId, args.win);
  if (nextThreadId !== null) {
    args.navigate.toThread(nextThreadId);
    return { kind: "thread", threadId: nextThreadId };
  }
  const projectId = args.projectId ?? undefined;
  args.navigate.toCompose({ projectId, focusPrompt: true });
  return { kind: "compose", projectId };
}
