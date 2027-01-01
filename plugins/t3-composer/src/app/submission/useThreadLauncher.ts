import {
  experimental_useRpcMutation as useRpcMutation,
  type ComposerDraftSnapshot,
  type ComposerSelection,
  type NewThreadRequest,
} from "@get-bb/plugin-sdk/app";
import { useCallback } from "react";
import { newThreadContract } from "../../contract/new-thread";
import type { FanoutModelTarget } from "../../core/fanout";
import type { Picked } from "../../core/selection";
import { summarizeBatchResult, type BatchOutcomeSummary } from "../fanout/report-batch";

/** What a send that did not start any thread had in it. */
export interface FailedSend {
  /** Null when another composer drew the popup: bb then puts the prompt back under its key. */
  prompt: ComposerDraftSnapshot | null;
  selection: ComposerSelection;
  targets: readonly FanoutModelTarget[];
  picked: Picked;
  error: string;
}

export interface Launch {
  /** The thread to open: the only one, or the first that started. */
  threadId: string;
  /** What came of each model, when several were picked. */
  batch: BatchOutcomeSummary | null;
}

/**
 * Starts the thread of a new-thread request, or one for each of several picked models. Both the
 * popup and the New thread page start theirs here. It rejects only when no thread started.
 */
export function useThreadLauncher() {
  const { mutate: startOne } = useRpcMutation({
    contract: newThreadContract,
    method: "startThread",
  });
  const { mutate: startSeveral } = useRpcMutation({
    contract: newThreadContract,
    method: "startThreads",
  });
  return useCallback(
    async (request: NewThreadRequest, models: readonly FanoutModelTarget[]): Promise<Launch> => {
      if (models.length < 2) {
        const { threadId } = await startOne(request);
        return { threadId, batch: null };
      }
      const targets = models.map(({ providerId, model, reasoningLevel }) => ({
        providerId,
        model,
        reasoningLevel,
      }));
      const batch = summarizeBatchResult(await startSeveral({ request, targets }), models);
      const [first] = batch.launched;
      if (!first) throw new Error(batch.errorSummary ?? "Could not start threads.");
      return { threadId: first.threadId, batch };
    },
    [startOne, startSeveral],
  );
}

/** Why a launch failed, in the server's words where it has any. */
export function launchError(cause: unknown): string {
  const message = cause instanceof Error ? cause.message.trim() : "";
  return message || "Could not start the thread.";
}
