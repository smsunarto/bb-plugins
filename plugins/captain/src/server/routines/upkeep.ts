/**
 * Keeps routines and their automations in step without anyone asking: it pauses
 * or removes a Captain's routines when bb archives or deletes the thread,
 * repairs drift, retries what Automations refused, and keeps the built-in
 * routines current. The `routines` service runs it; every step may run again.
 */
import { Duration, Effect } from "effect";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { errorMessage } from "../../core/errors.ts";
import type { Routine } from "../../core/routines.ts";
import { isMissing } from "../automations-client.ts";
import {
  checkTarget,
  planDefaultRefresh,
  seedCaptainDefaults,
  unseededSpecs,
  type RefreshWork,
  type SeedDeps,
  type SeedResult,
} from "../default-routines.ts";
import { orFail, readOnce, supervised, toItsEnd, type Work } from "../effects.ts";
import { leased } from "../locks.ts";
import type { Runtime } from "../runtime.ts";
import type { Cleanup } from "../store.ts";
import { createRoutine, editRoutine, retireRoutine, settleDelete, StaleRoutine } from "./edit.ts";
import {
  AUTOMATIONS_CONCURRENCY,
  changed,
  getCaptainThread,
  isLiveInStore,
  isSpent,
  lockRoutine,
  makeAutomation,
  nullIfMissing,
  targetOf,
  type Ctx,
  type RoutineOwner,
} from "./state.ts";

/** How soon the next pass comes: sooner while something is left to do. */
const PENDING_INTERVAL = Duration.minutes(1);
const IDLE_INTERVAL = Duration.minutes(15);

const seedResult = (complete: boolean, warnings: string[] = []): SeedResult => ({
  complete,
  warnings,
});

const mergeResults = (
  results: readonly (SeedResult | undefined)[],
  expected: number,
): SeedResult => ({
  complete: results.length === expected && results.every((r) => r?.complete === true),
  warnings: results.flatMap((r) => r?.warnings ?? []),
});

/** Warn once when `self` is still running after `ms`, and keep waiting for it. */
const warnWhenSlow =
  (c: Ctx, ms: number, label: string) =>
  <A, E>(self: Work<A, E>): Work<A, E> =>
    Effect.scoped(
      Effect.andThen(
        Effect.forkScoped(
          Effect.andThen(
            Effect.sleep(ms),
            Effect.sync(() =>
              c.bb.log.warn(`routine maintenance: ${label} still running after ${ms / 1000}s`),
            ),
          ),
        ),
        self,
      ),
    );

/** Work through `items` a few at a time; one that fails is logged and answers undefined. */
const eachItem = <T, A>(
  c: Ctx,
  items: readonly T[],
  work: (item: T) => Work<A>,
): Effect.Effect<(A | undefined)[]> =>
  Effect.forEach(
    items,
    (item) =>
      Effect.suspend(() => work(item)).pipe(
        warnWhenSlow(c, c.deadlineMs, "item"),
        supervised((error) =>
          c.bb.log.warn(`routine maintenance item skipped: ${errorMessage(error)}`),
        ),
      ),
    { concurrency: AUTOMATIONS_CONCURRENCY },
  );

const pauseOne = (c: Ctx, routine: Routine): Effect.Effect<boolean | "retry", Error> =>
  Effect.gen(function* () {
    const target = yield* targetOf(c, routine);
    if (target === null) return false;
    const pause = Effect.gen(function* () {
      if (!(yield* c.automations.get(target)).enabled) return false;
      yield* c.automations.pause(target);
      return true;
    });
    return yield* pause.pipe(
      orFail,
      Effect.catch((error) =>
        Effect.sync(() => {
          if (isMissing(error)) return false;
          c.bb.log.warn(`routine ${routine.id} not paused: ${errorMessage(error)}`);
          return "retry" as const;
        }),
      ),
    );
  });

/** Pause the routines due a pause, and say which it paused. Calls that overlap share one pass. */
export const pauseCaptain = (c: Ctx, captainId: string): Work<string[]> =>
  Effect.suspend(() => {
    const under = c.pausing.get(captainId);
    if (under) return under;
    const paused: string[] = [];
    const pauseNext = (routineId: string, attempts: number) =>
      lockRoutine(
        c,
        routineId,
        Effect.gen(function* () {
          const latest = c.store.routine(routineId);
          const result = latest?.captainId === captainId ? yield* pauseOne(c, latest) : false;
          if (result === "retry") {
            const waitMs = Math.min(15, 2 ** attempts) * 60_000;
            c.store.retryPause(captainId, routineId, c.now() + waitMs);
            return;
          }
          c.store.finishPause(captainId, routineId);
          if (result) paused.push(routineId);
        }),
      );
    const pass = readOnce(
      Effect.suspend(() =>
        Effect.forEach(
          c.store.duePauses(captainId, c.now()),
          ({ routineId, attempts }) => pauseNext(routineId, attempts),
          { discard: true },
        ),
      ).pipe(
        Effect.as(paused),
        Effect.ensuring(
          Effect.sync(() => {
            if (paused.length > 0) changed(c, captainId);
            c.pausing.delete(captainId);
          }),
        ),
      ),
    );
    c.pausing.set(captainId, pass);
    return pass;
  });

export const removeCaptain = Effect.fnUntraced(function* (
  c: Ctx,
  captainId: string,
): Effect.fn.Return<void, Error> {
  // Creates still queued are refused. One already running inserted its row
  // and holds that routine's lock, so the loop below waits for it.
  c.removing.add(captainId);
  for (const { id } of c.store.routinesOf(captainId)) {
    yield* lockRoutine(
      c,
      id,
      Effect.suspend(() => {
        const latest = c.store.routine(id);
        return latest ? retireRoutine(c, latest) : Effect.void;
      }),
    );
  }
  changed(c, captainId);
});

/**
 * Give a routine whose automation is gone a new one. `known` holds the
 * automations just listed. Runs under the routine's lock.
 */
const reschedule = Effect.fnUntraced(function* (
  c: Ctx,
  routineId: string,
  known?: ReadonlySet<string>,
): Effect.fn.Return<void, Error> {
  const routine = c.store.routine(routineId);
  // During a model switch only switchSchedules knows which targets must stay paused.
  if (
    !routine ||
    c.store.isMoving(routine.captainId) ||
    (routine.automationId && c.store.deletePending(routineId, routine.automationId))
  )
    return;
  const owner = c.store.captain(routine.captainId);
  if (!owner || owner.archivedAt !== null) return;
  if (routine.automationId && known?.has(routine.automationId)) return;
  const target = yield* targetOf(c, routine);
  // Made after the list was read, or not listed: ask for it directly.
  if (target && (yield* nullIfMissing(c.automations.get(target)))) return;
  if (isSpent(c, routine.schedule)) {
    if (routine.automationId !== null)
      c.store.updateRoutine(routine.id, { automationId: null }, c.now());
    return;
  }
  const automationId = yield* makeAutomation(c, owner, routine, true);
  c.store.updateRoutine(routine.id, { automationId }, c.now());
  changed(c, routine.captainId);
});

type ListedAutomation = { projectId: string; automationId: string; routineId: string };

/** Delete one of Captain's own automations that no routine uses. False when it must be looked at again. */
const dropOrphan = Effect.fnUntraced(function* (
  c: Ctx,
  { projectId, automationId, routineId }: ListedAutomation,
): Effect.fn.Return<boolean, Error> {
  const routine = c.store.routine(routineId);
  if (routine?.automationId === automationId) return true;
  // A move between projects keeps two automations until it ends: look again then.
  if (routine && c.store.isMoving(routine.captainId)) return false;
  const target = { projectId, automationId };
  // Never delete what Captain did not make: the script and env must be exactly its own.
  // An exact copy is deleted on purpose: it would fire this same routine a second time.
  if ((yield* c.automations.ownership(target, routineId)).owned) {
    const key = c.store.addCleanup({ kind: "delete", ...target, routineId }, "pending", c.now());
    yield* settleDelete(c, key, target);
  }
  return true;
});

/** Compare every routine with every automation once per load; false until a pass got through. */
export const reconcile = Effect.fnUntraced(function* (c: Ctx): Effect.fn.Return<boolean> {
  if (c.reconciled) return true;
  const projects = new Set<string>([
    ...c.store.liveCaptainIdentities().map((captain) => captain.homeProjectId),
    ...c.store.allRoutines().flatMap((routine) => {
      const owner = c.store.captain(routine.captainId);
      return owner ? [owner.homeProjectId] : [];
    }),
    ...c.store.cleanups().flatMap((item) => (item.kind === "delete" ? [item.projectId] : [])),
  ]);
  const listed = yield* Effect.forEach(projects, (projectId) =>
    Effect.map(c.automations.listRoutineAutomations(projectId), (rows) =>
      rows.map((row): ListedAutomation => ({ projectId, ...row })),
    ),
  ).pipe(
    Effect.map((rows) => rows.flat()),
    orFail,
    Effect.catch((error) =>
      Effect.sync(() => {
        if (!c.reconcileWarned)
          c.bb.log.warn(`routines not reconciled yet: ${errorMessage(error)}`);
        c.reconcileWarned = true;
        return null;
      }),
    ),
  );
  if (listed === null) return false;
  const settled = yield* eachItem(c, listed, (row) =>
    lockRoutine(c, row.routineId, dropOrphan(c, row)).pipe(
      orFail,
      Effect.catch((error) =>
        Effect.sync(() => {
          c.bb.log.warn(`automation ${row.automationId} not checked: ${errorMessage(error)}`);
          return false;
        }),
      ),
    ),
  );
  const known = new Set(listed.map((row) => row.automationId));
  yield* eachItem(c, c.store.allRoutines(), ({ id }) =>
    lockRoutine(c, id, reschedule(c, id, known)).pipe(
      orFail,
      Effect.catch((error) =>
        Effect.sync(() => {
          c.store.addCleanup({ kind: "repair", routineId: id }, errorMessage(error), c.now());
        }),
      ),
    ),
  );
  return (c.reconciled = settled.every(Boolean));
});

const cleanUp = Effect.fnUntraced(function* (
  c: Ctx,
  cleanup: Cleanup,
): Effect.fn.Return<void, Error> {
  if (cleanup.kind === "repair") {
    yield* lockRoutine(c, cleanup.routineId, reschedule(c, cleanup.routineId));
    return;
  }
  const { projectId, automationId, routineId } = cleanup;
  const target = { projectId, automationId };
  // Recheck against the recorded basis: an automation changed since is no longer Captain's.
  const detail =
    routineId === null ? null : yield* nullIfMissing(c.automations.ownership(target, routineId));
  if (detail?.owned === true) yield* nullIfMissing(c.automations.delete(target));
  else if (routineId === null || detail?.owned === false)
    c.bb.log.warn(`delete of ${automationId} dropped: it is no longer Captain's`);
});

/** Retry the repairs and deletions that failed before. */
export const drainCleanup = (c: Ctx): Effect.Effect<void> =>
  Effect.suspend(() =>
    eachItem(c, c.store.cleanups(), (cleanup) =>
      cleanUp(c, cleanup).pipe(
        Effect.tap(() => Effect.sync(() => c.store.removeCleanup(cleanup.key))),
        orFail,
        Effect.catch((error) =>
          Effect.sync(() => c.store.setCleanupError(cleanup.key, errorMessage(error))),
        ),
      ),
    ),
  );

const seedDeps = (c: Ctx): SeedDeps => ({
  store: c.store,
  files: c.files,
  now: c.now,
  timezone: c.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  isDisposed: () => c.disposed,
  isLiveInStore: (id) => isLiveInStore(c, id),
  markArchived: (id) => void c.archived.add(id),
  getThread: (threadId) => getCaptainThread(c, threadId),
  createRoutine: (captain, fields, defaultSeed) =>
    createRoutine(c, captain, fields, { defaultSeed }),
});

export const seedDefaults = (c: Ctx, captain: RoutineOwner): Effect.Effect<SeedResult> =>
  Effect.suspend(() => {
    if (c.disposed) return Effect.succeed(seedResult(false));
    if (unseededSpecs(c.store, captain.threadId).length === 0)
      return Effect.succeed(seedResult(true));
    // To its end, so a default that was added is always marked as seeded.
    return c.lock(`seed:${captain.threadId}`, () =>
      toItsEnd(seedCaptainDefaults(seedDeps(c), captain)),
    );
  });

const refreshOne = (
  c: Ctx,
  owner: RoutineOwner,
  { routine, spec, body, hash }: RefreshWork["refresh"][number],
): Effect.Effect<SeedResult> =>
  editRoutine(
    c,
    routine,
    { instruction: body, defaultKey: spec.key, seededHash: hash },
    routine.updatedAt,
    () => Effect.void,
  ).pipe(
    orFail,
    Effect.match({
      onSuccess: () => {
        c.refreshFailed.delete(routine.id);
        changed(c, owner.threadId);
        c.bb.log.info(
          `routine ${routine.id} of Captain ${owner.name} (${owner.threadId}) moved to the current ${JSON.stringify(spec.name)} default`,
        );
        return seedResult(true);
      },
      onFailure: (error) => {
        if (error instanceof StaleRoutine) return seedResult(false);
        // Retry a first failure at the next 60 s pass; a repeat waits for the 15-minute one.
        const repeat = c.refreshFailed.has(routine.id);
        c.refreshFailed.add(routine.id);
        return seedResult(repeat, [
          `routine ${routine.id} of ${owner.name} not moved to the current ${JSON.stringify(spec.name)} default: ${errorMessage(error)}`,
        ]);
      },
    }),
  );

const maintainedCaptains = (c: Ctx) =>
  c.store
    .liveCaptainIdentities()
    .filter((captain) => !c.removing.has(captain.threadId) && !c.archived.has(captain.threadId));

/**
 * Adopt pre-existing un-stamped routines already matching a current default
 * body, then move each tracked unedited default routine to the current body
 * while keeping its id, name, schedule, paused state, runs and automation.
 */
const refreshDefaults = Effect.fnUntraced(function* (c: Ctx): Effect.fn.Return<SeedResult> {
  const captains: { owner: RoutineOwner; stale: RefreshWork["refresh"] }[] = [];
  for (const captain of maintainedCaptains(c)) {
    const plan = planDefaultRefresh(c.files, c.store.routineSeedsOf(captain.threadId));
    for (const item of plan.adopt)
      c.store.setRoutineDefaultSeed(item.routineId, item.defaultKey, item.seededHash);
    if (plan.refresh.length > 0) captains.push({ owner: captain, stale: plan.refresh });
  }
  const results = yield* eachItem(c, captains, ({ owner, stale }) =>
    Effect.gen(function* () {
      // A native archive leaves the store row live, and a reload forgets `archived`.
      const target = yield* checkTarget(seedDeps(c), owner, "updated");
      if (target.state === "skip") return seedResult(true);
      if (target.state === "retry")
        return seedResult(false, target.warning === "" ? [] : [target.warning]);
      const items: SeedResult[] = [];
      for (const item of stale) {
        if (c.disposed) break;
        items.push(yield* refreshOne(c, owner, item));
      }
      return mergeResults(items, stale.length);
    }),
  );
  return mergeResults(results, captains.length);
});

/**
 * Bring every live Captain's built-in routines up to date: retry unseeded
 * defaults, then move unedited routines whose default file changed. Runs at
 * start and on each maintenance pass, sharing one that is under way; both
 * halves are idempotent.
 */
export const backfillDefaults = (c: Ctx): Work<SeedResult> =>
  Effect.suspend(() => {
    if (c.disposed) return Effect.succeed(seedResult(false));
    return (c.backfilling ??= readOnce(
      Effect.ensuring(
        backfill(c),
        Effect.sync(() => (c.backfilling = null)),
      ),
    ));
  });

const backfill = Effect.fnUntraced(function* (c: Ctx): Effect.fn.Return<SeedResult> {
  const unseeded = maintainedCaptains(c).filter(
    (captain) => unseededSpecs(c.store, captain.threadId).length > 0,
  );
  const seeded = mergeResults(
    yield* eachItem(c, unseeded, (captain) => seedDefaults(c, captain)),
    unseeded.length,
  );
  const refreshed = c.disposed ? seedResult(false) : yield* refreshDefaults(c);
  const complete = !c.disposed && seeded.complete && refreshed.complete;
  const warnings = [...seeded.warnings, ...refreshed.warnings];
  if (complete || (warnings.length > 0 && !c.backfillWarned)) {
    for (const warning of warnings) c.bb.log.warn(warning);
    c.backfillWarned = !complete;
  }
  return seedResult(complete, warnings);
});

const applyCleanup = Effect.fnUntraced(function* (
  c: Ctx,
  id: string,
  action: "pause" | "remove",
): Effect.fn.Return<void, Error> {
  // Archive needs the deleted source's routine IDs to find its copies. Leave removal queued until then.
  if (action === "remove" && c.store.modelMove(id)?.source === id) return;
  if (action === "remove") yield* removeCaptain(c, id);
  else {
    yield* pauseCaptain(c, id);
    if (c.store.hasPauses(id)) return;
  }
  c.store.clearRoutineEvent(id, action);
});

/**
 * Queue the cleanup and start it without waiting: a fire that asks for it
 * already holds a routine's lock. It keeps a maintenance lease of its own until
 * the last write settles. One that is cut off stays queued for the next pass.
 */
export function scheduleCleanup(c: Ctx, id: string, action: "pause" | "remove") {
  c.store.holdRoutineEvent(id, action);
  if (c.store.maintenance().enabled) return;
  c.fork(
    applyCleanup(c, id, action).pipe(
      leased(() => c.store.admit("freeze")),
      supervised((error) => c.bb.log.warn(`routine cleanup for ${id}: ${errorMessage(error)}`)),
    ),
  );
}

/** One maintenance pass; `pending` when something is left for a pass soon after. */
export const maintain = Effect.fnUntraced(function* (
  c: Ctx,
): Effect.fn.Return<{ pending: boolean }> {
  const step = <A>(name: string, work: Work<A>) =>
    work.pipe(
      warnWhenSlow(c, c.deadlineMs * 3, name),
      supervised((error) =>
        c.bb.log.warn(`routine maintenance: ${name} skipped: ${errorMessage(error)}`),
      ),
    );
  for (const { id, action } of c.store.routineEvents())
    yield* step(action, applyCleanup(c, id, action));
  yield* step("reconcile", reconcile(c));
  yield* step("cleanup", drainCleanup(c));
  const defaults = yield* step("defaults", backfillDefaults(c));
  return {
    pending:
      c.store.routineEvents().length > 0 ||
      !c.reconciled ||
      c.store.cleanups().length > 0 ||
      defaults?.complete !== true,
  };
});

/** Register the maintenance service and the bb events that pause or remove a Captain's routines. */
export function register(
  c: Ctx,
  host: Pick<BbPluginApi, "events" | "background">,
  service: Runtime["service"],
): void {
  host.events.on("thread.archived", ({ thread }) => {
    if (c.store.captain(thread.id) === null) return;
    c.archived.add(thread.id);
    scheduleCleanup(c, thread.id, "pause");
  });
  host.events.on("thread.unarchived", ({ thread }) => {
    c.store.clearRoutineEvent(thread.id, "pause");
    c.archived.delete(thread.id);
  });
  host.events.on("thread.deleted", ({ thread }) => {
    c.archived.delete(thread.id);
    if (c.store.captain(thread.id) === null) return;
    scheduleCleanup(c, thread.id, "remove");
  });
  const pass = Effect.suspend(() =>
    c.store.maintenance().enabled
      ? Effect.succeed({ pending: true })
      : leased(() => c.store.admit("freeze"))(maintain(c)),
  ).pipe(
    supervised((error) => c.bb.log.warn(`routine maintenance failed: ${errorMessage(error)}`)),
  );
  const loop = pass.pipe(
    Effect.flatMap((result) =>
      Effect.sleep(result?.pending === false ? IDLE_INTERVAL : PENDING_INTERVAL),
    ),
    Effect.forever,
  );
  host.background.service("routines", { start: service(loop) });
}
