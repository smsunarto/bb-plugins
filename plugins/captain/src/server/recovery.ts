import { isNotFound } from "./audience.ts";
import { cliCommand } from "@get-bb/plugin-sdk";
import { JSON_OPTION, type CommandDeps } from "./commands/deps.ts";
import { isActive, listChildren, steer } from "./crew.ts";
import { mapLimit } from "./deadline.ts";
import { Refusal, refuseWith } from "./output.ts";
import { NO_CREW_WORK, PENDING_QUEUE_STATES, wakeToken } from "./routines.ts";
import { readStopped } from "./stopped.ts";
import type { OwedReason } from "./store/recovery.ts";

const REPORT_NOTICE =
  "Maintenance ended. Check report delivery and retry a freeze-refused bb captain report only if still unposted.";

/** A live Captain's crew, at rest, whose report maintenance may have refused or held. */
async function owingReports({ bb, store }: CommandDeps): Promise<string[]> {
  const owing: string[] = [];
  for (const { threadId } of store.liveCaptains()) {
    const roles = new Map(store.crewRolesOf(threadId).map((r) => [r.threadId, r]));
    for (const t of await listChildren(bb, threadId, false)) {
      const { activity } = t;
      if (
        isActive(t.status) ||
        t.status === "error" ||
        t.queuedWork !== "none" ||
        t.hasPendingInteraction ||
        activity.activeBackgroundAgentCount +
          activity.activeBackgroundCommandCount +
          activity.activeWorkflowCount >
          0
      )
        continue;
      const due = roles.get(t.id)?.reportDueSince ?? null;
      if (
        (due !== null && store.recovery.lastReportAt(t.id) < due) ||
        store.recovery.hasPendingReport(t.id)
      )
        owing.push(t.id);
    }
  }
  return owing;
}

/**
 * After maintenance: remind the crew that still owe a report, and fire each
 * routine once whose schedule it skipped. Safe to run again: each notice and
 * catch-up is sent once, even when a run dies between the send and its record.
 */
async function recover(d: CommandDeps) {
  const { enabled, at } = d.store.maintenance();
  if (enabled)
    refuseWith("Captain is still in maintenance", "run bb captain maintenance off first");
  const sent: string[] = [];
  const stopped: string[] = [];
  // Maintenance never ran on this server.
  if (at === null) return { sent, stopped, resumed: [] };
  await mapLimit(await owingReports(d), 4, async (id) => {
    // Crew the user stopped hears on the first recover after they continue it.
    // Unread counts as stopped; one bb no longer has is `deliver`'s to settle.
    if (await readStopped(d.bb, id).catch((error) => !isNotFound(error))) stopped.push(id);
    else
      await deliver(d, id, `report:${at}`, REPORT_NOTICE, async (text) => {
        await steer(d.bb, id, text, null);
        sent.push(id);
      });
  });
  return { sent, stopped, resumed: await resumeSchedules(d) };
}

// A send can succeed just before the acknowledgement transaction fails.
// Only events newer than our durable pre-send cursor can prove that receipt.
async function received(
  d: CommandDeps,
  threadId: string,
  token: string,
  after: number,
  priorQueued: Set<string>,
) {
  const api = d.bb.sdk.threads;
  const needle = JSON.stringify(token).slice(1, -1);
  const contains = (rows: unknown) => JSON.stringify(rows).includes(needle);
  const queued = await api.queuedMessages.list({ threadId });
  if (
    queued.some(
      (row) =>
        !priorQueued.has(row.id) && PENDING_QUEUE_STATES.has(row.state) && contains(row.content),
    )
  )
    return true;
  const signal = AbortSignal.timeout(10000);
  for (;;) {
    const page = await api.events.list({
      threadId,
      order: "asc",
      limit: "100",
      signal,
      ...(after >= 0 ? { afterSeq: String(after) } : {}),
    });
    if (contains(page)) return true;
    if (page.length < 100) return false;
    const last = page.at(-1)!.seq;
    if (last <= after) throw new Error(`non-advancing recovery cursor ${threadId}`);
    after = last;
  }
}

async function deliver(
  d: CommandDeps,
  id: string,
  kind: string,
  message: string,
  send: (message: string) => Promise<void>,
): Promise<boolean> {
  const j = d.store.recovery;
  const prior = j.notice(id, kind);
  if (prior?.ack_at != null) return false;
  let remembered = Boolean(prior);
  try {
    if (prior) {
      if (
        await received(
          d,
          id,
          prior.message,
          prior.after_seq,
          new Set<string>(JSON.parse(prior.prior_queued)),
        )
      ) {
        j.ack(id, kind);
        return false;
      }
    } else {
      const queued = await d.bb.sdk.threads.queuedMessages.list({ threadId: id });
      const latest = await d.bb.sdk.threads.events.list({
        threadId: id,
        order: "desc",
        limit: "1",
        signal: AbortSignal.timeout(10000),
      });
      j.remember(
        id,
        kind,
        message,
        latest[0]?.seq ?? -1,
        queued.map((r) => r.id),
      );
      remembered = true;
    }
    await send(prior?.message ?? message);
  } catch (error) {
    if (!isNotFound(error)) throw error;
    if (!remembered) j.remember(id, kind, message, -1, []);
    j.ack(id, kind);
    return false;
  }
  j.ack(id, kind);
  return true;
}

/**
 * Fire each routine once whose schedule was skipped for `reason`, unless its Captain is still moving.
 * One that cannot fire yet does not hold back the others.
 */
export async function resumeSchedules(d: CommandDeps, reason?: OwedReason) {
  const resumed: string[] = [];
  if (d.store.maintenance().enabled) return resumed;
  d.store.recovery.ackConsumedSchedules();
  const failures: unknown[] = [];
  for (const r of d.store.recovery.missedSchedules(reason)) {
    if (d.store.isMoving(r.captainId)) continue;
    const kind = `routine:${r.id}:${r.missedRunId}`;
    await deliver(d, r.captainId, kind, wakeToken(r.id), async () => {
      const result = await d.routines.fire(r.id, { automationId: r.automationId, runId: null });
      if (result.state === "skipped") {
        // The sweep ran and found nothing to wake its Captain for, which settles the missed run.
        if (result.run.reason === NO_CREW_WORK) return;
        // No send took place. An earlier queued wake may enter history before the next try.
        d.store.recovery.forget(r.captainId, kind);
        throw new Error(`retry skipped routine ${r.id}`);
      }
      resumed.push(r.id);
    }).catch((error: unknown) => failures.push(error));
  }
  if (failures.length) throw failures[0];
  return resumed;
}

export function recoverCommand(d: CommandDeps) {
  return cliCommand({
    summary: "After maintenance, remind crew that owe a report and fire each missed routine once",
    options: { json: JSON_OPTION },
    async run(input) {
      const data = await d.store.recovery
        .exclusive(() => recover(d))
        .catch((error: unknown) => {
          if (error instanceof Refusal) throw error;
          refuseWith(String(error), "check bb captain maintenance status, then run it again");
        });
      return {
        exitCode: 0,
        stdout: JSON.stringify(data, null, input.options.json ? 0 : 2) + "\n",
      };
    },
  });
}
