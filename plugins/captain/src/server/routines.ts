/**
 * Routines: each is one script automation in bb Automations that calls the
 * hidden `bb captain routine fire`, which guards the run and sends the
 * Captain one message. Captain keeps no timer of its own; its maintenance
 * service repairs drift and retries failed Automations work, apart from the
 * crew check.
 */
import { Effect } from "effect";
import type { Routine } from "../core/routines.ts";
import {
  act,
  createRoutine,
  editRoutine,
  parseFields,
  routinePreview,
  view,
  type RoutineInput,
  type RoutinePatch,
} from "./routines/edit.ts";
import { fire } from "./routines/fire.ts";
import {
  copySchedules,
  dropCopies,
  dueForMove,
  preflightSchedules,
  retireSchedules,
  schedulesBefore,
  switchSchedules,
} from "./routines/move.ts";
import {
  changed,
  createCtx,
  type Ctx,
  type RoutineOwner,
  type RoutinesDeps,
} from "./routines/state.ts";
import {
  backfillDefaults,
  drainCleanup,
  maintain,
  pauseCaptain,
  reconcile,
  register,
  removeCaptain,
  seedDefaults,
} from "./routines/upkeep.ts";

export { drivePreview, StaleRoutine } from "./routines/edit.ts";
export { NO_CREW_WORK, PENDING_QUEUE_STATES, wakeToken, type FireResult } from "./routines/fire.ts";
export type { RoutineOwner, RoutinesDeps } from "./routines/state.ts";

export type Routines = ReturnType<typeof createRoutines>;

export function createRoutines(deps: RoutinesDeps) {
  const c = createCtx(deps);
  const bind =
    <A extends unknown[], R>(fn: (ctx: Ctx, ...args: A) => R) =>
    (...args: A) =>
      fn(c, ...args);
  return {
    drivePreview: bind(routinePreview),
    parseFields: bind(parseFields),
    view: bind(view),
    list: (captainId: string) =>
      Effect.forEach(c.store.routinesOf(captainId), (routine) => view(c, routine), {
        concurrency: "unbounded",
      }),
    create: (captain: RoutineOwner, input: RoutineInput, options?: { paused?: boolean }) =>
      createRoutine(c, captain, input, options),
    update: (
      routine: Routine,
      patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
      expectedUpdatedAt?: number,
    ) =>
      editRoutine(c, routine, patchFrom, expectedUpdatedAt, (saved) => {
        changed(c, saved.captainId);
        return view(c, saved);
      }),
    act: bind(act),
    fire: bind(fire),
    preflightSchedules: bind(preflightSchedules),
    switchSchedules: bind(switchSchedules),
    dueForMove: bind(dueForMove),
    dropCopies: bind(dropCopies),
    copySchedules: bind(copySchedules),
    schedulesBefore: bind(schedulesBefore),
    retireSchedules: bind(retireSchedules),
    drainCleanup: bind(drainCleanup),
    /** The automations in a project that Captain is not already deleting. */
    automationsIn: (projectId: string) =>
      Effect.suspend(() => {
        const leaving = new Set(
          c.store.cleanups().flatMap((each) => (each.kind === "delete" ? [each.automationId] : [])),
        );
        return Effect.map(c.automations.listNames(projectId), (rows) =>
          rows.filter((each) => !leaving.has(each.id)),
        );
      }),
    pauseCaptain: bind(pauseCaptain),
    removeCaptain: bind(removeCaptain),
    seedDefaults: bind(seedDefaults),
    backfillDefaults: bind(backfillDefaults),
    reconcile: bind(reconcile),
    maintain: bind(maintain),
    register: bind(register),
  };
}
