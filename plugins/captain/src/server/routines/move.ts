/** What a model switch and a move to another project do with a Captain's schedules. */
import { Effect } from "effect";
import { errorMessage } from "../../core/errors.ts";
import type { Routine } from "../../core/routines.ts";
import type { AutomationTarget } from "../automations-client.ts";
import { orFail, type Work } from "../effects.ts";
import type { Refusal } from "../output.ts";
import {
  AUTOMATIONS_CONCURRENCY,
  changed,
  isSpent,
  lockRoutine,
  makeAutomation,
  nullIfMissing,
  ownerOf,
  requireTarget,
  targetOf,
  type Ctx,
} from "./state.ts";

const FEW = { concurrency: AUTOMATIONS_CONCURRENCY };

// --- Switch model ---

/** The routines on a running schedule; fails when one's automation cannot be read. */
export const preflightSchedules = (c: Ctx, captainId: string): Work<string[]> =>
  Effect.map(
    Effect.forEach(
      c.store.routinesOf(captainId).filter((routine) => !isSpent(c, routine.schedule)),
      (routine) =>
        requireTarget(c, routine).pipe(
          Effect.flatMap((target) => c.automations.get(target)),
          Effect.map(({ enabled }) => (enabled ? [routine.id] : [])),
          Effect.mapError(
            (error) =>
              new Error(
                `Check Automation for routine ${routine.id} before switching: ${errorMessage(error)}. Repair or remove the routine first`,
                { cause: error },
              ),
          ),
        ),
      FEW,
    ),
    (ids) => ids.flat(),
  );

// Repair targets that disappeared after preflight. Replacements always start
// paused. Only the journal decides which schedules resume at the end.
const scheduleForMove = Effect.fnUntraced(function* (
  c: Ctx,
  routine: Routine,
): Effect.fn.Return<{ target: AutomationTarget; enabled: boolean }, Error> {
  const target = yield* targetOf(c, routine);
  const existing = target && (yield* nullIfMissing(c.automations.get(target)));
  if (target && existing) return { target, enabled: existing.enabled };
  const owner = yield* ownerOf(c, routine);
  const automationId = yield* makeAutomation(c, owner, routine, false);
  c.store.updateRoutine(routine.id, { automationId }, c.now());
  return { target: { projectId: owner.homeProjectId, automationId }, enabled: false };
});

const switchSchedule = Effect.fnUntraced(function* (
  c: Ctx,
  source: string,
  routineId: string,
  resume: boolean,
): Effect.fn.Return<void, Error> {
  if (c.deliveries.pending.has(routineId))
    return yield* Effect.fail(new Error(`Routine ${routineId} delivery in flight; retry`));
  const routine = c.store.routine(routineId);
  if (!routine || isSpent(c, routine.schedule)) return;
  const { target, enabled } = yield* scheduleForMove(c, routine);
  const key = "resume:" + routineId;
  if (resume) {
    if (c.store.moveStep(source, key) && !enabled) yield* c.automations.resume(target);
  } else if (enabled) {
    c.store.markMoveStep(source, key);
    yield* c.automations.pause(target);
  }
});

/** Pause a Captain's schedules for a switch, or resume the ones it paused. */
export const switchSchedules = Effect.fnUntraced(function* (
  c: Ctx,
  source: string,
  owner: string,
  resume: boolean,
  warnings?: string[],
): Effect.fn.Return<void, Error> {
  // Settle every mutation before the switch lock can be released, including
  // when one target fails. Each operation holds its own routine lock.
  const outcomes = yield* Effect.forEach(
    c.store.routinesOf(owner),
    ({ id }) =>
      Effect.match(orFail(lockRoutine(c, id, switchSchedule(c, source, id, resume))), {
        onSuccess: () => [],
        onFailure: (error) => [
          `Check routine ${id} with bb captain routine show ${id}: ${errorMessage(error)}`,
        ],
      }),
    FEW,
  );
  const failures = outcomes.flat();
  if (warnings) warnings.push(...failures);
  else if (failures[0] !== undefined) return yield* Effect.fail(new Error(failures[0]));
  changed(c, owner);
});

// --- Move to another project: bb cannot move an automation, so each routine gets a new one ---

/** How long before a routine is due a move no longer starts. */
const MOVE_MARGIN_MS = 2 * 60_000;

/** When each enabled routine runs next, and which of them a move would get in the way of now. */
export const dueForMove = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
): Effect.fn.Return<{ due: Record<string, number>; blockers: Refusal["blockers"] }, Error> {
  const due: Record<string, number> = {};
  const dueFix = c.store.isMoving(captainId)
    ? "Rerun after that time"
    : "Rerun after that time, or pause it first";
  const blockers: Refusal["blockers"] = [];
  const look = Effect.fnUntraced(function* (routine: Routine): Effect.fn.Return<void, Error> {
    const target = yield* targetOf(c, routine);
    const status = target && (yield* nullIfMissing(c.automations.get(target)));
    if (!status) return;
    const next = status.enabled ? status.nextRunAt : null;
    if (next !== null) due[routine.id] = next;
    const label = `Routine ${routine.id} ${JSON.stringify(routine.name)}`;
    if (status.lastRunStatus === "running" || c.deliveries.pending.has(routine.id))
      blockers.push({ reason: `${label} is running`, fix: "Rerun when it has ended" });
    else if (next !== null && next <= c.now() + MOVE_MARGIN_MS)
      blockers.push({ reason: `${label} is due at ${new Date(next).toISOString()}`, fix: dueFix });
  });
  yield* Effect.forEach(c.store.routinesOf(captainId), look, { ...FEW, discard: true });
  return { due, blockers };
});

/** Captain's own automations in a project for `captainId`'s routines, other than the ones they use. */
const otherAutomations = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
  projectId: string,
  warnings?: string[],
): Effect.fn.Return<{ automationId: string; routineId: string }[], Error> {
  const current = new Map(c.store.routinesOf(captainId).map((r) => [r.id, r.automationId]));
  const others = (yield* c.automations.listRoutineAutomations(projectId)).filter(
    (row) => current.has(row.routineId) && current.get(row.routineId) !== row.automationId,
  );
  // One the user made or changed is never bound or deleted.
  const details = yield* Effect.forEach(
    others,
    ({ automationId, routineId }) =>
      nullIfMissing(c.automations.ownership({ projectId, automationId }, routineId)),
    FEW,
  );
  const owned = others.filter((_, i) => details[i]?.owned);
  if (warnings) {
    const restored = new Set(owned.map((row) => row.routineId));
    for (const [i, { routineId, automationId }] of others.entries()) {
      const detail = details[i];
      if (!detail || detail.enabled || restored.has(routineId)) continue;
      warnings.push(
        `Warning: edited automation ${automationId} ${JSON.stringify(detail.name)} in ${projectId} remains paused. Routine ${routineId} cannot reuse it.`,
      );
    }
  }
  return owned;
});

/** Delete a move's copies in `projectId`, or fail: what is left could fire a second time. */
export const dropCopies = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
  projectId: string,
): Effect.fn.Return<void, Error> {
  for (const { automationId } of yield* otherAutomations(c, captainId, projectId))
    yield* nullIfMissing(c.automations.delete({ projectId, automationId }));
});

/** A paused copy of each routine's automation in `projectId`, by routine. A one-shot already spent gets none. */
export const copySchedules = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
  projectId: string,
): Effect.fn.Return<Map<string, string | null>, Error> {
  yield* dropCopies(c, captainId, projectId);
  const copies = new Map<string, string | null>();
  for (const routine of c.store.routinesOf(captainId)) {
    const owner = { ...(yield* ownerOf(c, routine)), homeProjectId: projectId };
    copies.set(
      routine.id,
      isSpent(c, routine.schedule) ? null : yield* makeAutomation(c, owner, routine, false),
    );
  }
  return copies;
});

/** The automations `captainId`'s routines had in `projectId` before a move, by routine. */
export const schedulesBefore = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
  projectId: string,
): Effect.fn.Return<{ automations: Map<string, string | null>; warnings: string[] }, Error> {
  const warnings: string[] = [];
  const before = yield* otherAutomations(c, captainId, projectId, warnings);
  const automations = new Map<string, string | null>([
    ...c.store.routinesOf(captainId).map((routine) => [routine.id, null] as const),
    ...before.map((row) => [row.routineId, row.automationId] as const),
  ]);
  return { automations, warnings };
});

/** Queue the automations a move leaves in its old project for deletion; maintenance retries what fails. */
export const retireSchedules = (c: Ctx, captainId: string, projectId: string): Work<void> =>
  Effect.map(otherAutomations(c, captainId, projectId), (rows) => {
    for (const row of rows)
      c.store.addCleanup({ kind: "delete", projectId, ...row }, "pending", c.now());
  });
