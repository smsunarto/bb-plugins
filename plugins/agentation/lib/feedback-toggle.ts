import { toast } from "sonner";

import {
  activateFeedbackMode,
  feedbackModeSnapshot,
  setFeedbackModeActive,
} from "./feedback-mode.ts";
import { createRpcClient } from "./plugin-rpc.ts";
import type { rpcContract } from "../server.ts";

async function toggleToolbar(): Promise<void> {
  if (feedbackModeSnapshot()) {
    setFeedbackModeActive(false);
    return;
  }
  try {
    const rpc = createRpcClient<typeof rpcContract>("agentation");
    const { config } = await rpc.call("getConfig");
    if (!config.toolbarEnabled) await rpc.call("setToolbarEnabled", { enabled: true });
    activateFeedbackMode();
  } catch (cause) {
    toast.error("Could not start annotating", {
      description: cause instanceof Error ? cause.message : String(cause),
    });
  }
}

let toolbarToggle = Promise.resolve();

/** Turn feedback mode on or off, one toggle at a time, from any entry point. */
export function toggleFeedbackMode(): Promise<void> {
  toolbarToggle = toolbarToggle.then(toggleToolbar);
  return toolbarToggle;
}
