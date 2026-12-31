import {
  pushDispatchToast,
  type BatchFailedThread,
  type BatchLaunchedThread,
} from "../toasts/toast-store";
import type { StartThreadsResult } from "../../contract/new-thread";
import { fanoutTargetKey } from "./store";
import type { FanoutModelTarget } from "../../core/fanout";

export interface BatchOutcomeSummary {
  launched: BatchLaunchedThread[];
  failed: BatchFailedThread[];
  errorSummary: string | null;
}

export function summarizeBatchResult(
  result: StartThreadsResult,
  targets: readonly FanoutModelTarget[],
): BatchOutcomeSummary {
  const labels = new Map(
    targets.map((target) => [fanoutTargetKey(target.providerId, target.model), target.label]),
  );
  const launched: BatchLaunchedThread[] = [];
  const failed: BatchFailedThread[] = [];

  for (const item of result.results) {
    const label = labels.get(fanoutTargetKey(item.providerId, item.model)) ?? item.model;
    if (item.threadId) {
      launched.push({
        threadId: item.threadId,
        providerId: item.providerId,
        model: item.model,
        label,
      });
    } else {
      failed.push({
        providerId: item.providerId,
        model: item.model,
        label,
        error: item.error ?? "Failed to start thread.",
      });
    }
  }

  const errorSummary =
    failed.length === 0 ? null : failed.map((item) => `${item.label}: ${item.error}`).join("; ");

  return { launched, failed, errorSummary };
}

export function reportBatchResultToast(
  summary: BatchOutcomeSummary,
  options: { background: boolean },
): void {
  pushDispatchToast({
    kind: "batch-result",
    background: options.background,
    launched: summary.launched,
    failed: summary.failed,
  });
}
