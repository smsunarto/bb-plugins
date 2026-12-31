/** Reading a routine, and the edits the CLI and the app make to one. */
import { dirname } from "node:path";
import { Effect } from "effect";
import type { z } from "zod";
import { errorMessage } from "../../core/errors.ts";
import {
  describeSchedule,
  oneShotDelivered,
  oneShotFired,
  routineFieldsSchema,
  type Routine,
  type RoutineAction,
  type RoutineFields,
  type RoutineView,
} from "../../core/routines.ts";
import { isMissing, type AutomationTarget } from "../automations-client.ts";
import { attempt, orFail, type Work } from "../effects.ts";
import { Refusal, refusal, refuseWith } from "../output.ts";
import type { RoutineDefaultSeed } from "../store.ts";
import {
  automationsRefused,
  changed,
  currentRoutine,
  getCaptainThread,
  isLiveInStore,
  isSpent,
  lockNames,
  lockRoutine,
  makeAutomation,
  nullIfMissing,
  ownerOf,
  requireActive,
  requireAvailable,
  requireTarget,
  targetOf,
  type Ctx,
  type RoutineOwner,
} from "./state.ts";

export type RoutineInput = z.input<typeof routineFieldsSchema>;
export type RoutinePatch = Partial<RoutineInput>;
type InternalRoutinePatch = RoutinePatch & { defaultKey?: string; seededHash?: string };

export class StaleRoutine extends Refusal {
  constructor() {
    super([
      {
        reason: "this routine changed elsewhere since the form opened",
        fix: "reload the form and make the edit again",
      },
    ]);
  }
}

/**
 * Parse fields the way the CLI and the app share. A new one-shot must be in
 * the future; `newSchedule: false` keeps a spent one-shot editable by name
 * or instruction. Throws its refusals.
 */
export function parseFields(c: Ctx, input: RoutineInput, newSchedule = true): RoutineFields {
  const parsed = routineFieldsSchema.safeParse(input);
  if (!parsed.success) {
    throw new Refusal(
      parsed.error.issues.map((issue) => ({
        reason: `${issue.path.join(".") || "routine"}: ${issue.message}`,
        fix: "fix that field and rerun",
      })),
    );
  }
  if (newSchedule && isSpent(c, parsed.data.schedule)) {
    refuseWith("a one-shot's time has passed", "pass a later --at or --in");
  }
  return parsed.data;
}

// Match literal roots without treating storage directory names as regular expressions.
export function drivePreview(text: string, roots: readonly string[]) {
  let preview = text;
  for (const root of roots) {
    preview = preview
      .replaceAll(root + "/", (match, offset: number, input: string) => {
        const tail = input.slice(offset + match.length);
        return rootReplacement(tail) ?? "drive:";
      })
      .replaceAll(
        root,
        (match, offset: number, input: string) =>
          rootReplacement(input.slice(offset + match.length)) ?? match,
      );
  }
  return preview === text ? undefined : preview;
}

function rootReplacement(tail: string) {
  if (/^\.(?:$|[\s"'\x60<>()[\]{},;!?])/u.test(tail)) return "drive:./";
  return /^(?:$|[\s"'\x60<>()[\]{},;!?])/u.test(tail) ? "drive:." : undefined;
}

export function routinePreview(c: Ctx, routine: Routine) {
  const root = c.driveDir(routine.captainId);
  if (!root || !routine.instruction.includes(dirname(root) + "/")) return {};
  const roots = [
    root,
    ...c.store
      .predecessorIds(routine.captainId)
      .map((id) => c.driveDir(id))
      .filter((dir): dir is string => dir !== null),
  ];
  const preview = drivePreview(routine.instruction, roots);
  return preview === undefined ? {} : { drivePreview: preview };
}

type AutomationState = Pick<RoutineView, "automation" | "automationError"> & { stopped: boolean };

/** What Automations says of the routine's schedule. An unreadable one counts as still scheduled. */
const automationState = (c: Ctx, routine: Routine, target: AutomationTarget | null) =>
  target === null
    ? Effect.succeed<AutomationState>({
        automation: null,
        automationError: oneShotFired(routine)
          ? null
          : "no schedule; update the routine to schedule it again",
        stopped: true,
      })
    : Effect.match(orFail(c.automations.get(target)), {
        onSuccess: ({ enabled, nextRunAt, lastRunAt }): AutomationState => ({
          automation: { enabled, nextRunAt, lastRunAt },
          automationError: null,
          stopped: !enabled,
        }),
        onFailure: (error): AutomationState => ({
          automation: null,
          automationError: isMissing(error)
            ? "its automation was deleted; update the routine to schedule it again"
            : `Schedule unavailable: ${errorMessage(error)}`,
          stopped: false,
        }),
      });

export const view = Effect.fnUntraced(function* (
  c: Ctx,
  routine: Routine,
): Effect.fn.Return<RoutineView, Error> {
  const timezone = "at" in routine.schedule ? c.defaultTimezone : routine.schedule.timezone;
  const { automation, automationError, stopped } = yield* automationState(
    c,
    routine,
    yield* targetOf(c, routine),
  );
  const delivered = oneShotDelivered(routine);
  return {
    ...routine,
    ...routinePreview(c, routine),
    when: describeSchedule(routine.schedule, timezone),
    lastRun: c.store.routineRuns(routine.id, 1)[0] ?? null,
    automation,
    automationError,
    done: stopped && delivered,
    missed: stopped && oneShotFired(routine) && !delivered,
  };
});

/** Delete an automation queued for deletion; what fails stays queued with its reason. */
export const settleDelete = (c: Ctx, key: string, target: AutomationTarget): Effect.Effect<void> =>
  Effect.match(orFail(nullIfMissing(c.automations.delete(target))), {
    onSuccess: () => c.store.removeCleanup(key),
    onFailure: (error) => c.store.setCleanupError(key, errorMessage(error)),
  });

/** Remove a routine and its automation. Runs under the routine's lock. */
export const retireRoutine = Effect.fnUntraced(function* (
  c: Ctx,
  routine: Routine,
): Effect.fn.Return<void, Error> {
  const target = yield* targetOf(c, routine);
  const key = c.store.retireRoutine(routine.id, target, c.now());
  if (key !== null && target !== null) yield* settleDelete(c, key, target);
});

export const createRoutine = Effect.fnUntraced(function* (
  c: Ctx,
  captain: RoutineOwner,
  input: RoutineInput,
  options: { paused?: boolean; defaultSeed?: RoutineDefaultSeed } = {},
): Effect.fn.Return<RoutineView, Error> {
  const fields = yield* attempt(() => parseFields(c, input));
  // Name changes run one at a time per Captain, so a reservation another
  // operation later releases never refuses this one.
  const create = Effect.gen(function* () {
    yield* requireAvailable(c, captain.threadId);
    // Native archive does not archive the registry row. Check after waiting for the name lock.
    const thread = yield* nullIfMissing(getCaptainThread(c, captain.threadId));
    if (
      !isLiveInStore(c, captain.threadId) ||
      thread === null ||
      thread.deletedAt != null ||
      thread.archivedAt !== null
    ) {
      return yield* refusal(`${captain.name} Captain is no longer live`, "no routine was added");
    }
    // The insert reserves the name; the routine lock is taken in the same turn,
    // so reconcile never sees the automation before its id is saved.
    const draft = yield* attempt(() =>
      c.store.createRoutine({
        ...fields,
        captainId: captain.threadId,
        at: c.now(),
        defaultSeed: options.defaultSeed,
      }),
    );
    return yield* lockRoutine(c, draft.id, scheduleDraft(c, captain, draft, !options.paused));
  });
  return yield* lockNames(c, captain.threadId, create);
});

/** Give a new routine its automation, or take the routine back out. */
const scheduleDraft = Effect.fnUntraced(function* (
  c: Ctx,
  captain: RoutineOwner,
  draft: Routine,
  enabled: boolean,
): Effect.fn.Return<RoutineView, Error> {
  const automationId = yield* makeAutomation(c, captain, draft, enabled).pipe(
    orFail,
    Effect.catch((error) =>
      Effect.suspend(() => {
        c.store.deleteRoutine(draft.id);
        return Effect.fail(automationsRefused(error));
      }),
    ),
  );
  const saved = yield* attempt(() => c.store.updateRoutine(draft.id, { automationId }, c.now()));
  changed(c, captain.threadId);
  return yield* view(c, saved);
});

type Edit = { fields: RoutineFields; nameChanged: boolean; scheduleChanged: boolean };

/** Bring the routine's automation in step with an edit, making a new one when it is gone. */
const syncAutomation = Effect.fnUntraced(function* (
  c: Ctx,
  before: Routine,
  owner: RoutineOwner,
  { fields, nameChanged, scheduleChanged }: Edit,
): Effect.fn.Return<string | null, Error> {
  const target = yield* targetOf(c, before);
  const remake = Effect.suspend((): Work<string | null> =>
    isSpent(c, fields.schedule)
      ? Effect.succeed(null)
      : makeAutomation(c, owner, { ...before, ...fields }, true),
  );
  if (target === null) return yield* remake;
  const sync = Effect.gen(function* () {
    if (nameChanged || scheduleChanged) {
      yield* c.automations.update(target, owner.name, {
        ...(nameChanged ? { name: fields.name } : {}),
        ...(scheduleChanged ? { schedule: fields.schedule } : {}),
      });
    } else {
      yield* c.automations.get(target);
    }
    if (scheduleChanged && oneShotFired(before)) yield* c.automations.resume(target);
    return before.automationId;
  });
  return yield* sync.pipe(
    Effect.catch((error) => (isMissing(error) ? remake : Effect.fail(error))),
  );
});

/**
 * Apply a routine edit and keep its automation in step, then run `finish` on
 * the saved routine while still holding the routine's lock. Refuses with
 * `StaleRoutine` when `expectedUpdatedAt` no longer matches.
 */
export const editRoutine = <A>(
  c: Ctx,
  routine: Routine,
  patchFrom: InternalRoutinePatch | ((committed: Routine) => InternalRoutinePatch),
  expectedUpdatedAt: number | undefined,
  finish: (saved: Routine) => Work<A>,
): Work<A> =>
  lockRoutine(
    c,
    routine.id,
    Effect.gen(function* () {
      const before = yield* currentRoutine(c, routine.id);
      yield* requireAvailable(c, before.captainId);
      if (expectedUpdatedAt !== undefined && before.updatedAt !== expectedUpdatedAt)
        return yield* new StaleRoutine();
      const patch = yield* attempt(() =>
        typeof patchFrom === "function" ? patchFrom(before) : patchFrom,
      );
      const fields = yield* attempt(() =>
        parseFields(
          c,
          {
            name: patch.name ?? before.name,
            instruction: patch.instruction ?? before.instruction,
            schedule: patch.schedule ?? before.schedule,
          },
          patch.schedule !== undefined,
        ),
      );
      const owner = yield* ownerOf(c, before);
      const nameChanged = fields.name !== before.name;
      const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(before.schedule);
      const rename = (name: string) =>
        attempt(() => c.store.updateRoutine(before.id, { name }, before.updatedAt));
      const apply = Effect.gen(function* () {
        // Reserve the name now: a concurrent rename to it fails here, before any remote write.
        if (nameChanged) yield* rename(fields.name);
        const automationId = yield* syncAutomation(c, before, owner, {
          fields,
          nameChanged,
          scheduleChanged,
        }).pipe(
          orFail,
          Effect.catch((error) =>
            Effect.andThen(
              nameChanged ? rename(before.name) : Effect.void,
              Effect.fail(automationsRefused(error)),
            ),
          ),
        );
        const saved = yield* attempt(() =>
          c.store.updateRoutine(
            before.id,
            {
              ...fields,
              automationId,
              defaultKey: patch.defaultKey,
              seededHash: patch.seededHash,
            },
            Math.max(c.now(), before.updatedAt + 1),
          ),
        );
        return yield* finish(saved);
      });
      // Lock order is routine, then names; create takes names, then a routine no one else holds.
      return yield* nameChanged ? lockNames(c, owner.threadId, apply) : apply;
    }),
  );

/** Pause, resume, test-run or delete a routine. */
export const act = (
  c: Ctx,
  routine: Routine,
  action: RoutineAction,
): Work<{ view: RoutineView | null; runId: string | null }> =>
  lockRoutine(
    c,
    routine.id,
    Effect.gen(function* () {
      yield* requireActive(c);
      const latest = yield* currentRoutine(c, routine.id);
      yield* requireAvailable(c, latest.captainId);
      const owner = yield* ownerOf(c, latest);
      if (action === "delete") {
        yield* retireRoutine(c, latest);
        changed(c, owner.threadId);
        return { view: null, runId: null };
      }
      const target = yield* requireTarget(c, latest);
      const runId = yield* applyAction(c, latest, target, action).pipe(
        orFail,
        Effect.mapError(automationsRefused),
      );
      yield* requireActive(c);
      // A CLI toggle also supersedes any schedule snapshot the Overview read before it.
      const saved =
        action === "run"
          ? latest
          : c.store.updateRoutine(latest.id, {}, Math.max(c.now(), latest.updatedAt + 1));
      changed(c, owner.threadId);
      return { view: yield* view(c, saved), runId };
    }),
  );

/** The run's id for a test run, null for a toggle. */
const applyAction = Effect.fnUntraced(function* (
  c: Ctx,
  routine: Routine,
  target: AutomationTarget,
  action: Exclude<RoutineAction, "delete">,
): Effect.fn.Return<string | null, Error> {
  if (action !== "run") {
    yield* c.automations[action](target);
    return null;
  }
  const { run } = yield* c.automations.run(target);
  yield* requireActive(c);
  // Durable, so a reload before the script's fire still finds it.
  c.store.addTestRun(run.id, routine.id, c.now());
  return run.id;
});
