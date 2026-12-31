/**
 * What every part of the routines service shares: what it is given, its locks,
 * the wakes under way, and the small reads and refusals the rest is made of.
 */
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import { Effect } from "effect";
import { errorMessage } from "../../core/errors.ts";
import {
  routinesTag,
  type Routine,
  type RoutineFields,
  type RoutineRun,
  type Schedule,
} from "../../core/routines.ts";
import { isMissing, type AutomationsClient, type AutomationTarget } from "../automations-client.ts";
import type { SeedResult } from "../default-routines.ts";
import { attempt, call, toItsEnd, within, type Work } from "../effects.ts";
import { keyedLock } from "../locks.ts";
import { Refusal, refusal } from "../output.ts";
import type { Fork } from "../runtime.ts";
import type { SweepDeps } from "../sweeps.ts";
import type { Store } from "../store.ts";

export type RoutinesDeps = {
  fork: Fork;
  driveDir: (id: string) => string | null;
  issues: SweepDeps["issues"];
  bb: Pick<BbPluginApi, "sdk" | "rpc" | "log" | "server" | "onDispose">;
  store: Store;
  files: InstructionFiles;
  now: () => number;
  automations: AutomationsClient;
  /** The server machine's time zone, the default for `--timezone`. */
  defaultTimezone?: string;
  /** How long one maintenance item runs before Captain warns; tests shorten it. */
  maintenanceDeadlineMs?: number;
  /** How long fire waits on one bb thread call; tests shorten it. */
  threadDeadlineMs?: number;
};

/** The Captain a routine belongs to, as the service needs it. */
export type RoutineOwner = { threadId: string; name: string; homeProjectId: string };

/** Automations calls in flight at once, for work over many routines. */
export const AUTOMATIONS_CONCURRENCY = 4;

export type DeliveryRecord = {
  wake?: string;
  routine: Routine;
  run: Omit<RoutineRun, "id" | "status" | "reason">;
};
export type RecordDelivery = (
  delivery: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
) => RoutineRun | null;
type DeliveryState = {
  /** Routines with a wake under way, from before the queue is read until bb has answered the send. */
  pending: Set<string>;
  /** One per loaded instance, the newest last. */
  recorders: Set<RecordDelivery>;
  /** Sends that settled while no instance was loaded; the next one records them. */
  waiting?: ((recorder: RecordDelivery) => void)[];
};

// Plugin reload can re-evaluate this module while an SDK send is still pending. bb loads the
// next instance before it disposes this one, and each bundles its own Effect, so only plain
// data goes here.
const processState: typeof globalThis & { captainRoutineDeliveries?: Map<string, DeliveryState> } =
  globalThis;

function deliveriesOf(dataDir: string) {
  const all = (processState.captainRoutineDeliveries ??= new Map<string, DeliveryState>());
  const state = all.get(dataDir) ?? { pending: new Set(), recorders: new Set() };
  all.set(dataDir, state);
  return {
    pending: state.pending,
    recorders: state.recorders,
    // A live upgrade can inherit this process state from an older generation.
    waiting: (state.waiting ??= []),
    forgetWhenIdle: () => {
      if (all.get(dataDir) === state && state.pending.size === 0 && state.recorders.size === 0)
        all.delete(dataDir);
    },
  };
}

export function createCtx(deps: RoutinesDeps) {
  const { bb, store } = deps;
  const deliveries = deliveriesOf(bb.server.experimental_dataDir);
  const ctx = {
    ...deps,
    threadDeadlineMs: deps.threadDeadlineMs ?? 10_000,
    deadlineMs: deps.maintenanceDeadlineMs ?? 20_000,
    lock: keyedLock(),
    removing: new Set<string>(),
    archived: new Set<string>(),
    refreshFailed: new Set<string>(),
    // Fires and maintenance can overlap. Share the pass before reading due
    // pauses so a second snapshot cannot outlive the first pass's backoff.
    pausing: new Map<string, Work<string[]>>(),
    deliveries,
    disposed: false,
    reconciled: false,
    reconcileWarned: false,
    backfillWarned: false,
    backfilling: null as Work<SeedResult> | null,
  };
  const record: RecordDelivery = ({ routine, run, wake }, status, reason) => {
    const latest = store.routine(routine.id);
    if (latest === null) return null;
    const sameSchedule =
      latest.automationId === routine.automationId &&
      JSON.stringify(latest.schedule) === JSON.stringify(routine.schedule);
    const recorded = store.recordRoutineRun({ ...run, status, reason }, sameSchedule, wake);
    changed(ctx, routine.captainId);
    return recorded;
  };
  deliveries.recorders.add(record);
  bb.onDispose(() => {
    ctx.disposed = true;
    deliveries.recorders.delete(record);
    deliveries.forgetWhenIdle();
  });
  for (const complete of deliveries.waiting.splice(0)) complete(record);
  return ctx;
}

export type Ctx = ReturnType<typeof createCtx>;

/**
 * One at a time per routine. A caller may stop waiting for its turn; work that
 * has begun runs to its end, so a routine and its automation stay in step.
 */
export const lockRoutine = <A, E>(c: Ctx, id: string, work: Effect.Effect<A, E>) =>
  c.lock(`routine:${id}`, () => toItsEnd(work));

/** One name change at a time per Captain, and like a routine's own lock run to its end. */
export const lockNames = <A, E>(c: Ctx, captainId: string, work: Effect.Effect<A, E>) =>
  c.lock(`names:${captainId}`, () => toItsEnd(work));

export const changed = (c: Ctx, captainId: string) =>
  c.bb.rpc.experimental_invalidate([routinesTag(captainId)]);

export const isSpent = (c: Ctx, schedule: Schedule) => "at" in schedule && schedule.at <= c.now();

/** Null in place of a "no such automation" or "no such thread" failure. */
export const nullIfMissing = <A>(self: Work<A>): Work<A | null> =>
  self.pipe(
    Effect.catch((error) => (isMissing(error) ? Effect.succeed(null) : Effect.fail(error))),
  );

/** Hold one bb thread call to its deadline, saying what it was for. */
export const boundedThread = <A>(c: Ctx, self: Work<A>, what: string): Work<A> =>
  self.pipe(
    within(c.threadDeadlineMs, `bb did not answer ${what} in ${c.threadDeadlineMs / 1000}s`),
  );

export const getCaptainThread = (c: Ctx, threadId: string) =>
  boundedThread(
    c,
    call(() => c.bb.sdk.threads.get({ threadId })),
    "reading the Captain",
  );

export const makeAutomation = (
  c: Ctx,
  owner: RoutineOwner,
  routine: Pick<Routine, "id"> & RoutineFields,
  enabled: boolean,
): Work<string> =>
  Effect.map(
    c.automations.create(owner.homeProjectId, owner.name, routine, enabled),
    ({ id }) => id,
  );

export const isLiveInStore = (c: Ctx, id: string) => {
  const live = c.store.captain(id);
  return !c.removing.has(id) && !c.archived.has(id) && live !== null && live.archivedAt === null;
};

/** Refuses once this instance is unloaded: the next one owns the routines. */
export const requireActive = (c: Ctx): Effect.Effect<void, Refusal> =>
  Effect.suspend(() =>
    c.disposed
      ? refusal("Captain was reloaded before the operation finished", "the next run tries again")
      : Effect.void,
  );

export const ownerOf = (c: Ctx, routine: Routine): Work<RoutineOwner> =>
  Effect.suspend(() => {
    const owner = c.store.captain(routine.captainId);
    return owner
      ? Effect.succeed(owner)
      : refusal(`routine ${routine.id} has no Captain`, "bb captain routine list");
  });

/** Where the routine's automation is, or null when it has none. */
export const targetOf = (c: Ctx, routine: Routine): Work<AutomationTarget | null> => {
  const { automationId } = routine;
  if (automationId === null) return Effect.succeed(null);
  return Effect.map(ownerOf(c, routine), ({ homeProjectId }) => ({
    projectId: homeProjectId,
    automationId,
  }));
};

export const requireTarget = (c: Ctx, routine: Routine): Work<AutomationTarget> =>
  Effect.flatMap(targetOf(c, routine), (target) =>
    target
      ? Effect.succeed(target)
      : refusal(
          `routine ${routine.id} has no schedule`,
          `bb captain routine update ${routine.id} --cron <cron> to schedule it again`,
        ),
  );

/** The routine as it is now, for work that waited for its lock. */
export const currentRoutine = (c: Ctx, id: string): Work<Routine> =>
  Effect.suspend(() => {
    const routine = c.store.routine(id);
    return routine
      ? Effect.succeed(routine)
      : refusal(`routine ${id} was removed`, "bb captain routine list");
  });

/** Refuses while the Captain is being switched or archived. */
export const requireAvailable = (c: Ctx, captainId: string) =>
  attempt(() => c.store.requireAvailable(captainId));

export const automationsRefused = (error: unknown): Refusal =>
  error instanceof Refusal
    ? error
    : new Refusal([
        {
          reason: `bb Automations did not take it: ${errorMessage(error)}`,
          fix: "check `bb plugin list` shows automations running, then rerun",
        },
      ]);
