import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeTasksTag, crewTag, sinceTag } from "../contract/rpc.ts";
import { isNotFound } from "./audience.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { withDeadline } from "./deadline.ts";
import type { CrewReport, OwnedReport, ReportDelivery } from "./store.ts";

/**
 * The wake of a report posted with `bb captain report`, sent by Captain
 * itself. It matches the wake Tasks sends for `bb tasks comment
 * --notify-parent`: the same line, sent into the Captain thread as the crew
 * thread with `steer-if-active`, and the same attempt cap and backoff before
 * the report turns `undeliverable`. The difference is that the Captain it wakes
 * is the one the report was posted for, found when the report is posted, not
 * the reporter's bb parent read at each attempt.
 *
 * Each attempt first claims its send in `crew_reports`, so the command's own
 * send and the background check's retries never send one attempt twice.
 */

/** Sends of a wake before the report turns undeliverable; Tasks' cap for its wakes. */
export const REPORT_MAX_ATTEMPTS = 6;
/** Wait after the nth failed send; the last delay repeats. Tasks' backoff for its wakes. */
export const REPORT_BACKOFF_MS = [1, 2, 5, 15].map((minutes) => minutes * 60_000);
/** One attempt's reads and send, shorter than the first retry so no second claim overlaps it. */
const ATTEMPT_DEADLINE_MS = 30_000;
/** How many due wakes one check pass sends. */
const DUE_PER_PASS = 50;
const FIRST_LINE_MAX_LENGTH = 200;

type ReportDeps = Pick<CommandDeps, "bb" | "store" | "now" | "wakeCheck">;

function retryDelayMs(attempt: number): number {
  return REPORT_BACKOFF_MS[Math.min(attempt, REPORT_BACKOFF_MS.length) - 1] ?? 60_000;
}

/** A report's summary line: its first non-blank line, trimmed and cut as Tasks cuts it. */
export function reportFirstLine(body: string): string {
  const line = body.split("\n").find((entry) => entry.trim() !== "") ?? "";
  return line.trim().slice(0, FIRST_LINE_MAX_LENGTH);
}

/** `[tasks] KEY first line · thr_x Preset`, byte for byte the line Tasks wakes with. */
export function wakeLine(input: {
  taskKey: string;
  body: string;
  threadId: string;
  presetName: string | null;
}): string {
  return [
    `[tasks] ${input.taskKey} ${reportFirstLine(input.body)}`,
    input.presetName === null ? input.threadId : `${input.threadId} ${input.presetName}`,
  ].join(" · ");
}

function sdkErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

type Outcome =
  | { kind: "delivered" }
  | { kind: "undeliverable"; reason: string }
  | { kind: "failed"; error: string };

/**
 * Send the wake as the reporting thread, so the Captain reads it as that
 * thread's message. bb refuses a sender it no longer accepts before it sends
 * anything, so resending without one cannot deliver twice.
 */
async function send(
  bb: Pick<BbPluginApi, "sdk">,
  report: OwnedReport,
  signal: AbortSignal,
): Promise<Outcome> {
  const target = report.captainId;
  try {
    const parent = await bb.sdk.threads.get({ threadId: target });
    if ((parent.deletedAt ?? null) !== null) {
      return { kind: "undeliverable", reason: `parent thread ${target} is deleted` };
    }
    if ((parent.archivedAt ?? null) !== null) {
      return { kind: "undeliverable", reason: `parent thread ${target} is archived` };
    }
    signal.throwIfAborted();
    const args = {
      threadId: target,
      input: [{ type: "text" as const, text: report.wakeText, mentions: [] }],
      mode: "steer-if-active" as const,
    };
    try {
      await bb.sdk.threads.send({ ...args, senderThreadId: report.threadId });
    } catch (error) {
      if (sdkErrorCode(error) !== "parent_thread_invalid") throw error;
      signal.throwIfAborted();
      await bb.sdk.threads.send(args);
    }
    return { kind: "delivered" };
  } catch (error) {
    if (sdkErrorCode(error) === "thread_not_found" || isNotFound(error)) {
      return { kind: "undeliverable", reason: `thread ${target} was not found` };
    }
    return { kind: "failed", error: (error as Error).message };
  }
}

/** Refresh the Captain's crew, task and Since you left reads after a report changes. */
export function refreshReportReads(bb: Pick<BbPluginApi, "rpc" | "log">, captainId: string): void {
  try {
    bb.rpc.experimental_invalidate([
      crewTag(captainId),
      activeTasksTag(captainId),
      sinceTag(captainId),
    ]);
  } catch (error) {
    bb.log.warn(`report reads not refreshed: ${(error as Error).message}`);
  }
}

/**
 * Make the next send of a report's wake, if one is owed and due. Returns the
 * delivery as it stands afterwards. A failed send stays `pending` and wakes
 * the background check, which retries it; the send that reaches the cap turns
 * it `undeliverable`.
 */
export async function deliverReport(
  deps: ReportDeps,
  report: OwnedReport,
  signal?: AbortSignal,
): Promise<ReportDelivery | null> {
  const current = () => deps.store.crewReport(report.id)?.delivery ?? null;
  if (report.delivery?.state !== "pending") return report.delivery;
  if (report.nextAttemptAt !== null && report.nextAttemptAt > deps.now()) return report.delivery;
  const settle = (delivery: {
    state: "delivered" | "undeliverable" | "pending";
    reason?: string;
  }) => {
    deps.store.settleReport(report.id, delivery, deps.now());
    refreshReportReads(deps.bb, report.captainId);
    return current();
  };
  if (report.attempts >= REPORT_MAX_ATTEMPTS) {
    const last = report.delivery.reason === undefined ? "" : `: ${report.delivery.reason}`;
    return settle({
      state: "undeliverable",
      reason: `gave up after ${report.attempts} attempts${last}`,
    });
  }
  const attempt = report.attempts + 1;
  if (
    !deps.store.claimReportAttempt(report.id, report.attempts, deps.now() + retryDelayMs(attempt))
  ) {
    return current();
  }
  const outcome = await withDeadline(
    (sig) => send(deps.bb, report, sig),
    ATTEMPT_DEADLINE_MS,
    signal,
  ).catch((error: unknown): Outcome => ({ kind: "failed", error: (error as Error).message }));
  switch (outcome.kind) {
    case "delivered":
      return settle({ state: "delivered" });
    case "undeliverable":
      return settle({ state: "undeliverable", reason: outcome.reason });
    case "failed":
      deps.bb.log.warn(
        `wake for ${report.taskKey} report ${report.id} failed (attempt ${attempt}): ${outcome.error}`,
      );
      if (attempt >= REPORT_MAX_ATTEMPTS) {
        return settle({
          state: "undeliverable",
          reason: `gave up after ${attempt} attempts: ${outcome.error}`,
        });
      }
      deps.wakeCheck();
      return settle({ state: "pending", reason: outcome.error });
  }
}

/** One pass over the wakes whose next send is due; a send that throws never ends the pass. */
export async function retryReports(
  deps: Omit<ReportDeps, "wakeCheck">,
  signal?: AbortSignal,
): Promise<void> {
  // The check owns retries, so a failed send here does not wake it again.
  const retryDeps = { ...deps, wakeCheck: () => {} };
  for (const report of deps.store.dueReports(deps.now(), DUE_PER_PASS)) {
    signal?.throwIfAborted();
    try {
      await deliverReport(retryDeps, report, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      deps.bb.log.warn(`report ${report.id} wake not retried: ${(error as Error).message}`);
    }
  }
}

/** Whether a report is one Captain posted and wakes for. */
export function isOwnedReport(report: CrewReport | OwnedReport): report is OwnedReport {
  return "wakeText" in report;
}
