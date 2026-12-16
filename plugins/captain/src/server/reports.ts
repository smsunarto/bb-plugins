import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { activeTasksTag, crewTag } from "../contract/rpc.ts";
import { isNotFound } from "./audience.ts";
import type { CommandDeps } from "./commands/deps.ts";
import { steer, firstLine } from "./crew.ts";
import { withDeadline } from "./deadline.ts";
import { sendPush } from "./push.ts";
import { NOTICE, type CrewReport, type OwnedReport, type ReportDelivery } from "./store.ts";

/**
 * The wake of a report posted with `bb captain report`, sent by Captain
 * itself. It extends the wake Tasks sends for `bb tasks comment
 * --notify-parent`: the same line plus an exact report token, sent into the Captain thread as the crew
 * thread with `steer-if-active`, and the same attempt cap and backoff before
 * the report turns `undeliverable`. The difference is that the Captain it wakes
 * is the one the report was posted for, found when the report is posted, not
 * the reporter's bb parent read at each attempt.
 *
 * Each send first claims its turn in `crew_reports` by moving the report's
 * `next_attempt_at` on, so the command's own send and the background check's
 * retries never send at once. A send counts toward the cap only once it
 * finishes; one cut off by a reload writes nothing more and is retried.
 */

/** Sends of a wake before the report turns undeliverable; Tasks' cap for its wakes. */
export const REPORT_MAX_ATTEMPTS = 6;
/** Wait after the nth send; the last delay repeats. Tasks' backoff for its wakes. */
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

/** A report's summary line: its first non-blank line, cut as Tasks cuts it. */
export function reportFirstLine(body: string): string {
  return firstLine(body).slice(0, FIRST_LINE_MAX_LENGTH);
}

/** `[tasks] KEY first line · thr_x Preset`, followed by the stored lookup token. */
export function wakeLine(input: {
  token: string;
  taskKey: string;
  body: string;
  threadId: string;
  presetName: string | null;
}): string {
  return [
    `[tasks] ${input.taskKey} ${reportFirstLine(input.body)}`,
    input.presetName === null ? input.threadId : `${input.threadId} ${input.presetName}`,
    "report " + input.token,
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
    const parent = await bb.sdk.threads.get({ threadId: target, signal });
    if ((parent.deletedAt ?? null) !== null) {
      return { kind: "undeliverable", reason: `parent thread ${target} is deleted` };
    }
    if ((parent.archivedAt ?? null) !== null) {
      return { kind: "undeliverable", reason: `parent thread ${target} is archived` };
    }
    // The last point an abort stops the send; once it is sent, it is delivered.
    signal.throwIfAborted();
    try {
      await steer(bb, target, report.wakeText, report.threadId);
    } catch (error) {
      if (sdkErrorCode(error) !== "parent_thread_invalid") throw error;
      signal.throwIfAborted();
      await steer(bb, target, report.wakeText, null);
    }
    return { kind: "delivered" };
  } catch (error) {
    if (signal.aborted) throw error;
    if (sdkErrorCode(error) === "thread_not_found" || isNotFound(error)) {
      return { kind: "undeliverable", reason: `thread ${target} was not found` };
    }
    return { kind: "failed", error: (error as Error).message };
  }
}

/** Refresh the Captain's crew and task reads after a report's delivery changes. */
export function refreshReportReads(bb: Pick<BbPluginApi, "rpc" | "log">, captainId: string): void {
  try {
    bb.rpc.experimental_invalidate([crewTag(captainId), activeTasksTag(captainId)]);
  } catch (error) {
    bb.log.warn(`report reads not refreshed: ${(error as Error).message}`);
  }
}

/**
 * Push "Report not delivered" once per report comment, claimed in `notices`.
 * The one push for both paths: a Captain-sent wake that settles undeliverable,
 * and a Tasks wake the check reads as undeliverable.
 */
export async function pushReportUndeliverable(
  deps: Pick<CommandDeps, "bb" | "store" | "now">,
  report: { commentId: string; taskKey: string; threadId: string; captainId: string },
  reason: string,
): Promise<void> {
  if (!deps.store.claimNotice(NOTICE.undeliverablePush(report.commentId), deps.now())) return;
  const name = deps.store.captain(report.captainId)?.name;
  const warning = await sendPush(deps.bb, {
    title: `Report not delivered: ${report.taskKey}`,
    body: `${name === undefined ? "" : `${name} Captain · `}${report.threadId} · ${reason}`,
    threadId: report.captainId,
  });
  if (warning !== null) deps.bb.log.warn(warning);
}

async function settle(
  deps: ReportDeps,
  report: OwnedReport,
  delivery: { state: "delivered" | "undeliverable" | "pending"; reason?: string },
  sent: boolean,
): Promise<ReportDelivery | null> {
  const settled = deps.store.settleReport(report.id, delivery, deps.now(), sent);
  if (settled && delivery.state === "undeliverable" && report.commentId !== null) {
    await pushReportUndeliverable(
      deps,
      { ...report, commentId: report.commentId },
      delivery.reason ?? "unknown",
    );
  }
  return deps.store.crewReport(report.id)?.delivery ?? null;
}

/**
 * Make the next send of a report's wake, if one is owed and due. Returns the
 * delivery as it stands afterwards. A failed send stays `pending` and wakes
 * the background check, which retries it; the send that reaches the cap turns
 * it `undeliverable` and pushes. An abort of `signal` rejects and writes
 * nothing after the claim, so the send is retried later and not counted.
 */
export async function deliverReport(
  deps: ReportDeps,
  report: OwnedReport,
  signal?: AbortSignal,
): Promise<ReportDelivery | null> {
  if (report.delivery?.state !== "pending") return report.delivery;
  const now = deps.now();
  if (report.nextAttemptAt !== null && report.nextAttemptAt > now) return report.delivery;
  // The send that reaches the cap settles undeliverable, so a pending wake is always under it.
  const attempt = report.attempts + 1;
  if (!deps.store.claimReportAttempt(report, now + retryDelayMs(attempt))) {
    return deps.store.crewReport(report.id)?.delivery ?? null;
  }
  let outcome: Outcome;
  try {
    // Only the deadline races the send: an abort reaches its reads, and a send
    // that lands while the signal aborts still comes back as delivered.
    outcome = await withDeadline(
      (sig) => send(deps.bb, report, signal === undefined ? sig : AbortSignal.any([sig, signal])),
      ATTEMPT_DEADLINE_MS,
    );
  } catch (error) {
    // Cut off before an outcome: nothing is written, and the send is retried after its lease.
    if (signal?.aborted) throw error;
    outcome = { kind: "failed", error: (error as Error).message };
  }
  // Once the outcome is in hand it is settled even if the signal aborted since:
  // dropping a delivered send would leave it pending and wake the Captain twice.
  switch (outcome.kind) {
    case "delivered":
      return await settle(deps, report, { state: "delivered" }, true);
    case "undeliverable":
      return await settle(deps, report, { state: "undeliverable", reason: outcome.reason }, true);
    case "failed":
      deps.bb.log.warn(
        `wake for ${report.taskKey} report ${report.id} failed (attempt ${attempt}): ${outcome.error}`,
      );
      if (attempt >= REPORT_MAX_ATTEMPTS) {
        return await settle(
          deps,
          report,
          { state: "undeliverable", reason: `gave up after ${attempt} attempts: ${outcome.error}` },
          true,
        );
      }
      deps.wakeCheck();
      return await settle(deps, report, { state: "pending", reason: outcome.error }, true);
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
    refreshReportReads(deps.bb, report.captainId);
  }
}

/** Whether a report is one Captain posted and wakes for. */
export function isOwnedReport(report: CrewReport | OwnedReport): report is OwnedReport {
  return "wakeText" in report;
}
