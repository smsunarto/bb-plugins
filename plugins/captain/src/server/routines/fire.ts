/**
 * One run of a routine: its automation's script calls `bb captain routine
 * fire`, which guards the run and sends the Captain one message.
 */
import { Effect, Result } from "effect";
import { errorMessage } from "../../core/errors.ts";
import type { Routine, RoutineRun, RoutineRunTrigger } from "../../core/routines.ts";
import { isMissing } from "../automations-client.ts";
import { attempt, call, orFail, toItsEnd, within, type Work } from "../effects.ts";
import { resolveDrivePath } from "../drive.ts";
import { refusal } from "../output.ts";
import { sweepFor } from "../sweeps.ts";
import {
  boundedThread,
  changed,
  getCaptainThread,
  lockRoutine,
  requireActive,
  requireAvailable,
  type Ctx,
  type DeliveryRecord,
} from "./state.ts";
import { scheduleCleanup } from "./upkeep.ts";

/** A test run's claim is dropped after this, in case its fire never came. */
const TEST_RUN_TTL_MS = 24 * 60 * 60_000;
/** Why a crew sweep that found nothing for the Captain to judge was skipped. */
export const NO_CREW_WORK = "no crew work needs it";

/** Queue rows still waiting to reach the Captain; `failed_exhausted` never will. */
export const PENDING_QUEUE_STATES: ReadonlySet<string> = new Set([
  "queued",
  "scheduled",
  "waiting",
  "claimed",
  "failed_retrying",
]);

/** The routine's wake line: built here, not in `routine.md`, so the skip rule cannot drift from it. */
export function wakeToken(routineId: string): string {
  return `[captain] routine ${routineId} `;
}

export type FireResult = { state: "sent" | "queued" | "skipped"; run: RoutineRun };

/** The automation run that asks for the wake. */
export type FiredBy = { automationId: string; runId: string | null };

function recordRun(
  c: Ctx,
  { routine, run }: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
): RoutineRun {
  const recorded = c.store.recordRoutineRun({ ...run, status, reason });
  changed(c, routine.captainId);
  return recorded;
}

/** Why the Captain's queue holds the wake back, or null when nothing does. */
const queueBlock = (c: Ctx, routine: Routine): Effect.Effect<string | null> =>
  boundedThread(
    c,
    call(() => c.bb.sdk.threads.queuedMessages.list({ threadId: routine.captainId })),
    "reading the queue",
  ).pipe(
    Effect.map((rows) => {
      const token = wakeToken(routine.id);
      const waits = rows.some(
        (row) =>
          PENDING_QUEUE_STATES.has(row.state) &&
          row.content.some((part) => part.type === "text" && part.text.startsWith(token)),
      );
      return waits ? "previous run still queued" : null;
    }),
    orFail,
    Effect.catch((error) =>
      Effect.sync(() => {
        c.bb.log.warn(
          `queue of ${routine.captainId} not read for ${routine.id}: ${errorMessage(error)}`,
        );
        return "queue unreadable";
      }),
    ),
  );

/** Refuse, and pause or remove the routines, when the Captain's thread is archived or gone. */
const requireLiveCaptain = Effect.fnUntraced(function* (
  c: Ctx,
  delivery: DeliveryRecord,
): Effect.fn.Return<void, Error> {
  const { captainId } = delivery.routine;
  const captain = c.store.captain(captainId);
  const thread = yield* getCaptainThread(c, captainId).pipe(
    Effect.catch((error) =>
      Effect.gen(function* () {
        yield* requireActive(c);
        if (isMissing(error)) return null;
        // Recorded, so a spent one-shot shows as missed with this reason.
        recordRun(c, delivery, "failed", errorMessage(error));
        return yield* Effect.fail(error);
      }),
    ),
  );
  yield* requireActive(c);
  if (captain === null || thread === null || thread.deletedAt != null) {
    recordRun(c, delivery, "failed", "Captain deleted");
    scheduleCleanup(c, captainId, "remove");
    return yield* refusal(`${captainId} was deleted`, "its routines are removed");
  }
  if (captain.archivedAt !== null || thread.archivedAt !== null) {
    recordRun(c, delivery, "failed", "Captain archived");
    scheduleCleanup(c, captainId, "pause");
    return yield* refusal(
      `${captain.name} Captain is archived`,
      "its routines are paused; unarchive it and resume them",
    );
  }
});

/** False only when a default crew sweep read the crew and found nothing for the Captain to judge. */
const hasWork = (c: Ctx, routine: Routine): Effect.Effect<boolean> => {
  const sweep = sweepFor(routine.instruction);
  if (sweep === undefined) return Effect.succeed(true);
  return sweep(c, routine.captainId).pipe(
    within(c.threadDeadlineMs),
    orFail,
    Effect.catch((error) =>
      Effect.sync(() => {
        c.bb.log.warn(`crew not read for ${routine.id}, so it runs: ${errorMessage(error)}`);
        return true;
      }),
    ),
  );
};

/** The instruction with each `drive:` path resolved. Throws why a path cannot be. */
const resolveInstruction = (c: Ctx, routine: Routine): string =>
  routine.instruction.replace(
    /(?<![\w/])drive:([^\s"'\x60<>()[\]{},;!?]+)/gu,
    (_, token: string) => {
      const root = c.driveDir(routine.captainId);
      if (!root) throw new Error("Drive unavailable");
      if (token === "." || token === "./") return root;
      if (token === "./.") return root + ".";
      // Leave sentence punctuation outside the path, preserving ".." for validation.
      const period = /[^./]\.$/u.test(token);
      return period
        ? resolveDrivePath(root, token.slice(0, -1)) + "."
        : resolveDrivePath(root, token);
    },
  );

/**
 * Record how a send ended through the newest loaded instance. The watcher can
 * stop Captain before loading the replacement, so with none loaded this keeps
 * both the outcome and the in-flight claim until the replacement can record it.
 */
const recordSettled = (
  c: Ctx,
  delivery: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
): Work<RoutineRun | null> =>
  Effect.suspend(() => {
    delivery.run.at = c.now();
    const record = [...c.deliveries.recorders].at(-1);
    if (record !== undefined) return attempt(() => record(delivery, status, reason));
    return Effect.callback<RoutineRun | null, Error>((resume) => {
      c.deliveries.waiting.push((late) => resume(attempt(() => late(delivery, status, reason))));
    });
  });

/**
 * Send the wake and record how that ended, then give up the claim. The send and
 * its record run to their end however long bb takes; fire waits only so long.
 */
const sendWake = Effect.fnUntraced(function* (
  c: Ctx,
  delivery: DeliveryRecord,
  text: string,
  release: () => void,
): Effect.fn.Return<FireResult, Error> {
  const { routine } = delivery;
  const outcome = call(() =>
    c.bb.sdk.threads.send({
      threadId: routine.captainId,
      mode: "queue-if-active",
      input: [{ type: "text", text, mentions: [] }],
    }),
  ).pipe(
    Effect.match({
      onSuccess: ({ delivery: mode }) => ({
        status: mode === "queued" ? ("queued" as const) : ("sent" as const),
        reason: null,
      }),
      onFailure: (error) => ({ status: "failed" as const, reason: errorMessage(error) }),
    }),
    Effect.flatMap(({ status, reason }) =>
      Effect.map(recordSettled(c, delivery, status, reason), (run) => ({ status, reason, run })),
    ),
    Effect.ensuring(Effect.sync(release)),
    toItsEnd,
  );
  const settled = yield* boundedThread(c, outcome, "sending the wake").pipe(
    Effect.catch((error) =>
      refusal(
        `no answer yet: ${errorMessage(error)}`,
        "Captain records the run when bb answers; runs until then are skipped",
      ),
    ),
  );
  if (settled.status === "failed")
    return yield* refusal(`not sent to the Captain: ${settled.reason}`, "the next run tries again");
  if (settled.run === null)
    return yield* refusal(
      `routine ${routine.id} was retired during delivery`,
      "bb captain routine list",
    );
  return { state: settled.status, run: settled.run };
});

/** Guard one run and wake the Captain with it, or record why it was skipped. */
export const fire = (c: Ctx, routineId: string, firedBy: FiredBy): Work<FireResult> =>
  lockRoutine(
    c,
    routineId,
    Effect.gen(function* () {
      yield* requireActive(c);
      const routine = c.store.routine(routineId);
      if (routine === null)
        return yield* refusal(
          `no routine ${routineId}`,
          "nothing to run; Captain deletes the automation on its next start",
        );
      yield* requireAvailable(c, routine.captainId);
      if (firedBy.automationId !== routine.automationId)
        return yield* refusal(
          `automation ${firedBy.automationId || "(none)"} no longer schedules ${routine.id}`,
          "nothing to run; Captain deletes the stale automation on its next start",
        );
      const { runId } = firedBy;
      const isTest = runId !== null && c.store.takeTestRun(runId, c.now() - TEST_RUN_TTL_MS);
      const trigger: RoutineRunTrigger = isTest ? "test" : "schedule";
      const delivery: DeliveryRecord = {
        routine,
        run: {
          routineId: routine.id,
          trigger,
          at: c.now(),
          ...(isTest ? { automationRunId: runId } : {}),
        },
      };
      const skip = (reason: string): FireResult => ({
        state: "skipped",
        run: recordRun(c, delivery, "skipped", reason),
      });
      if (c.store.maintenance().enabled) return skip("Captain maintenance");
      yield* requireLiveCaptain(c, delivery);
      if (!isTest && !(yield* hasWork(c, routine))) return skip(NO_CREW_WORK);
      yield* requireActive(c);
      const { pending, forgetWhenIdle } = c.deliveries;
      if (pending.has(routine.id)) return skip("previous delivery in flight");
      const instruction = yield* Effect.result(attempt(() => resolveInstruction(c, routine)));
      if (Result.isFailure(instruction)) return skip(errorMessage(instruction.failure));
      const wakeId = crypto.randomUUID();
      delivery.run.wakeId = wakeId;
      const wake = `${wakeToken(routine.id)}${JSON.stringify(routine.name)} · ${isTest ? "test" : "scheduled"}`;
      const text = `${wake} · run ${wakeId}\n\n${c.files.read("routine", {
        id: routine.id,
        instruction: instruction.success,
        why: isTest ? "as a test run" : "on its schedule",
      })}`;
      // Claim before reading the queue, so reload cannot create a second reader
      // with the same empty snapshot. Keep the claim through the send's settlement.
      const release = () => {
        pending.delete(routine.id);
        forgetWhenIdle();
      };
      pending.add(routine.id);
      const blocked = yield* queueBlock(c, routine).pipe(
        Effect.tap(() => requireActive(c)),
        Effect.onError(() => Effect.sync(release)),
      );
      if (blocked !== null) {
        release();
        return skip(blocked);
      }
      delivery.wake = text;
      return yield* sendWake(c, delivery, text, release);
    }),
  );
