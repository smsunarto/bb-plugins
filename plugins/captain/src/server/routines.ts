import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import type { z } from "zod";
import {
  describeSchedule,
  oneShotDelivered,
  oneShotFired,
  scheduleSpent,
  routineFieldsSchema,
  routinesTag,
  type Routine,
  type RoutineAction,
  type RoutineFields,
  type RoutineRun,
  type RoutineRunTrigger,
  type RoutineView,
  type Schedule,
} from "../contract/routines.ts";
import { isMissing, type AutomationsClient, type AutomationTarget } from "./automations-client.ts";
import { mapLimit, withDeadline } from "./deadline.ts";
import {
  checkTarget,
  errorMessage,
  refreshTargets,
  seedCaptainDefaults,
  staleDefault,
  unseededSpecs,
  type SeedResult,
  type StaleDefault,
} from "./default-routines.ts";
import { arrivingClaim, movingClaim, refuseWhileMigrating } from "./fence.ts";
import { Refusal } from "./output.ts";
import type { Cleanup, Store } from "./store.ts";

/**
 * Routines: each is one script automation in bb Automations that calls the
 * hidden `bb captain routine fire`, which guards the run and sends the
 * Captain one message. Captain keeps no timer of its own; its maintenance
 * service repairs drift and retries failed Automations work, apart from the
 * crew check.
 */

export type RoutinesDeps = {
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

/** Maintenance calls in flight at once, and the deadline on each. */
const MAINTENANCE_CONCURRENCY = 4;
/** A test run's claim is dropped after this, in case its fire never came. */
const TEST_RUN_TTL_MS = 24 * 60 * 60_000;

/** Queue rows still waiting to reach the Captain; `failed_exhausted` never will. */
const PENDING_QUEUE_STATES = new Set([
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

export type Routines = ReturnType<typeof createRoutines>;

type RoutinePatch = Partial<z.input<typeof routineFieldsSchema>>;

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

type DeliveryRecord = {
  routine: Routine;
  run: Omit<RoutineRun, "id" | "status" | "reason">;
};
type RecordDelivery = (
  delivery: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
) => RoutineRun | null;
type DeliveryState = {
  pending: Set<string>;
  recorders: Set<RecordDelivery>;
  waiting?: ((recorder: RecordDelivery) => void)[];
};

// Plugin reload can re-evaluate this module while an SDK send is still pending.
const processState: typeof globalThis & { captainRoutineDeliveries?: Map<string, DeliveryState> } =
  globalThis;

type RoutinesCtx = {
  deps: RoutinesDeps;
  deadlineMs: number;
  threadDeadlineMs: number;
  locks: Map<string, Promise<unknown>>;
  delivering: Set<string>;
  recorders: Set<RecordDelivery>;
  waiting: ((recorder: RecordDelivery) => void)[];
  removing: Set<string>;
  archived: Set<string>;
  /** Routines whose default refresh failed, so a repeat failure stops holding maintenance at 60 s. */
  refreshFailed: Set<string>;
  state: {
    disposed: boolean;
    reconciled: boolean;
    reconcileWarned: boolean;
    backfillWarned: boolean;
    backfillInFlight: Promise<{ complete: boolean; warnings: string[] }> | null;
  };
  forgetDeliveryState: () => void;
};

const namesKey = (captainId: string) => `names:${captainId}`;

function serial<T>(ctx: RoutinesCtx, key: string, operation: () => Promise<T>): Promise<T> {
  const run = (ctx.locks.get(key) ?? Promise.resolve()).catch(() => {}).then(operation);
  ctx.locks.set(key, run);
  void run
    .finally(() => {
      if (ctx.locks.get(key) === run) ctx.locks.delete(key);
    })
    .catch(() => {});
  return run;
}

function changed(ctx: RoutinesCtx, captainId: string): void {
  ctx.deps.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
}

function requireActiveGeneration(ctx: RoutinesCtx): void {
  if (ctx.state.disposed) {
    throw new Refusal([
      {
        reason: "Captain was reloaded before the operation finished",
        fix: "the next run tries again",
      },
    ]);
  }
}

function ownerOf(ctx: RoutinesCtx, routine: Routine): RoutineOwner {
  const row = ctx.deps.store.captain(routine.captainId);
  if (row === null)
    throw new Refusal([
      { reason: `routine ${routine.id} has no Captain`, fix: "bb captain routine list" },
    ]);
  return { threadId: row.threadId, name: row.name, homeProjectId: row.homeProjectId };
}

function targetOf(ctx: RoutinesCtx, routine: Routine): AutomationTarget | null {
  return routine.automationId === null
    ? null
    : { projectId: ownerOf(ctx, routine).homeProjectId, automationId: routine.automationId };
}

function requireTarget(ctx: RoutinesCtx, routine: Routine): AutomationTarget {
  const found = targetOf(ctx, routine);
  if (found !== null) return found;
  throw new Refusal([
    {
      reason: `routine ${routine.id} has no schedule`,
      fix: `bb captain routine update ${routine.id} --cron <cron> to schedule it again`,
    },
  ]);
}

function currentRoutine(ctx: RoutinesCtx, routineId: string): Routine {
  const found = ctx.deps.store.routine(routineId);
  if (found !== null) return found;
  throw new Refusal([
    { reason: `routine ${routineId} was removed`, fix: "bb captain routine list" },
  ]);
}

function automationsRefused(error: unknown): Refusal {
  return error instanceof Refusal
    ? error
    : new Refusal([
        {
          reason: `bb Automations did not take it: ${errorMessage(error)}`,
          fix: "check `bb plugin list` shows automations running, then rerun",
        },
      ]);
}

function isSpent(ctx: RoutinesCtx, schedule: Schedule): boolean {
  return scheduleSpent(schedule, ctx.deps.now());
}

function boundedThread<T>(ctx: RoutinesCtx, work: () => Promise<T>, what: string): Promise<T> {
  return withDeadline(
    work,
    ctx.threadDeadlineMs,
    undefined,
    `bb did not answer ${what} in ${ctx.threadDeadlineMs / 1000}s`,
  );
}

async function slowWarning<T>(
  ctx: RoutinesCtx,
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  const timer = setTimeout(
    () => ctx.deps.bb.log.warn(`routine maintenance: ${label} still running after ${ms / 1000}s`),
    ms,
  );
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

function runMaintenanceItems<T, R>(
  ctx: RoutinesCtx,
  items: readonly T[],
  run: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  return mapLimit(
    items,
    MAINTENANCE_CONCURRENCY,
    (item) =>
      slowWarning(ctx, run(item), ctx.deadlineMs, "item").catch((error: unknown) => {
        ctx.deps.bb.log.warn(`routine maintenance item skipped: ${errorMessage(error)}`);
        return undefined as R;
      }),
    signal,
  );
}

async function settleDelete(ctx: RoutinesCtx, key: string, found: AutomationTarget): Promise<void> {
  try {
    await ctx.deps.automations.delete(found);
  } catch (error) {
    if (!isMissing(error)) {
      ctx.deps.store.setCleanupError(key, errorMessage(error));
      return;
    }
  }
  ctx.deps.store.removeCleanup(key);
}

async function deleteAutomation(
  ctx: RoutinesCtx,
  found: AutomationTarget,
  routineId: string,
): Promise<void> {
  const key = ctx.deps.store.addCleanup(
    { kind: "delete", ...found, routineId },
    "pending",
    ctx.deps.now(),
  );
  await settleDelete(ctx, key, found);
}

async function retireRoutine(ctx: RoutinesCtx, routine: Routine): Promise<void> {
  const found = targetOf(ctx, routine);
  const key = ctx.deps.store.retireRoutine(routine.id, found, ctx.deps.now());
  if (key !== null && found !== null) await settleDelete(ctx, key, found);
}

async function makeAutomation(
  ctx: RoutinesCtx,
  owner: RoutineOwner,
  routine: Routine,
  enabled: boolean,
) {
  return (await ctx.deps.automations.create(owner.homeProjectId, owner.name, routine, enabled)).id;
}

/**
 * Parse fields the way the CLI and the app share. A new one-shot must be in
 * the future; `newSchedule: false` keeps a spent one-shot editable by name
 * or instruction.
 */
function parseRoutineFields(
  ctx: RoutinesCtx,
  input: z.input<typeof routineFieldsSchema>,
  newSchedule = true,
): RoutineFields {
  const parsed = routineFieldsSchema.safeParse(input);
  if (!parsed.success) {
    throw new Refusal(
      parsed.error.issues.map((issue) => ({
        reason: `${issue.path.join(".") || "routine"}: ${issue.message}`,
        fix: "fix that field and rerun",
      })),
    );
  }
  if (newSchedule && isSpent(ctx, parsed.data.schedule)) {
    throw new Refusal([
      { reason: "a one-shot's time has passed", fix: "pass a later --at or --in" },
    ]);
  }
  return parsed.data;
}

async function viewRoutine(ctx: RoutinesCtx, routine: Routine): Promise<RoutineView> {
  const timezone = "at" in routine.schedule ? ctx.deps.defaultTimezone : routine.schedule.timezone;
  const base = {
    ...routine,
    when: describeSchedule(routine.schedule, timezone),
    lastRun: ctx.deps.store.routineRuns(routine.id, 1)[0] ?? null,
  };
  const found = targetOf(ctx, routine);
  if (found === null) {
    return {
      ...base,
      automation: null,
      automationError: oneShotFired(routine)
        ? null
        : "no schedule; update the routine to schedule it again",
      done: oneShotDelivered(routine),
      missed: oneShotFired(routine) && !oneShotDelivered(routine),
    };
  }
  try {
    const status = await ctx.deps.automations.get(found);
    return {
      ...base,
      automation: {
        enabled: status.enabled,
        nextRunAt: status.nextRunAt,
        lastRunAt: status.lastRunAt,
      },
      automationError: null,
      done: !status.enabled && oneShotDelivered(routine),
      missed: !status.enabled && oneShotFired(routine) && !oneShotDelivered(routine),
    };
  } catch (error) {
    return {
      ...base,
      automation: null,
      automationError: isMissing(error)
        ? "its automation was deleted; update the routine to schedule it again"
        : `Schedule unavailable: ${errorMessage(error)}`,
      done: false,
      missed: false,
    };
  }
}

// --- CRUD ---

async function createRoutineOp(
  ctx: RoutinesCtx,
  captain: RoutineOwner,
  input: z.input<typeof routineFieldsSchema>,
  options: { paused?: boolean } = {},
): Promise<RoutineView> {
  const fields = parseRoutineFields(ctx, input);
  // Name changes run one at a time per Captain, so a reservation another
  // operation later releases never refuses this one.
  return serial(ctx, namesKey(captain.threadId), async () => {
    // Native archive does not archive the registry row. Check after waiting for the name lock.
    const thread = await boundedThread(
      ctx,
      () => ctx.deps.bb.sdk.threads.get({ threadId: captain.threadId }),
      "reading the Captain",
    ).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    const live = ctx.deps.store.captain(captain.threadId);
    if (
      ctx.removing.has(captain.threadId) ||
      ctx.archived.has(captain.threadId) ||
      live === null ||
      live.archivedAt !== null ||
      thread === null ||
      thread.deletedAt != null ||
      thread.archivedAt !== null
    ) {
      throw new Refusal([
        { reason: `${captain.name} Captain is no longer live`, fix: "no routine was added" },
      ]);
    }
    // The insert reserves the name; the routine lock is taken before any
    // await, so reconcile never sees the automation before its id is saved.
    const draft = ctx.deps.store.createRoutine({
      ...fields,
      captainId: captain.threadId,
      at: ctx.deps.now(),
    });
    return serial(ctx, `routine:${draft.id}`, async () => {
      let automationId: string;
      try {
        automationId = (
          await ctx.deps.automations.create(
            captain.homeProjectId,
            captain.name,
            draft,
            options.paused !== true,
          )
        ).id;
      } catch (error) {
        ctx.deps.store.deleteRoutine(draft.id);
        throw automationsRefused(error);
      }
      const saved = ctx.deps.store.updateRoutine(draft.id, { automationId }, ctx.deps.now());
      changed(ctx, captain.threadId);
      return viewRoutine(ctx, saved);
    });
  });
}

async function syncRoutineAutomation(
  ctx: RoutinesCtx,
  before: Routine,
  owner: RoutineOwner,
  fields: RoutineFields,
  flags: { nameChanged: boolean; scheduleChanged: boolean; rearm: boolean },
): Promise<string | null> {
  const found = targetOf(ctx, before);
  const remake = async () =>
    isSpent(ctx, fields.schedule)
      ? null
      : makeAutomation(ctx, owner, { ...before, ...fields }, true);
  if (found === null) return remake();
  try {
    if (flags.nameChanged || flags.scheduleChanged) {
      await ctx.deps.automations.update(found, owner.name, {
        ...(flags.nameChanged ? { name: fields.name } : {}),
        ...(flags.scheduleChanged ? { schedule: fields.schedule } : {}),
      });
    } else {
      await ctx.deps.automations.get(found);
    }
    if (flags.rearm) await ctx.deps.automations.resume(found);
    return before.automationId;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return remake();
  }
}

async function updateRoutineOp(
  ctx: RoutinesCtx,
  routine: Routine,
  patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
  expectedUpdatedAt?: number,
): Promise<RoutineView> {
  return writeRoutineUpdate(ctx, routine, patchFrom, expectedUpdatedAt, (saved) => {
    changed(ctx, saved.captainId);
    return viewRoutine(ctx, saved);
  });
}

/**
 * Apply a routine edit and keep its automation in step, then run `finish` on
 * the saved routine while still holding the routine's lock. Refuses with
 * `StaleRoutine` when `expectedUpdatedAt` no longer matches.
 */
async function writeRoutineUpdate<T>(
  ctx: RoutinesCtx,
  routine: Routine,
  patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
  expectedUpdatedAt: number | undefined,
  finish: (saved: Routine) => T | Promise<T>,
): Promise<T> {
  return serial(ctx, `routine:${routine.id}`, async () => {
    const before = currentRoutine(ctx, routine.id);
    if (expectedUpdatedAt !== undefined && before.updatedAt !== expectedUpdatedAt)
      throw new StaleRoutine();
    const patch = typeof patchFrom === "function" ? patchFrom(before) : patchFrom;
    const fields = parseRoutineFields(
      ctx,
      {
        name: patch.name ?? before.name,
        instruction: patch.instruction ?? before.instruction,
        schedule: patch.schedule ?? before.schedule,
      },
      patch.schedule !== undefined,
    );
    const owner = ownerOf(ctx, before);
    const nameChanged = fields.name !== before.name;
    const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(before.schedule);
    const rearm = scheduleChanged && oneShotFired(before);
    const apply = async () => {
      // Reserve the name now: a concurrent rename to it fails here, before any remote write.
      if (nameChanged) {
        ctx.deps.store.updateRoutine(before.id, { name: fields.name }, before.updatedAt);
      }
      let automationId: string | null;
      try {
        automationId = await syncRoutineAutomation(ctx, before, owner, fields, {
          nameChanged,
          scheduleChanged,
          rearm,
        });
      } catch (error) {
        if (nameChanged) {
          ctx.deps.store.updateRoutine(before.id, { name: before.name }, before.updatedAt);
        }
        throw automationsRefused(error);
      }
      const saved = ctx.deps.store.updateRoutine(
        before.id,
        { ...fields, automationId },
        Math.max(ctx.deps.now(), before.updatedAt + 1),
      );
      return finish(saved);
    };
    // Lock order is routine, then names; create takes names, then a routine no one else holds.
    return nameChanged ? serial(ctx, namesKey(owner.threadId), apply) : apply();
  });
}

async function actOnRoutine(
  ctx: RoutinesCtx,
  routine: Routine,
  action: RoutineAction,
): Promise<{ view: RoutineView | null; runId: string | null }> {
  return serial(ctx, `routine:${routine.id}`, async () => {
    requireActiveGeneration(ctx);
    const latest = currentRoutine(ctx, routine.id);
    const owner = ownerOf(ctx, latest);
    if (action === "delete") {
      await retireRoutine(ctx, latest);
      changed(ctx, owner.threadId);
      return { view: null, runId: null };
    }
    const found = requireTarget(ctx, latest);
    let runId: string | null = null;
    try {
      if (action === "pause") await ctx.deps.automations.pause(found);
      else if (action === "resume") await ctx.deps.automations.resume(found);
      else {
        runId = (await ctx.deps.automations.run(found)).run.id;
        requireActiveGeneration(ctx);
        // Durable, so a reload before the script's fire still finds it.
        ctx.deps.store.addTestRun(runId, latest.id, ctx.deps.now());
      }
    } catch (error) {
      throw automationsRefused(error);
    }
    requireActiveGeneration(ctx);
    // A CLI toggle also supersedes any schedule snapshot the Overview read before it.
    const saved =
      action === "run"
        ? latest
        : ctx.deps.store.updateRoutine(
            latest.id,
            {},
            Math.max(ctx.deps.now(), latest.updatedAt + 1),
          );
    changed(ctx, owner.threadId);
    return { view: await viewRoutine(ctx, saved), runId };
  });
}

// --- Delivery ---

function recordRun(
  ctx: RoutinesCtx,
  { routine, run }: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
): RoutineRun {
  const recorded = ctx.deps.store.recordRoutineRun({ ...run, status, reason });
  changed(ctx, routine.captainId);
  return recorded;
}

function recordSettledDelivery(
  ctx: RoutinesCtx,
  delivery: DeliveryRecord,
  status: RoutineRun["status"],
  reason: string | null,
): RoutineRun | null | Promise<RoutineRun | null> {
  const persist = [...ctx.recorders].at(-1);
  if (persist !== undefined) return persist(delivery, status, reason);
  // The watcher can stop Captain before loading the replacement. Keep both
  // the outcome and the in-flight claim until the replacement can record it.
  return new Promise((resolve, reject) => {
    ctx.waiting.push((recorder) => {
      try {
        resolve(recorder(delivery, status, reason));
      } catch (error) {
        reject(error);
      }
    });
  });
}

async function alreadyQueued(ctx: RoutinesCtx, routine: Routine): Promise<boolean | "unreadable"> {
  try {
    const rows = await boundedThread(
      ctx,
      () => ctx.deps.bb.sdk.threads.queuedMessages.list({ threadId: routine.captainId }),
      "reading the queue",
    );
    const token = wakeToken(routine.id);
    return rows.some(
      (row) =>
        PENDING_QUEUE_STATES.has(row.state) &&
        row.content.some((part) => part.type === "text" && part.text.startsWith(token)),
    );
  } catch (error) {
    ctx.deps.bb.log.warn(
      `queue of ${routine.captainId} not read for ${routine.id}: ${errorMessage(error)}`,
    );
    return "unreadable";
  }
}

function resolveFireRoutine(ctx: RoutinesCtx, routineId: string, automationId: string): Routine {
  const routine = ctx.deps.store.routine(routineId);
  if (routine === null) {
    throw new Refusal([
      {
        reason: `no routine ${routineId}`,
        fix: "nothing to run; Captain deletes the automation on its next start",
      },
    ]);
  }
  if (automationId !== routine.automationId) {
    throw new Refusal([
      {
        reason: `automation ${automationId || "(none)"} no longer schedules ${routine.id}`,
        fix: "nothing to run; Captain deletes the stale automation on its next start",
      },
    ]);
  }
  return routine;
}

async function ensureLiveCaptainForFire(
  ctx: RoutinesCtx,
  routine: Routine,
  delivery: DeliveryRecord,
): Promise<void> {
  const captainRow = ctx.deps.store.captain(routine.captainId);
  const thread = await boundedThread(
    ctx,
    () => ctx.deps.bb.sdk.threads.get({ threadId: routine.captainId }),
    "reading the Captain",
  ).catch((error: unknown) => {
    requireActiveGeneration(ctx);
    if (isMissing(error)) return null;
    // Recorded, so a spent one-shot shows as missed with this reason.
    recordRun(ctx, delivery, "failed", errorMessage(error));
    throw error;
  });
  requireActiveGeneration(ctx);
  if (captainRow === null || thread === null || thread.deletedAt != null) {
    recordRun(ctx, delivery, "failed", "Captain deleted");
    void removeCaptainRoutines(ctx, routine.captainId).catch((error: unknown) =>
      ctx.deps.bb.log.warn(`routines of ${routine.captainId} not removed: ${errorMessage(error)}`),
    );
    throw new Refusal([
      { reason: `${routine.captainId} was deleted`, fix: "its routines are removed" },
    ]);
  }
  if (captainRow.archivedAt !== null || thread.archivedAt !== null) {
    recordRun(ctx, delivery, "failed", "Captain archived");
    // Inside this routine's lock: pause this one directly, the others after.
    await pauseOne(ctx, routine);
    requireActiveGeneration(ctx);
    void pauseCaptainRoutines(ctx, routine.captainId, routine.id);
    throw new Refusal([
      {
        reason: `${captainRow.name} Captain is archived`,
        fix: "its routines are paused; unarchive it and resume them",
      },
    ]);
  }
}

async function sendRoutineWake(
  ctx: RoutinesCtx,
  routine: Routine,
  delivery: DeliveryRecord,
  text: string,
  release: () => void,
): Promise<FireResult> {
  const outcome = ctx.deps.bb.sdk.threads
    .send({
      threadId: routine.captainId,
      mode: "queue-if-active",
      input: [{ type: "text", text, mentions: [] }],
    })
    .then(
      (result) => ({
        status: result.delivery === "queued" ? ("queued" as const) : ("sent" as const),
        reason: null,
      }),
      (error: unknown) => ({ status: "failed" as const, reason: errorMessage(error) }),
    )
    .then(async ({ status, reason }) => ({
      status,
      reason,
      run: await recordSettledDelivery(ctx, delivery, status, reason),
    }))
    .finally(release);
  let settled: Awaited<typeof outcome>;
  try {
    settled = await boundedThread(ctx, () => outcome, "sending the wake");
  } catch (error) {
    throw new Refusal([
      {
        reason: `no answer yet: ${errorMessage(error)}`,
        fix: "Captain records the run when bb answers; runs until then are skipped",
      },
    ]);
  }
  if (settled.status === "failed") {
    throw new Refusal([
      { reason: `not sent to the Captain: ${settled.reason}`, fix: "the next run tries again" },
    ]);
  }
  if (settled.run === null) {
    throw new Refusal([
      {
        reason: `routine ${routine.id} was retired during delivery`,
        fix: "bb captain routine list",
      },
    ]);
  }
  return { state: settled.status, run: settled.run };
}

async function fireRoutine(
  ctx: RoutinesCtx,
  routineId: string,
  call: { automationId: string; runId: string | null },
): Promise<FireResult> {
  return serial(ctx, `routine:${routineId}`, async () => {
    requireActiveGeneration(ctx);
    const routine = resolveFireRoutine(ctx, routineId, call.automationId);
    const trigger: RoutineRunTrigger =
      call.runId !== null &&
      ctx.deps.store.takeTestRun(call.runId, ctx.deps.now() - TEST_RUN_TTL_MS)
        ? "test"
        : "schedule";
    const delivery: DeliveryRecord = {
      routine,
      run: {
        routineId: routine.id,
        trigger,
        at: ctx.deps.now(),
        ...(trigger === "test" && call.runId !== null ? { automationRunId: call.runId } : {}),
      },
    };
    await ensureLiveCaptainForFire(ctx, routine, delivery);
    if (ctx.delivering.has(routine.id)) {
      return {
        state: "skipped",
        run: recordRun(ctx, delivery, "skipped", "previous delivery in flight"),
      };
    }
    const wake = `${wakeToken(routine.id)}${JSON.stringify(routine.name)} · ${trigger === "test" ? "test" : "scheduled"}`;
    const text = `${wake}\n\n${ctx.deps.files.read("routine", {
      id: routine.id,
      instruction: routine.instruction,
      why: trigger === "test" ? "as a test run" : "on its schedule",
    })}`;
    // Claim before reading the queue, so reload cannot create a second reader
    // with the same empty snapshot. Keep the claim through the send's settlement.
    const release = () => {
      ctx.delivering.delete(routine.id);
      ctx.forgetDeliveryState();
    };
    ctx.delivering.add(routine.id);
    let queued: boolean | "unreadable";
    try {
      queued = await alreadyQueued(ctx, routine);
      requireActiveGeneration(ctx);
    } catch (error) {
      release();
      throw error;
    }
    if (queued !== false) {
      release();
      const reason = queued === "unreadable" ? "queue unreadable" : "previous run still queued";
      return { state: "skipped", run: recordRun(ctx, delivery, "skipped", reason) };
    }
    return sendRoutineWake(ctx, routine, delivery, text, release);
  });
}

// --- Reconcile & lifecycle ---

async function pauseRunning(ctx: RoutinesCtx, routine: Routine): Promise<boolean> {
  const found = targetOf(ctx, routine);
  if (found === null) return false;
  try {
    const status = await ctx.deps.automations.get(found);
    if (!status.enabled) return false;
    await ctx.deps.automations.pause(found);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

function pauseOne(ctx: RoutinesCtx, routine: Routine): Promise<boolean> {
  return pauseRunning(ctx, routine).catch((error: unknown) => {
    ctx.deps.bb.log.warn(`routine ${routine.id} not paused: ${errorMessage(error)}`);
    return false;
  });
}

async function pauseCaptainRoutines(
  ctx: RoutinesCtx,
  captainId: string,
  skip?: string,
): Promise<string[]> {
  const paused: string[] = [];
  for (const routine of ctx.deps.store.routinesOf(captainId)) {
    if (routine.id === skip) continue;
    const done = await serial(ctx, `routine:${routine.id}`, async () => {
      const latest = ctx.deps.store.routine(routine.id);
      return latest === null ? false : pauseOne(ctx, latest);
    });
    if (done) paused.push(routine.id);
  }
  if (paused.length > 0) changed(ctx, captainId);
  return paused;
}

async function removeCaptainRoutines(ctx: RoutinesCtx, captainId: string): Promise<void> {
  // Creates still queued are refused. One already running inserted its row
  // and holds that routine's lock, so the loop below waits for it.
  ctx.removing.add(captainId);
  for (const routine of ctx.deps.store.routinesOf(captainId)) {
    const remove = async () => {
      const latest = ctx.deps.store.routine(routine.id);
      if (latest !== null) await retireRoutine(ctx, latest);
    };
    await serial(ctx, `routine:${routine.id}`, remove);
  }
  changed(ctx, captainId);
}

async function rescheduleRoutine(
  ctx: RoutinesCtx,
  routineId: string,
  known?: ReadonlySet<string>,
): Promise<void> {
  const routine = ctx.deps.store.routine(routineId);
  if (
    routine === null ||
    (routine.automationId !== null && ctx.deps.store.deletePending(routineId, routine.automationId))
  ) {
    return;
  }
  const owner = ctx.deps.store.captain(routine.captainId);
  if (owner === null || owner.archivedAt !== null) return;
  // Migrate owns these automations until its hand-off turns them on.
  if (routinesFenced(ctx, routine.captainId)) return;
  if (routine.automationId !== null && known?.has(routine.automationId) === true) return;
  const found = targetOf(ctx, routine);
  if (found !== null) {
    // Made after the list was read, or not listed: ask for it directly.
    const gone = await ctx.deps.automations.get(found).then(
      () => false,
      (error: unknown) => {
        if (isMissing(error)) return true;
        throw error;
      },
    );
    if (!gone) return;
  }
  if (isSpent(ctx, routine.schedule)) {
    if (routine.automationId !== null)
      ctx.deps.store.updateRoutine(routine.id, { automationId: null }, ctx.deps.now());
    return;
  }
  const automationId = await makeAutomation(
    ctx,
    { threadId: owner.threadId, name: owner.name, homeProjectId: owner.homeProjectId },
    routine,
    true,
  );
  ctx.deps.store.updateRoutine(routine.id, { automationId }, ctx.deps.now());
  changed(ctx, routine.captainId);
}

async function reconcileRoutines(ctx: RoutinesCtx, signal?: AbortSignal): Promise<boolean> {
  if (ctx.state.reconciled) return true;
  const projects = new Set<string>();
  for (const routine of ctx.deps.store.allRoutines()) {
    const owner = ctx.deps.store.captain(routine.captainId);
    if (owner !== null) projects.add(owner.homeProjectId);
  }
  for (const captain of ctx.deps.store.liveCaptains()) projects.add(captain.homeProjectId);
  for (const cleanup of ctx.deps.store.cleanups()) {
    if (cleanup.kind === "delete") projects.add(cleanup.projectId);
  }
  const listed: { projectId: string; automationId: string; routineId: string }[] = [];
  try {
    for (const projectId of projects) {
      if (signal?.aborted === true) return false;
      for (const row of await ctx.deps.automations.listRoutineAutomations(projectId)) {
        listed.push({ projectId, ...row });
      }
    }
  } catch (error) {
    if (!ctx.state.reconcileWarned)
      ctx.deps.bb.log.warn(`routines not reconciled yet: ${errorMessage(error)}`);
    ctx.state.reconcileWarned = true;
    return false;
  }
  const orphans = await runMaintenanceItems(
    ctx,
    listed,
    async (row) =>
      serial(ctx, `routine:${row.routineId}`, async () => {
        if (ctx.deps.store.routine(row.routineId)?.automationId === row.automationId) return true;
        const found = { projectId: row.projectId, automationId: row.automationId };
        // Never delete what Captain did not make: the script and env must be exactly its own.
        // An exact copy is deleted on purpose: it would fire this same routine a second time.
        if (!(await ctx.deps.automations.ownedBy(found, row.routineId))) return true;
        await deleteAutomation(ctx, found, row.routineId);
        return true;
      }).catch((error: unknown) => {
        ctx.deps.bb.log.warn(`automation ${row.automationId} not checked: ${errorMessage(error)}`);
        return false;
      }),
    signal,
  );
  const known = new Set(listed.map((row) => row.automationId));
  await runMaintenanceItems(
    ctx,
    ctx.deps.store.allRoutines(),
    (routine) =>
      serial(ctx, `routine:${routine.id}`, () => rescheduleRoutine(ctx, routine.id, known)).catch(
        (error: unknown) => {
          ctx.deps.store.addCleanup(
            { kind: "repair", routineId: routine.id },
            errorMessage(error),
            ctx.deps.now(),
          );
        },
      ),
    signal,
  );
  // A stopped pass skipped items, so it proves nothing.
  ctx.state.reconciled = signal?.aborted !== true && orphans.every(Boolean);
  return ctx.state.reconciled;
}

async function drainRoutineCleanup(ctx: RoutinesCtx, signal?: AbortSignal): Promise<void> {
  await runMaintenanceItems(
    ctx,
    ctx.deps.store.cleanups(),
    async (cleanup: Cleanup) => {
      try {
        if (cleanup.kind === "delete") {
          const found = { projectId: cleanup.projectId, automationId: cleanup.automationId };
          // Recheck against the recorded basis: an automation changed since is no longer Captain's.
          const owned =
            cleanup.routineId === null
              ? false
              : await ctx.deps.automations
                  .ownedBy(found, cleanup.routineId)
                  .catch((error: unknown) => {
                    if (isMissing(error)) return null;
                    throw error;
                  });
          if (owned === true) {
            await ctx.deps.automations.delete(found).catch((error: unknown) => {
              if (!isMissing(error)) throw error;
            });
          } else if (owned === false) {
            ctx.deps.bb.log.warn(
              `delete of ${cleanup.automationId} dropped: it is no longer Captain's`,
            );
          }
        } else {
          await serial(ctx, `routine:${cleanup.routineId}`, () =>
            rescheduleRoutine(ctx, cleanup.routineId),
          );
        }
        ctx.deps.store.removeCleanup(cleanup.key);
      } catch (error) {
        ctx.deps.store.setCleanupError(cleanup.key, errorMessage(error));
      }
    },
    signal,
  );
}

function buildSeedDeps(ctx: RoutinesCtx) {
  return {
    store: ctx.deps.store,
    files: ctx.deps.files,
    now: ctx.deps.now,
    timezone: ctx.deps.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    isDisposed: () => ctx.state.disposed,
    isLiveInStore: (captainId: string) => {
      const live = ctx.deps.store.captain(captainId);
      return (
        !ctx.removing.has(captainId) &&
        !ctx.archived.has(captainId) &&
        live !== null &&
        live.archivedAt === null
      );
    },
    markArchived: (captainId: string) => {
      ctx.archived.add(captainId);
    },
    getThread: (threadId: string) =>
      boundedThread(ctx, () => ctx.deps.bb.sdk.threads.get({ threadId }), "reading the Captain"),
    createRoutine: (captain: RoutineOwner, fields: RoutineFields) =>
      createRoutineOp(ctx, captain, fields),
  };
}

async function seedCaptainRoutineDefaults(
  ctx: RoutinesCtx,
  captain: RoutineOwner,
): Promise<SeedResult> {
  if (ctx.state.disposed) return { complete: false, warnings: [] };
  if (unseededSpecs(ctx.deps.store, captain.threadId).length === 0) {
    return { complete: true, warnings: [] };
  }
  const seedDeps = buildSeedDeps(ctx);
  return serial(ctx, `seed:${captain.threadId}`, () => seedCaptainDefaults(seedDeps, captain));
}

function maintainedCaptains(ctx: RoutinesCtx) {
  return ctx.deps.store
    .liveCaptains()
    .filter(
      (captain) =>
        !ctx.removing.has(captain.threadId) &&
        !ctx.archived.has(captain.threadId) &&
        !routinesFenced(ctx, captain.threadId),
    );
}

/** A Captain `bb captain migrate` is moving, or one whose routines it has not turned on yet. */
function routinesFenced(ctx: RoutinesCtx, captainId: string): boolean {
  return (
    movingClaim(ctx.deps.store, captainId) !== null ||
    arrivingClaim(ctx.deps.store, captainId, "routines-on") !== null
  );
}

/** Refuse a routine write while migrate holds this Captain's routines (BBP-292). */
function fenceRoutines(ctx: RoutinesCtx, captainId: string): void {
  refuseWhileMigrating(ctx.deps.store, captainId, "changing routines", "routines-on");
}

/** One result for a batch of maintenance items: complete only if every item ran and completed. */
function mergeResults(results: readonly (SeedResult | undefined)[], expected: number): SeedResult {
  return {
    complete: results.length === expected && results.every((result) => result?.complete === true),
    warnings: results.flatMap((result) => result?.warnings ?? []),
  };
}

const ownerFromRow = (captain: {
  threadId: string;
  name: string;
  homeProjectId: string;
}): RoutineOwner => ({
  threadId: captain.threadId,
  name: captain.name,
  homeProjectId: captain.homeProjectId,
});

async function seedMissingDefaults(ctx: RoutinesCtx, signal?: AbortSignal): Promise<SeedResult> {
  const unseeded = maintainedCaptains(ctx).filter(
    (captain) => unseededSpecs(ctx.deps.store, captain.threadId).length > 0,
  );
  if (unseeded.length === 0) return { complete: true, warnings: [] };
  const results = await runMaintenanceItems(
    ctx,
    unseeded,
    (captain) => seedCaptainRoutineDefaults(ctx, ownerFromRow(captain)),
    signal,
  );
  return mergeResults(results, unseeded.length);
}

type StaleRoutineDefault = StaleDefault & { routine: Routine };
type StaleCaptainDefaults = { owner: RoutineOwner; stale: StaleRoutineDefault[] };

/**
 * Move each routine still carrying an earlier shipped default body to the
 * current one, through the routine update so it keeps its id, name, schedule,
 * paused state, runs and automation. It writes only if the routine is
 * unchanged since it was read; one changed meanwhile waits for the next pass.
 */
async function refreshStaleDefaults(ctx: RoutinesCtx, signal?: AbortSignal): Promise<SeedResult> {
  const targets = refreshTargets(ctx.deps.files);
  const captains = maintainedCaptains(ctx).flatMap((captain): StaleCaptainDefaults[] => {
    const stale = ctx.deps.store
      .routinesOf(captain.threadId)
      .flatMap((routine): StaleRoutineDefault[] => {
        const found = staleDefault(routine.instruction, targets);
        return found === null ? [] : [{ ...found, routine }];
      });
    return stale.length === 0 ? [] : [{ owner: ownerFromRow(captain), stale }];
  });
  if (captains.length === 0) return { complete: true, warnings: [] };
  const results = await runMaintenanceItems(
    ctx,
    captains,
    (captain) => refreshCaptainDefaults(ctx, captain),
    signal,
  );
  return mergeResults(results, captains.length);
}

async function refreshCaptainDefaults(
  ctx: RoutinesCtx,
  { owner, stale }: StaleCaptainDefaults,
): Promise<SeedResult> {
  // A native archive leaves the store row live, and a reload forgets `ctx.archived`.
  const target = await checkTarget(buildSeedDeps(ctx), owner, "updated");
  if (target.state === "skip") return { complete: true, warnings: [] };
  if (target.state === "retry") {
    return { complete: false, warnings: target.warning === "" ? [] : [target.warning] };
  }
  const results: SeedResult[] = [];
  let moved = false;
  for (const item of stale) {
    if (ctx.state.disposed) break;
    const result = await refreshStaleDefault(ctx, owner, item);
    moved ||= result.moved;
    results.push(result);
  }
  if (moved) changed(ctx, owner.threadId);
  return mergeResults(results, stale.length);
}

async function refreshStaleDefault(
  ctx: RoutinesCtx,
  owner: RoutineOwner,
  { routine, spec, from, body }: StaleRoutineDefault,
): Promise<SeedResult & { moved: boolean }> {
  try {
    await writeRoutineUpdate(ctx, routine, { instruction: body }, routine.updatedAt, () => {});
  } catch (error) {
    if (error instanceof StaleRoutine) return { complete: false, warnings: [], moved: false };
    // Retry a first failure at the next 60 s pass; a repeat waits for the 15-minute one.
    const repeat = ctx.refreshFailed.has(routine.id);
    ctx.refreshFailed.add(routine.id);
    return {
      complete: repeat,
      warnings: [
        `routine ${routine.id} of ${owner.name} not moved to the current ${JSON.stringify(spec.name)} default: ${errorMessage(error)}`,
      ],
      moved: false,
    };
  }
  ctx.refreshFailed.delete(routine.id);
  ctx.deps.bb.log.info(
    `routine ${routine.id} of Captain ${owner.name} (${owner.threadId}) moved from the ${JSON.stringify(spec.name)} default of ${from} to the current one`,
  );
  return { complete: true, warnings: [], moved: true };
}

/**
 * Bring every live Captain's built-in routines up to date: seed defaults it
 * never had, then move unedited routines off earlier default bodies. Runs at
 * start and on each maintenance pass; both halves are idempotent.
 */
async function backfillRoutineDefaults(
  ctx: RoutinesCtx,
  signal?: AbortSignal,
): Promise<{ complete: boolean; warnings: string[] }> {
  const stopped = () => signal?.aborted === true || ctx.state.disposed;
  if (stopped()) return { complete: false, warnings: [] };
  if (ctx.state.backfillInFlight !== null) return ctx.state.backfillInFlight;
  const pass = (async () => {
    const seeded = await seedMissingDefaults(ctx, signal);
    const refreshed = stopped()
      ? { complete: false, warnings: [] }
      : await refreshStaleDefaults(ctx, signal);
    const complete = !stopped() && seeded.complete && refreshed.complete;
    const warnings = [...seeded.warnings, ...refreshed.warnings];
    if (complete) {
      for (const warning of warnings) ctx.deps.bb.log.warn(warning);
      ctx.state.backfillWarned = false;
    } else if (warnings.length > 0 && !ctx.state.backfillWarned) {
      for (const warning of warnings) ctx.deps.bb.log.warn(warning);
      ctx.state.backfillWarned = true;
    }
    return { complete, warnings };
  })();
  ctx.state.backfillInFlight = pass;
  try {
    return await pass;
  } finally {
    if (ctx.state.backfillInFlight === pass) ctx.state.backfillInFlight = null;
  }
}

async function maintainRoutines(
  ctx: RoutinesCtx,
  signal?: AbortSignal,
): Promise<{ pending: boolean }> {
  const step = async (name: string, work: () => Promise<unknown>) => {
    if (signal?.aborted === true) return;
    try {
      await slowWarning(ctx, work(), ctx.deadlineMs * 3, name);
    } catch (error) {
      ctx.deps.bb.log.warn(`routine maintenance: ${name} skipped: ${errorMessage(error)}`);
    }
  };
  let defaultsComplete = false;
  await step("defaults", async () => {
    defaultsComplete = (await backfillRoutineDefaults(ctx, signal)).complete;
  });
  await step("reconcile", () => reconcileRoutines(ctx, signal));
  await step("cleanup", () => drainRoutineCleanup(ctx, signal));
  return {
    pending: !defaultsComplete || !ctx.state.reconciled || ctx.deps.store.cleanups().length > 0,
  };
}

function registerRoutineHooks(
  ctx: RoutinesCtx,
  host: Pick<BbPluginApi, "events" | "background">,
): void {
  host.events.on("thread.archived", ({ thread }) => {
    if (ctx.deps.store.captain(thread.id) === null) return;
    ctx.archived.add(thread.id);
    void pauseCaptainRoutines(ctx, thread.id).catch((error: unknown) =>
      ctx.deps.bb.log.warn(`routines of ${thread.id} not paused: ${errorMessage(error)}`),
    );
  });
  host.events.on("thread.unarchived", ({ thread }) => {
    ctx.archived.delete(thread.id);
  });
  host.events.on("thread.deleted", ({ thread }) => {
    ctx.archived.delete(thread.id);
    if (ctx.deps.store.captain(thread.id) === null) return;
    void removeCaptainRoutines(ctx, thread.id).catch((error: unknown) =>
      ctx.deps.bb.log.warn(`routines of ${thread.id} not removed: ${errorMessage(error)}`),
    );
  });
  host.background.service("routines", {
    async start(signal) {
      while (!signal.aborted) {
        let pending = true;
        try {
          pending = (await maintainRoutines(ctx, signal)).pending;
        } catch (error) {
          ctx.deps.bb.log.warn(`routine maintenance failed: ${errorMessage(error)}`);
        }
        // Stopped while that pass ran: leave now rather than wait out the sleep.
        if (signal.aborted) break;
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, pending ? 60_000 : 15 * 60_000);
          signal.addEventListener("abort", done, { once: true });
        });
      }
    },
  });
}

export function createRoutines(deps: RoutinesDeps) {
  const { bb, store } = deps;
  const dataDir = bb.server.experimental_dataDir;
  const deliveries = (processState.captainRoutineDeliveries ??= new Map<string, DeliveryState>());
  const deliveryState = deliveries.get(dataDir) ?? {
    pending: new Set<string>(),
    recorders: new Set<RecordDelivery>(),
  };
  deliveries.set(dataDir, deliveryState);
  // A live upgrade can inherit this process state from an older generation.
  const waiting = (deliveryState.waiting ??= []);
  const forgetDeliveryState = () => {
    if (
      deliveries.get(dataDir) === deliveryState &&
      deliveryState.pending.size === 0 &&
      deliveryState.recorders.size === 0
    ) {
      deliveries.delete(dataDir);
    }
  };

  const ctx: RoutinesCtx = {
    deps,
    deadlineMs: deps.maintenanceDeadlineMs ?? 20_000,
    threadDeadlineMs: deps.threadDeadlineMs ?? 10_000,
    locks: new Map(),
    delivering: deliveryState.pending,
    recorders: deliveryState.recorders,
    waiting,
    removing: new Set(),
    archived: new Set(),
    refreshFailed: new Set(),
    state: {
      disposed: false,
      reconciled: false,
      reconcileWarned: false,
      backfillWarned: false,
      backfillInFlight: null,
    },
    forgetDeliveryState,
  };

  const persistDelivery: RecordDelivery = ({ routine, run }, status, reason) => {
    const latest = store.routine(routine.id);
    if (latest === null) return null;
    const sameSchedule =
      latest.automationId === routine.automationId &&
      JSON.stringify(latest.schedule) === JSON.stringify(routine.schedule);
    const recorded = store.recordRoutineRun({ ...run, status, reason }, sameSchedule);
    changed(ctx, routine.captainId);
    return recorded;
  };
  deliveryState.recorders.add(persistDelivery);
  bb.onDispose(() => {
    ctx.state.disposed = true;
    deliveryState.recorders.delete(persistDelivery);
    forgetDeliveryState();
  });
  for (const complete of waiting.splice(0)) complete(persistDelivery);

  return {
    parseFields: (input: z.input<typeof routineFieldsSchema>, newSchedule?: boolean) =>
      parseRoutineFields(ctx, input, newSchedule),
    view: (routine: Routine) => viewRoutine(ctx, routine),
    list: (captainId: string) =>
      Promise.all(store.routinesOf(captainId).map((routine) => viewRoutine(ctx, routine))),
    create: (
      captain: RoutineOwner,
      input: z.input<typeof routineFieldsSchema>,
      options?: { paused?: boolean },
    ) => {
      fenceRoutines(ctx, captain.threadId);
      return createRoutineOp(ctx, captain, input, options);
    },
    update: (
      routine: Routine,
      patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
      expectedUpdatedAt?: number,
    ) => {
      fenceRoutines(ctx, routine.captainId);
      return updateRoutineOp(ctx, routine, patchFrom, expectedUpdatedAt);
    },
    act: (routine: Routine, action: RoutineAction) => {
      fenceRoutines(ctx, routine.captainId);
      return actOnRoutine(ctx, routine, action);
    },
    fire: (routineId: string, call: { automationId: string; runId: string | null }) =>
      fireRoutine(ctx, routineId, call),
    pauseCaptain: (captainId: string, skip?: string) => pauseCaptainRoutines(ctx, captainId, skip),
    removeCaptain: (captainId: string) => removeCaptainRoutines(ctx, captainId),
    seedDefaults: (captain: RoutineOwner) => seedCaptainRoutineDefaults(ctx, captain),
    backfillDefaults: (signal?: AbortSignal) => backfillRoutineDefaults(ctx, signal),
    reconcile: (signal?: AbortSignal) => reconcileRoutines(ctx, signal),
    maintain: (signal?: AbortSignal) => maintainRoutines(ctx, signal),
    /** Register the maintenance service and the bb events that pause or remove a Captain's routines. */
    register: (host: Pick<BbPluginApi, "events" | "background">) => registerRoutineHooks(ctx, host),
  };
}
