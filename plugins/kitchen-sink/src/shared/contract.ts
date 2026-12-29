/**
 * Realtime channel the server publishes on when a thread's workspace may have
 * changed. The app plays the completion sound when a top-level thread becomes `idle`.
 */
export const WORKSPACE_CHANGED_CHANNEL = "workspace-changed";

export interface WorkspaceChangedSignal {
  threadId: string;
  parentThreadId: string | null;
  reason: "idle";
}

/**
 * Checks a payload as the zod schema of the same shape would. The app reads this module, and one
 * schema puts all of zod in its startup bundle.
 */
export const workspaceChangedSignalSchema = {
  safeParse(
    payload: unknown,
  ): { success: true; data: WorkspaceChangedSignal } | { success: false } {
    if (typeof payload !== "object" || payload === null) return { success: false };
    const { threadId, parentThreadId, reason, ...rest } = payload as Record<string, unknown>;
    const isId = (id: unknown) => typeof id === "string" && id !== "";
    return isId(threadId) &&
      (parentThreadId === null || isId(parentThreadId)) &&
      reason === "idle" &&
      Object.keys(rest).length === 0
      ? { success: true, data: payload as WorkspaceChangedSignal }
      : { success: false };
  },
};

/** Plugin http route (under `/api/v1/plugins/<id>/http`) that serves the turn completion sound. */
export const COMPLETION_SOUND_PATH = "/completion-sound";
