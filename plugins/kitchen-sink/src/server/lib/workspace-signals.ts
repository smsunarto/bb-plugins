import type { BbPluginApi } from "@get-bb/plugin-sdk";

import { WORKSPACE_CHANGED_CHANNEL, type WorkspaceChangedSignal } from "../../shared/contract.ts";

const RUNNING: ReadonlySet<string> = new Set(["pending", "starting", "active", "stopping"]);

/**
 * Publish thread lifecycle signals for browser completion sounds.
 */
export function registerWorkspaceSignals(bb: BbPluginApi): void {
  const publish = (
    thread: { id: string; parentThreadId: string | null },
    reason: WorkspaceChangedSignal["reason"],
  ) => {
    const signal: WorkspaceChangedSignal = {
      threadId: thread.id,
      parentThreadId: thread.parentThreadId,
      reason,
    };
    bb.realtime.publish(WORKSPACE_CHANGED_CHANNEL, signal);
  };

  /** Whether the thread's hidden advisor is still at work and will wake it with advice. */
  const waitsForAdvisor = async (threadId: string) => {
    const advisors = await bb.sdk.threads.list({
      parentThreadId: threadId,
      originPluginId: "scott-advisor",
      includeHidden: true,
      archived: false,
      limit: 5,
    });
    return advisors.some(({ status }) => RUNNING.has(status));
  };

  bb.events.on("thread.idle", async ({ thread }) => {
    // A thread that waits for its advisor has paused, not finished. Subthreads are silent anyway.
    if (thread.parentThreadId === null && (await waitsForAdvisor(thread.id).catch(() => false)))
      return;
    publish(thread, "idle");
  });
}
