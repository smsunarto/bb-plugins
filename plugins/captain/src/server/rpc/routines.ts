/**
 * The Overview's Routines RPCs over the routine service the CLI uses. Every
 * call names its Captain and is refused for a routine of another one.
 *
 * The list never waits on Automations: it answers from `data.db` with the
 * live schedule last read for each routine, then reads Automations in the
 * background and refreshes the list's tag when that read changed anything.
 */
import { Effect } from "effect";
import type { RoutineDraft, RoutineRow } from "../../contract/rpc.ts";
import { errorMessage } from "../../core/errors.ts";
import {
  describeSchedule,
  routinesTag,
  type Routine,
  type RoutineFields,
  type RoutineView,
} from "../../core/routines.ts";
import type { CommandDeps } from "../commands/deps.ts";
import { routinePresets } from "../default-routines.ts";
import { orFail, supervised } from "../effects.ts";
import { Refusal } from "../output.ts";
import { StaleRoutine } from "../routines.ts";
import type { Fork } from "../runtime.ts";
import { answer, liveCaptain, plainRefusals, type Handlers } from "./handlers.ts";

/** Runs an opened routine shows. */
const ROUTINE_RUNS_SHOWN = 5;

/** A routine's live schedule as Automations last gave it. */
type LiveSchedule = Pick<RoutineView, "automation" | "automationError" | "done" | "missed">;

const liveOf = ({ automation, automationError, done, missed }: RoutineView): LiveSchedule => ({
  automation,
  automationError,
  done,
  missed,
});

const same = (a: LiveSchedule | undefined, b: LiveSchedule) =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * At most one pass per key at a time, in the background. A key asked for while
 * its pass runs gets one more pass after it, however often it was asked for.
 */
function keyedPass(fork: Fork, pass: (key: string) => Effect.Effect<unknown>) {
  const wantedAgain = new Map<string, boolean>();
  return (key: string): void => {
    const running = wantedAgain.has(key);
    wantedAgain.set(key, running);
    if (running) return;
    const passes = Effect.gen(function* () {
      do {
        wantedAgain.set(key, false);
        yield* pass(key);
      } while (wantedAgain.get(key));
    });
    fork(
      Effect.ensuring(
        passes,
        Effect.sync(() => wantedAgain.delete(key)),
      ),
    );
  };
}

export function routineHandlers(deps: CommandDeps) {
  const serverTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const schedules = new Map<string, Map<string, LiveSchedule>>();
  const known = (captainId: string) => {
    let map = schedules.get(captainId);
    if (!map) schedules.set(captainId, (map = new Map()));
    return map;
  };
  const publish = (captainId: string) =>
    deps.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
  /** Schedules read in the same turn are told of together. */
  const publishing = new Set<string>();
  const publishSoon = (captainId: string) => {
    if (publishing.has(captainId)) return;
    publishing.add(captainId);
    deps.fork(
      Effect.andThen(
        Effect.yieldNow,
        Effect.sync(() => {
          publishing.delete(captainId);
          publish(captainId);
        }),
      ),
    );
  };
  const rememberWrite = (view: RoutineView) => {
    const map = known(view.captainId);
    const next = liveOf(view);
    const changed = !same(map.get(view.id), next);
    map.set(view.id, next);
    if (changed) publish(view.captainId);
  };
  const owned = (captainId: string, routineId: string): Routine => {
    liveCaptain(deps, captainId);
    const routine = deps.store.routine(routineId);
    if (routine?.captainId !== captainId)
      throw new Error(`${captainId} has no routine ${routineId}`);
    return routine;
  };
  const row = (routine: Routine): RoutineRow => {
    const last = schedules.get(routine.captainId)?.get(routine.id);
    return {
      ...routine,
      when: describeSchedule(
        routine.schedule,
        "at" in routine.schedule ? serverTimezone : undefined,
      ),
      lastRun: deps.store.routineRuns(routine.id, 1)[0] ?? null,
      ...(last ?? { automation: null, automationError: null, done: false, missed: false }),
      ...deps.routines.drivePreview(routine),
      scheduleLoading: last === undefined,
    };
  };
  const readSchedule = Effect.fnUntraced(function* (routine: Routine) {
    const map = known(routine.captainId);
    const previous = map.get(routine.id);
    const view = yield* deps.routines.view(routine).pipe(
      orFail,
      Effect.orElseSucceed(() => null),
    );
    // Written meanwhile, by a save, a toggle or another read: that one is newer.
    if (view === null || map.get(routine.id) !== previous) return;
    const next = liveOf(view);
    if (same(previous, next)) return;
    if (deps.store.routine(routine.id)?.updatedAt !== routine.updatedAt) return;
    map.set(routine.id, next);
    publishSoon(routine.captainId);
  });
  const readSchedules = keyedPass(deps.fork, (captainId) =>
    Effect.suspend(() => {
      const routines = deps.store.routinesOf(captainId);
      const map = known(captainId);
      const ids = new Set(routines.map((routine) => routine.id));
      for (const id of map.keys()) if (!ids.has(id)) map.delete(id);
      return Effect.forEach(routines, readSchedule, { concurrency: "unbounded", discard: true });
    }).pipe(
      supervised((error) =>
        deps.bb.log.warn(`routine schedules of ${captainId}: ${errorMessage(error)}`),
      ),
    ),
  );
  return {
    routinePresets: () => ({ presets: routinePresets(deps.files) }),
    routines: ({ captainId }) => {
      liveCaptain(deps, captainId);
      const rows = deps.store.routinesOf(captainId).map(row);
      readSchedules(captainId);
      return { routines: rows, serverTimezone };
    },
    routineRuns: ({ captainId, routineId, limit, runId }) => {
      const routine = owned(captainId, routineId);
      if (runId === undefined)
        return { runs: deps.store.routineRuns(routine.id, limit ?? ROUTINE_RUNS_SHOWN) };
      const found = deps.store.routineTestResult(routine.id, runId);
      return { runs: found === null ? [] : [found] };
    },
    routineAction: ({ captainId, routineId, action }) => {
      const requestedAt = deps.now();
      return answer(() => deps.routines.act(owned(captainId, routineId), action)).pipe(
        Effect.map(({ view, runId }) => {
          if (view === null) schedules.get(captainId)?.delete(routineId);
          else rememberWrite(view);
          return { runId, requestedAt };
        }),
        plainRefusals,
      );
    },
    saveRoutine: ({ captainId, routineId, updatedAt, routine: draft }) =>
      answer(() =>
        routineId === undefined
          ? deps.routines.create(liveCaptain(deps, captainId), draft)
          : deps.routines.update(
              owned(captainId, routineId),
              (committed) => changes(committed, draft),
              updatedAt,
            ),
      ).pipe(
        Effect.map((saved) => {
          rememberWrite(saved);
          return { ok: true as const, routine: saved };
        }),
        orFail,
        Effect.catch((error) =>
          error instanceof Refusal
            ? Effect.succeed({
                ok: false as const,
                blockers: error.blockers,
                stale: error instanceof StaleRoutine,
              })
            : Effect.fail(error),
        ),
      ),
  } satisfies Partial<Handlers>;
}

/**
 * The fields a form save changes. `update` treats any schedule it is given as
 * new, so an unchanged one is left out: a one-shot that already ran stays
 * editable by name or instruction.
 */
function changes(before: Routine, draft: RoutineDraft): Partial<RoutineFields> {
  const words = (text: string) => text.trim().split(/\s+/u).join(" ");
  const sameSchedule =
    "at" in draft.schedule
      ? "at" in before.schedule && before.schedule.at === draft.schedule.at
      : "cron" in before.schedule &&
        words(draft.schedule.cron) === before.schedule.cron &&
        draft.schedule.timezone.trim() === before.schedule.timezone;
  return {
    ...(draft.name.trim() === before.name ? {} : { name: draft.name }),
    ...(draft.instruction.trim() === before.instruction ? {} : { instruction: draft.instruction }),
    ...(sameSchedule ? {} : { schedule: draft.schedule }),
  };
}
