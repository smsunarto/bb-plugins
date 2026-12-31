import { dirname } from "node:path";
import { resolveDrivePath } from "./drive.ts";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { InstructionFiles } from "@bb-plugins/instructions";
import type { z } from "zod";
import {
  describeSchedule,
  oneShotDelivered,
  oneShotFired,
  routineFieldsSchema,
  routinesTag,
  type Routine,
  type RoutineAction,
  type RoutineFields,
  type RoutineRun,
  type RoutineRunTrigger,
  type RoutineView,
  type Schedule,
} from "../core/routines.ts";
import { isMissing, type AutomationsClient, type AutomationTarget } from "./automations-client.ts";
import { errorMessage } from "../core/errors.ts";
import { createKeyedLock, mapLimit, sleep, withDeadline } from "./deadline.ts";
import {
  checkTarget,
  planDefaultRefresh,
  seedCaptainDefaults,
  unseededSpecs,
  type RefreshWork,
  type SeedResult,
} from "./default-routines.ts";
import { Refusal, refuseWith } from "./output.ts";
import type { Fork, Run } from "./runtime.ts";
import { sweepFor, type SweepDeps } from "./sweeps.ts";
import type { Cleanup, RoutineDefaultSeed, Store } from "./store.ts";

/**
 * Routines: each is one script automation in bb Automations that calls the
 * hidden `bb captain routine fire`, which guards the run and sends the
 * Captain one message. Captain keeps no timer of its own; its maintenance
 * service repairs drift and retries failed Automations work, apart from the
 * crew check.
 */

export type RoutinesDeps = {
  run: Run;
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

/** Maintenance calls in flight at once, and the deadline on each. */
const MAINTENANCE_CONCURRENCY = 4;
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
export type Routines = ReturnType<typeof createRoutines>;

type RoutinePatch = Partial<z.input<typeof routineFieldsSchema>>;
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

type DeliveryRecord = {
  wake?: string;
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

const seedResult = (complete: boolean, warnings: string[] = []): SeedResult => ({
  complete,
  warnings,
});
const nullIfMissing = <T>(p: Promise<T>): Promise<T | null> =>
  p.catch((e: unknown) => {
    if (isMissing(e)) return null;
    throw e;
  });

const automationsRefused = (error: unknown): Refusal =>
  error instanceof Refusal
    ? error
    : new Refusal([
        {
          reason: `bb Automations did not take it: ${errorMessage(error)}`,
          fix: "check `bb plugin list` shows automations running, then rerun",
        },
      ]);

const mergeResults = (
  results: readonly (SeedResult | undefined)[],
  expected: number,
): SeedResult => ({
  complete: results.length === expected && results.every((r) => r?.complete === true),
  warnings: results.flatMap((r) => r?.warnings ?? []),
});

function createCtx(deps: RoutinesDeps) {
  const { bb, store } = deps;
  const dataDir = bb.server.experimental_dataDir;
  const deliveries = (processState.captainRoutineDeliveries ??= new Map<string, DeliveryState>());
  let deliveryState = deliveries.get(dataDir);
  if (!deliveryState) {
    deliveryState = { pending: new Set(), recorders: new Set() };
    deliveries.set(dataDir, deliveryState);
  }
  // A live upgrade can inherit this process state from an older generation.
  const waiting = (deliveryState.waiting ??= []);
  const ctx = {
    ...deps,
    threadDeadlineMs: deps.threadDeadlineMs ?? 10_000,
    deadlineMs: deps.maintenanceDeadlineMs ?? 20_000,
    serial: createKeyedLock(),
    removing: new Set<string>(),
    archived: new Set<string>(),
    refreshFailed: new Set<string>(),
    // Fires and maintenance can overlap. Share the pass before reading due
    // pauses so a second snapshot cannot outlive the first pass's backoff.
    pausing: new Map<string, Promise<string[]>>(),
    delivering: deliveryState.pending,
    recorders: deliveryState.recorders,
    waiting,
    forgetDeliveryState: () => {
      if (
        deliveries.get(dataDir) === deliveryState &&
        deliveryState.pending.size === 0 &&
        deliveryState.recorders.size === 0
      )
        deliveries.delete(dataDir);
    },
    disposed: false,
    reconciled: false,
    reconcileWarned: false,
    backfillWarned: false,
    backfillInFlight: null as Promise<SeedResult> | null,
  };
  const persistDelivery: RecordDelivery = ({ routine, run, wake }, status, reason) => {
    const latest = store.routine(routine.id);
    if (latest === null) return null;
    const sameSchedule =
      latest.automationId === routine.automationId &&
      JSON.stringify(latest.schedule) === JSON.stringify(routine.schedule);
    const recorded = store.recordRoutineRun({ ...run, status, reason }, sameSchedule, wake);
    changed(ctx, routine.captainId);
    return recorded;
  };
  ctx.recorders.add(persistDelivery);
  bb.onDispose(() => {
    ctx.disposed = true;
    ctx.recorders.delete(persistDelivery);
    ctx.forgetDeliveryState();
  });
  for (const complete of waiting.splice(0)) complete(persistDelivery);
  return ctx;
}

type Ctx = ReturnType<typeof createCtx>;

const lockRoutine = <T>(c: Ctx, id: string, work: () => Promise<T>) =>
  c.serial(`routine:${id}`, work);
const changed = (c: Ctx, captainId: string) =>
  c.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
const isSpent = (c: Ctx, schedule: Schedule) => "at" in schedule && schedule.at <= c.now();
const boundedThread = <T>(c: Ctx, work: () => Promise<T>, what: string) =>
  withDeadline(
    work,
    c.threadDeadlineMs,
    undefined,
    `bb did not answer ${what} in ${c.threadDeadlineMs / 1000}s`,
  );
const getCaptainThread = (c: Ctx, threadId: string) =>
  boundedThread(c, () => c.bb.sdk.threads.get({ threadId }), "reading the Captain");
const makeAutomation = async (c: Ctx, owner: RoutineOwner, routine: Routine, enabled: boolean) =>
  (await c.automations.create(owner.homeProjectId, owner.name, routine, enabled)).id;
const isLiveInStore = (c: Ctx, id: string) => {
  const live = c.store.captain(id);
  return !c.removing.has(id) && !c.archived.has(id) && live !== null && live.archivedAt === null;
};
const maintainedCaptains = (c: Ctx) =>
  c.store
    .liveCaptainIdentities()
    .filter((x) => !c.removing.has(x.threadId) && !c.archived.has(x.threadId));

const requireActive = (c: Ctx): void => {
  if (c.disposed)
    refuseWith("Captain was reloaded before the operation finished", "the next run tries again");
};
const ownerOf = (c: Ctx, r: Routine): RoutineOwner =>
  c.store.captain(r.captainId) ??
  refuseWith(`routine ${r.id} has no Captain`, "bb captain routine list");
const targetOf = (c: Ctx, r: Routine): AutomationTarget | null =>
  r.automationId === null
    ? null
    : { projectId: ownerOf(c, r).homeProjectId, automationId: r.automationId };
const requireTarget = (c: Ctx, r: Routine): AutomationTarget =>
  targetOf(c, r) ??
  refuseWith(
    `routine ${r.id} has no schedule`,
    `bb captain routine update ${r.id} --cron <cron> to schedule it again`,
  );
const currentRoutine = (c: Ctx, id: string): Routine =>
  c.store.routine(id) ?? refuseWith(`routine ${id} was removed`, "bb captain routine list");

async function settleDelete(c: Ctx, key: string, found: AutomationTarget): Promise<void> {
  try {
    await nullIfMissing(c.automations.delete(found));
    c.store.removeCleanup(key);
  } catch (error) {
    c.store.setCleanupError(key, errorMessage(error));
  }
}

async function retireRoutine(c: Ctx, routine: Routine): Promise<void> {
  const found = targetOf(c, routine);
  const key = c.store.retireRoutine(routine.id, found, c.now());
  if (key !== null && found !== null) await settleDelete(c, key, found);
}

/**
 * Parse fields the way the CLI and the app share. A new one-shot must be in
 * the future; `newSchedule: false` keeps a spent one-shot editable by name
 * or instruction.
 */
function parseFields(
  c: Ctx,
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

function routinePreview(c: Ctx, routine: Routine) {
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

async function view(c: Ctx, routine: Routine): Promise<RoutineView> {
  const tz = "at" in routine.schedule ? c.defaultTimezone : routine.schedule.timezone;
  const found = targetOf(c, routine);
  let automation: RoutineView["automation"] = null;
  let automationError: string | null =
    found === null && !oneShotFired(routine)
      ? "no schedule; update the routine to schedule it again"
      : null;
  let stopped = found === null;
  if (found !== null) {
    try {
      const { enabled, nextRunAt, lastRunAt } = await c.automations.get(found);
      automation = { enabled, nextRunAt, lastRunAt };
      stopped = !enabled;
    } catch (error) {
      automationError = isMissing(error)
        ? "its automation was deleted; update the routine to schedule it again"
        : `Schedule unavailable: ${errorMessage(error)}`;
    }
  }
  const delivered = oneShotDelivered(routine);
  return {
    ...routine,
    ...routinePreview(c, routine),
    when: describeSchedule(routine.schedule, tz),
    lastRun: c.store.routineRuns(routine.id, 1)[0] ?? null,
    automation,
    automationError,
    done: stopped && delivered,
    missed: stopped && oneShotFired(routine) && !delivered,
  };
}

// --- CRUD ---

async function createRoutine(
  c: Ctx,
  captain: RoutineOwner,
  input: z.input<typeof routineFieldsSchema>,
  options: { paused?: boolean; defaultSeed?: RoutineDefaultSeed } = {},
): Promise<RoutineView> {
  const fields = parseFields(c, input);
  // Name changes run one at a time per Captain, so a reservation another
  // operation later releases never refuses this one.
  return c.serial(`names:${captain.threadId}`, async () => {
    c.store.requireAvailable(captain.threadId);
    // Native archive does not archive the registry row. Check after waiting for the name lock.
    const thread = await nullIfMissing(getCaptainThread(c, captain.threadId));
    if (
      !isLiveInStore(c, captain.threadId) ||
      thread === null ||
      thread.deletedAt != null ||
      thread.archivedAt !== null
    ) {
      refuseWith(`${captain.name} Captain is no longer live`, "no routine was added");
    }
    // The insert reserves the name; the routine lock is taken before any
    // await, so reconcile never sees the automation before its id is saved.
    const draft = c.store.createRoutine({
      ...fields,
      captainId: captain.threadId,
      at: c.now(),
      defaultSeed: options.defaultSeed,
    });
    return lockRoutine(c, draft.id, async () => {
      const automationId = await makeAutomation(c, captain, draft, options.paused !== true).catch(
        (error: unknown) => {
          c.store.deleteRoutine(draft.id);
          throw automationsRefused(error);
        },
      );
      const saved = c.store.updateRoutine(draft.id, { automationId }, c.now());
      changed(c, captain.threadId);
      return view(c, saved);
    });
  });
}

async function syncRoutineAutomation(
  c: Ctx,
  before: Routine,
  owner: RoutineOwner,
  fields: RoutineFields,
  nameChanged: boolean,
  scheduleChanged: boolean,
): Promise<string | null> {
  const found = targetOf(c, before);
  const remake = async () =>
    isSpent(c, fields.schedule) ? null : makeAutomation(c, owner, { ...before, ...fields }, true);
  if (found === null) return remake();
  try {
    if (nameChanged || scheduleChanged) {
      await c.automations.update(found, owner.name, {
        ...(nameChanged ? { name: fields.name } : {}),
        ...(scheduleChanged ? { schedule: fields.schedule } : {}),
      });
    } else {
      await c.automations.get(found);
    }
    if (scheduleChanged && oneShotFired(before)) await c.automations.resume(found);
    return before.automationId;
  } catch (error) {
    if (!isMissing(error)) throw error;
    return remake();
  }
}

/**
 * Apply a routine edit and keep its automation in step, then run `finish` on
 * the saved routine while still holding the routine's lock. Refuses with
 * `StaleRoutine` when `expectedUpdatedAt` no longer matches.
 */
async function writeRoutineUpdate<T>(
  c: Ctx,
  routine: Routine,
  patchFrom: InternalRoutinePatch | ((committed: Routine) => InternalRoutinePatch),
  expectedUpdatedAt: number | undefined,
  finish: (saved: Routine) => T | Promise<T>,
): Promise<T> {
  return lockRoutine(c, routine.id, async () => {
    const before = currentRoutine(c, routine.id);
    c.store.requireAvailable(before.captainId);
    if (expectedUpdatedAt !== undefined && before.updatedAt !== expectedUpdatedAt) {
      throw new StaleRoutine();
    }
    const patch = typeof patchFrom === "function" ? patchFrom(before) : patchFrom;
    const fields = parseFields(
      c,
      {
        name: patch.name ?? before.name,
        instruction: patch.instruction ?? before.instruction,
        schedule: patch.schedule ?? before.schedule,
      },
      patch.schedule !== undefined,
    );
    const owner = ownerOf(c, before);
    const nameChanged = fields.name !== before.name;
    const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(before.schedule);
    const apply = async () => {
      // Reserve the name now: a concurrent rename to it fails here, before any remote write.
      if (nameChanged) c.store.updateRoutine(before.id, { name: fields.name }, before.updatedAt);
      const automationId = await syncRoutineAutomation(
        c,
        before,
        owner,
        fields,
        nameChanged,
        scheduleChanged,
      ).catch((error: unknown) => {
        if (nameChanged) c.store.updateRoutine(before.id, { name: before.name }, before.updatedAt);
        throw automationsRefused(error);
      });
      const saved = c.store.updateRoutine(
        before.id,
        {
          ...fields,
          automationId,
          defaultKey: patch.defaultKey,
          seededHash: patch.seededHash,
        },
        Math.max(c.now(), before.updatedAt + 1),
      );
      return finish(saved);
    };
    // Lock order is routine, then names; create takes names, then a routine no one else holds.
    return nameChanged ? c.serial(`names:${owner.threadId}`, apply) : apply();
  });
}

async function act(
  c: Ctx,
  routine: Routine,
  action: RoutineAction,
): Promise<{ view: RoutineView | null; runId: string | null }> {
  return lockRoutine(c, routine.id, async () => {
    requireActive(c);
    const latest = currentRoutine(c, routine.id);
    c.store.requireAvailable(latest.captainId);
    const owner = ownerOf(c, latest);
    if (action === "delete") {
      await retireRoutine(c, latest);
      changed(c, owner.threadId);
      return { view: null, runId: null };
    }
    const found = requireTarget(c, latest);
    let runId: string | null = null;
    try {
      if (action === "pause" || action === "resume") await c.automations[action](found);
      else {
        runId = (await c.automations.run(found)).run.id;
        requireActive(c);
        // Durable, so a reload before the script's fire still finds it.
        c.store.addTestRun(runId, latest.id, c.now());
      }
    } catch (error) {
      throw automationsRefused(error);
    }
    requireActive(c);
    // A CLI toggle also supersedes any schedule snapshot the Overview read before it.
    const saved =
      action === "run"
        ? latest
        : c.store.updateRoutine(latest.id, {}, Math.max(c.now(), latest.updatedAt + 1));
    changed(c, owner.threadId);
    return { view: await view(c, saved), runId };
  });
}

// --- Delivery ---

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

async function alreadyQueued(c: Ctx, routine: Routine): Promise<boolean | "unreadable"> {
  try {
    const rows = await boundedThread(
      c,
      () => c.bb.sdk.threads.queuedMessages.list({ threadId: routine.captainId }),
      "reading the queue",
    );
    const token = wakeToken(routine.id);
    return rows.some(
      (row) =>
        PENDING_QUEUE_STATES.has(row.state) &&
        row.content.some((part) => part.type === "text" && part.text.startsWith(token)),
    );
  } catch (error) {
    c.bb.log.warn(
      `queue of ${routine.captainId} not read for ${routine.id}: ${errorMessage(error)}`,
    );
    return "unreadable";
  }
}

async function ensureLiveCaptainForFire(
  c: Ctx,
  routine: Routine,
  delivery: DeliveryRecord,
): Promise<void> {
  const captainRow = c.store.captain(routine.captainId);
  const thread = await getCaptainThread(c, routine.captainId).catch((error: unknown) => {
    requireActive(c);
    if (isMissing(error)) return null;
    // Recorded, so a spent one-shot shows as missed with this reason.
    recordRun(c, delivery, "failed", errorMessage(error));
    throw error;
  });
  requireActive(c);
  if (captainRow === null || thread === null || thread.deletedAt != null) {
    recordRun(c, delivery, "failed", "Captain deleted");
    scheduleCleanup(c, routine.captainId, "remove");
    refuseWith(`${routine.captainId} was deleted`, "its routines are removed");
  }
  if (captainRow.archivedAt !== null || thread.archivedAt !== null) {
    recordRun(c, delivery, "failed", "Captain archived");
    scheduleCleanup(c, routine.captainId, "pause");
    refuseWith(
      `${captainRow.name} Captain is archived`,
      "its routines are paused; unarchive it and resume them",
    );
  }
}

/** False only when a default crew sweep read the crew and found nothing for the Captain to judge. */
async function hasWork(c: Ctx, routine: Routine): Promise<boolean> {
  const sweep = sweepFor(routine.instruction);
  if (sweep === undefined) return true;
  return withDeadline(
    (signal) => c.run(sweep(c, routine.captainId), signal),
    c.threadDeadlineMs,
  ).catch((error: unknown) => {
    c.bb.log.warn(`crew not read for ${routine.id}, so it runs: ${errorMessage(error)}`);
    return true;
  });
}

async function sendRoutineWake(
  c: Ctx,
  routine: Routine,
  delivery: DeliveryRecord,
  text: string,
  release: () => void,
): Promise<FireResult> {
  const recordSettled = (status: RoutineRun["status"], reason: string | null) => {
    delivery.run.at = c.now();
    const persist = [...c.recorders].at(-1);
    if (persist !== undefined) return persist(delivery, status, reason);
    // The watcher can stop Captain before loading the replacement. Keep both
    // the outcome and the in-flight claim until the replacement can record it.
    return new Promise<RoutineRun | null>((resolve, reject) => {
      c.waiting.push((recorder) => {
        try {
          resolve(recorder(delivery, status, reason));
        } catch (error) {
          reject(error);
        }
      });
    });
  };
  const outcome = c.bb.sdk.threads
    .send({
      threadId: routine.captainId,
      mode: "queue-if-active",
      input: [{ type: "text", text, mentions: [] }],
    })
    .then(
      ({ delivery: mode }) => ({
        status: mode === "queued" ? ("queued" as const) : ("sent" as const),
        reason: null,
      }),
      (error: unknown) => ({ status: "failed" as const, reason: errorMessage(error) }),
    )
    .then(async ({ status, reason }) => ({
      status,
      reason,
      run: await recordSettled(status, reason),
    }))
    .finally(release);
  const settled = await boundedThread(c, () => outcome, "sending the wake").catch(
    (error: unknown) =>
      refuseWith(
        `no answer yet: ${errorMessage(error)}`,
        "Captain records the run when bb answers; runs until then are skipped",
      ),
  );
  if (settled.status === "failed")
    refuseWith(`not sent to the Captain: ${settled.reason}`, "the next run tries again");
  if (settled.run === null)
    refuseWith(`routine ${routine.id} was retired during delivery`, "bb captain routine list");
  return { state: settled.status, run: settled.run };
}

async function fire(
  c: Ctx,
  routineId: string,
  call: { automationId: string; runId: string | null },
): Promise<FireResult> {
  return lockRoutine(c, routineId, async () => {
    requireActive(c);
    const routine =
      c.store.routine(routineId) ??
      refuseWith(
        `no routine ${routineId}`,
        "nothing to run; Captain deletes the automation on its next start",
      );
    c.store.requireAvailable(routine.captainId);
    if (call.automationId !== routine.automationId) {
      refuseWith(
        `automation ${call.automationId || "(none)"} no longer schedules ${routine.id}`,
        "nothing to run; Captain deletes the stale automation on its next start",
      );
    }
    const trigger: RoutineRunTrigger =
      call.runId !== null && c.store.takeTestRun(call.runId, c.now() - TEST_RUN_TTL_MS)
        ? "test"
        : "schedule";
    const delivery: DeliveryRecord = {
      routine,
      run: {
        routineId: routine.id,
        trigger,
        at: c.now(),
        ...(trigger === "test" && call.runId !== null ? { automationRunId: call.runId } : {}),
      },
    };
    const skip = (reason: string): FireResult => ({
      state: "skipped",
      run: recordRun(c, delivery, "skipped", reason),
    });
    if (c.store.maintenance().enabled) return skip("Captain maintenance");
    await ensureLiveCaptainForFire(c, routine, delivery);
    const isTest = trigger === "test";
    if (!isTest && !(await hasWork(c, routine))) return skip(NO_CREW_WORK);
    requireActive(c);
    if (c.delivering.has(routine.id)) return skip("previous delivery in flight");
    const wake = `${wakeToken(routine.id)}${JSON.stringify(routine.name)} · ${isTest ? "test" : "scheduled"}`;
    let instruction: string;
    try {
      instruction = routine.instruction.replace(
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
    } catch (error) {
      return skip(errorMessage(error));
    }
    delivery.run.wakeId = crypto.randomUUID();
    const text = `${wake} · run ${delivery.run.wakeId}\n\n${c.files.read("routine", {
      id: routine.id,
      instruction,
      why: isTest ? "as a test run" : "on its schedule",
    })}`;
    // Claim before reading the queue, so reload cannot create a second reader
    // with the same empty snapshot. Keep the claim through the send's settlement.
    const release = () => {
      c.delivering.delete(routine.id);
      c.forgetDeliveryState();
    };
    c.delivering.add(routine.id);
    const queued = await alreadyQueued(c, routine)
      .then((result) => (requireActive(c), result))
      .catch((error: unknown) => {
        release();
        throw error;
      });
    if (queued !== false) {
      release();
      return skip(queued === "unreadable" ? "queue unreadable" : "previous run still queued");
    }
    delivery.wake = text;
    return sendRoutineWake(c, routine, delivery, text, release);
  });
}

// --- Maintenance ---

async function slowWarning<T>(c: Ctx, promise: Promise<T>, ms: number, label: string): Promise<T> {
  const timer = setTimeout(
    () => c.bb.log.warn(`routine maintenance: ${label} still running after ${ms / 1000}s`),
    ms,
  );
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
  }
}

const runMaintenanceItems = <T, R>(
  c: Ctx,
  items: readonly T[],
  run: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> =>
  mapLimit(
    items,
    MAINTENANCE_CONCURRENCY,
    (item) =>
      slowWarning(c, run(item), c.deadlineMs, "item").catch((error: unknown) => {
        c.bb.log.warn(`routine maintenance item skipped: ${errorMessage(error)}`);
        return undefined as R;
      }),
    signal,
  );

async function pauseOne(c: Ctx, routine: Routine): Promise<boolean | "retry"> {
  const found = targetOf(c, routine);
  if (found === null) return false;
  try {
    if (!(await c.automations.get(found)).enabled) return false;
    await c.automations.pause(found);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    c.bb.log.warn(`routine ${routine.id} not paused: ${errorMessage(error)}`);
    return "retry";
  }
}

function pauseCaptain(c: Ctx, captainId: string): Promise<string[]> {
  const current = c.pausing.get(captainId);
  if (current) return current;
  const pass = (async () => {
    const paused: string[] = [];
    for (const { routineId, attempts } of c.store.duePauses(captainId, c.now())) {
      await lockRoutine(c, routineId, async () => {
        const latest = c.store.routine(routineId);
        const result = latest?.captainId === captainId ? await pauseOne(c, latest) : false;
        if (result === "retry") {
          c.store.retryPause(captainId, routineId, c.now() + Math.min(15, 2 ** attempts) * 60_000);
          return;
        }
        c.store.finishPause(captainId, routineId);
        if (result) paused.push(routineId);
      });
    }
    if (paused.length > 0) changed(c, captainId);
    return paused;
  })().finally(() => c.pausing.delete(captainId));
  c.pausing.set(captainId, pass);
  return pass;
}

async function removeCaptain(c: Ctx, captainId: string): Promise<void> {
  // Creates still queued are refused. One already running inserted its row
  // and holds that routine's lock, so the loop below waits for it.
  c.removing.add(captainId);
  for (const { id } of c.store.routinesOf(captainId)) {
    await lockRoutine(c, id, async () => {
      const latest = c.store.routine(id);
      if (latest) await retireRoutine(c, latest);
    });
  }
  changed(c, captainId);
}

async function rescheduleRoutine(c: Ctx, routineId: string, known?: ReadonlySet<string>) {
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
  const found = targetOf(c, routine);
  // Made after the list was read, or not listed: ask for it directly.
  if (found && (await nullIfMissing(c.automations.get(found)))) return;
  if (isSpent(c, routine.schedule)) {
    if (routine.automationId !== null)
      c.store.updateRoutine(routine.id, { automationId: null }, c.now());
    return;
  }
  const automationId = await makeAutomation(c, owner, routine, true);
  c.store.updateRoutine(routine.id, { automationId }, c.now());
  changed(c, routine.captainId);
}

async function reconcile(c: Ctx, signal?: AbortSignal): Promise<boolean> {
  if (c.reconciled) return true;
  const projects = new Set<string>([
    ...c.store.liveCaptainIdentities().map((x) => x.homeProjectId),
    ...c.store.allRoutines().flatMap((r) => {
      const owner = c.store.captain(r.captainId);
      return owner ? [owner.homeProjectId] : [];
    }),
    ...c.store.cleanups().flatMap((item) => (item.kind === "delete" ? [item.projectId] : [])),
  ]);
  const listed: { projectId: string; automationId: string; routineId: string }[] = [];
  try {
    for (const projectId of projects) {
      if (signal?.aborted) return false;
      for (const row of await c.automations.listRoutineAutomations(projectId))
        listed.push({ projectId, ...row });
    }
  } catch (error) {
    if (!c.reconcileWarned) c.bb.log.warn(`routines not reconciled yet: ${errorMessage(error)}`);
    c.reconcileWarned = true;
    return false;
  }
  const orphans = await runMaintenanceItems(
    c,
    listed,
    (row) =>
      lockRoutine(c, row.routineId, async () => {
        const routine = c.store.routine(row.routineId);
        if (routine?.automationId === row.automationId) return true;
        // A move between projects keeps two automations until it ends: look again then.
        if (routine && c.store.isMoving(routine.captainId)) return false;
        const found = { projectId: row.projectId, automationId: row.automationId };
        // Never delete what Captain did not make: the script and env must be exactly its own.
        // An exact copy is deleted on purpose: it would fire this same routine a second time.
        if ((await c.automations.ownership(found, row.routineId)).owned) {
          const key = c.store.addCleanup(
            { kind: "delete", ...found, routineId: row.routineId },
            "pending",
            c.now(),
          );
          await settleDelete(c, key, found);
        }
        return true;
      }).catch((error: unknown) => {
        c.bb.log.warn(`automation ${row.automationId} not checked: ${errorMessage(error)}`);
        return false;
      }),
    signal,
  );
  const known = new Set(listed.map((row) => row.automationId));
  await runMaintenanceItems(
    c,
    c.store.allRoutines(),
    (routine) =>
      lockRoutine(c, routine.id, () => rescheduleRoutine(c, routine.id, known)).catch(
        (error: unknown) => {
          c.store.addCleanup(
            { kind: "repair", routineId: routine.id },
            errorMessage(error),
            c.now(),
          );
        },
      ),
    signal,
  );
  // A stopped pass skipped items, so it proves nothing.
  return (c.reconciled = signal?.aborted !== true && orphans.every(Boolean));
}

async function drainCleanup(c: Ctx, signal?: AbortSignal): Promise<void> {
  await runMaintenanceItems(
    c,
    c.store.cleanups(),
    async (cleanup: Cleanup) => {
      try {
        if (cleanup.kind === "delete") {
          const found = { projectId: cleanup.projectId, automationId: cleanup.automationId };
          // Recheck against the recorded basis: an automation changed since is no longer Captain's.
          const detail =
            cleanup.routineId === null
              ? null
              : await nullIfMissing(c.automations.ownership(found, cleanup.routineId));
          if (detail?.owned === true) await nullIfMissing(c.automations.delete(found));
          else if (cleanup.routineId === null || detail?.owned === false)
            c.bb.log.warn(`delete of ${cleanup.automationId} dropped: it is no longer Captain's`);
        } else {
          await lockRoutine(c, cleanup.routineId, () => rescheduleRoutine(c, cleanup.routineId));
        }
        c.store.removeCleanup(cleanup.key);
      } catch (error) {
        c.store.setCleanupError(cleanup.key, errorMessage(error));
      }
    },
    signal,
  );
}

const seedDeps = (c: Ctx): Parameters<typeof seedCaptainDefaults>[0] => ({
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

async function seedDefaults(c: Ctx, captain: RoutineOwner): Promise<SeedResult> {
  if (c.disposed) return seedResult(false);
  if (unseededSpecs(c.store, captain.threadId).length === 0) return seedResult(true);
  return c.serial(`seed:${captain.threadId}`, () => seedCaptainDefaults(seedDeps(c), captain));
}

async function refreshStaleDefault(
  c: Ctx,
  owner: RoutineOwner,
  { routine, spec, body, hash }: RefreshWork["refresh"][number],
): Promise<SeedResult & { moved: boolean }> {
  try {
    await writeRoutineUpdate(
      c,
      routine,
      { instruction: body, defaultKey: spec.key, seededHash: hash },
      routine.updatedAt,
      () => {},
    );
  } catch (error) {
    if (error instanceof StaleRoutine) return { complete: false, warnings: [], moved: false };
    // Retry a first failure at the next 60 s pass; a repeat waits for the 15-minute one.
    const repeat = c.refreshFailed.has(routine.id);
    c.refreshFailed.add(routine.id);
    return {
      complete: repeat,
      warnings: [
        `routine ${routine.id} of ${owner.name} not moved to the current ${JSON.stringify(spec.name)} default: ${errorMessage(error)}`,
      ],
      moved: false,
    };
  }
  c.refreshFailed.delete(routine.id);
  c.bb.log.info(
    `routine ${routine.id} of Captain ${owner.name} (${owner.threadId}) moved to the current ${JSON.stringify(spec.name)} default`,
  );
  return { complete: true, warnings: [], moved: true };
}

/**
 * Adopt pre-existing un-stamped routines already matching a current default
 * body, then move each tracked unedited default routine to the current body
 * while keeping its id, name, schedule, paused state, runs and automation.
 */
async function refreshStaleDefaults(c: Ctx, signal?: AbortSignal): Promise<SeedResult> {
  const captains: { owner: RoutineOwner; stale: RefreshWork["refresh"] }[] = [];
  for (const captain of maintainedCaptains(c)) {
    const plan = planDefaultRefresh(c.files, c.store.routineSeedsOf(captain.threadId));
    for (const item of plan.adopt) {
      c.store.setRoutineDefaultSeed(item.routineId, item.defaultKey, item.seededHash);
    }
    if (plan.refresh.length > 0) captains.push({ owner: captain, stale: plan.refresh });
  }
  if (captains.length === 0) return seedResult(true);
  const results = await runMaintenanceItems(
    c,
    captains,
    async ({ owner, stale }) => {
      // A native archive leaves the store row live, and a reload forgets `archived`.
      const target = await checkTarget(seedDeps(c), owner, "updated");
      if (target.state === "skip") return seedResult(true);
      if (target.state === "retry") {
        return seedResult(false, target.warning === "" ? [] : [target.warning]);
      }
      const items: SeedResult[] = [];
      let moved = false;
      for (const item of stale) {
        if (c.disposed) break;
        const result = await refreshStaleDefault(c, owner, item);
        moved ||= result.moved;
        items.push(result);
      }
      if (moved) changed(c, owner.threadId);
      return mergeResults(items, stale.length);
    },
    signal,
  );
  return mergeResults(results, captains.length);
}

/**
 * Bring every live Captain's built-in routines up to date: retry unseeded
 * defaults, then move unedited routines whose default file changed. Runs at
 * start and on each maintenance pass; both halves are idempotent.
 */
function backfillDefaults(c: Ctx, signal?: AbortSignal): Promise<SeedResult> {
  const stopped = () => signal?.aborted === true || c.disposed;
  if (stopped()) return Promise.resolve(seedResult(false));
  if (c.backfillInFlight !== null) return c.backfillInFlight;
  const pass = (async () => {
    const unseeded = maintainedCaptains(c).filter(
      (captain) => unseededSpecs(c.store, captain.threadId).length > 0,
    );
    const seeded = mergeResults(
      await runMaintenanceItems(c, unseeded, (captain) => seedDefaults(c, captain), signal),
      unseeded.length,
    );
    const refreshed = stopped() ? seedResult(false) : await refreshStaleDefaults(c, signal);
    const complete = !stopped() && seeded.complete && refreshed.complete;
    const warnings = [...seeded.warnings, ...refreshed.warnings];
    if (complete || (warnings.length > 0 && !c.backfillWarned)) {
      for (const warning of warnings) c.bb.log.warn(warning);
      c.backfillWarned = !complete;
    }
    return seedResult(complete, warnings);
  })().finally(() => {
    if (c.backfillInFlight === pass) c.backfillInFlight = null;
  });
  return (c.backfillInFlight = pass);
}

async function applyCleanup(c: Ctx, id: string, action: "pause" | "remove") {
  // Archive needs the deleted source's routine IDs to find its copies. Leave removal queued until then.
  if (action === "remove" && c.store.modelMove(id)?.source === id) return;
  if (action === "remove") await removeCaptain(c, id);
  else {
    await pauseCaptain(c, id);
    if (c.store.hasPauses(id)) return;
  }
  c.store.clearRoutineEvent(id, action);
}

// Fire already owns a routine lock. Queue cleanup without awaiting that
// lock, but keep a separate maintenance lease until the last write settles.
function scheduleCleanup(c: Ctx, id: string, action: "pause" | "remove") {
  c.store.holdRoutineEvent(id, action);
  if (c.store.maintenance().enabled) return;
  void c.store
    .guarded("freeze", () => applyCleanup(c, id, action))
    .catch((error: unknown) => c.bb.log.warn(`routine cleanup for ${id}: ${errorMessage(error)}`));
}

async function maintain(c: Ctx, signal?: AbortSignal): Promise<{ pending: boolean }> {
  let defaultsComplete = false;
  const step = async (name: string, work: () => Promise<unknown>) => {
    if (signal?.aborted === true) return;
    try {
      await slowWarning(c, work(), c.deadlineMs * 3, name);
    } catch (error) {
      c.bb.log.warn(`routine maintenance: ${name} skipped: ${errorMessage(error)}`);
    }
  };
  for (const { id, action } of c.store.routineEvents()) {
    await step(action, () => applyCleanup(c, id, action));
  }
  await step("reconcile", () => reconcile(c, signal));
  await step("cleanup", () => drainCleanup(c, signal));
  await step("defaults", async () => {
    defaultsComplete = (await backfillDefaults(c, signal)).complete;
  });
  return {
    pending:
      c.store.routineEvents().length > 0 ||
      !c.reconciled ||
      c.store.cleanups().length > 0 ||
      !defaultsComplete,
  };
}

function register(c: Ctx, host: Pick<BbPluginApi, "events" | "background">): void {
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
  host.background.service("routines", {
    async start(signal) {
      while (!signal.aborted) {
        let pending = true;
        try {
          if (!c.store.maintenance().enabled)
            pending = (await c.store.guarded("freeze", () => maintain(c, signal))).pending;
        } catch (error) {
          c.bb.log.warn(`routine maintenance failed: ${errorMessage(error)}`);
        }
        // Stopped while that pass ran: leave now rather than wait out the sleep.
        if (signal.aborted) break;
        await sleep(pending ? 60_000 : 15 * 60_000, signal);
      }
    },
  });
}

// --- Switch model ---

async function preflightSchedules(c: Ctx, owner: string): Promise<string[]> {
  const enabled = await mapLimit(
    c.store.routinesOf(owner),
    MAINTENANCE_CONCURRENCY,
    async (routine) => {
      if (isSpent(c, routine.schedule)) return null;
      try {
        return (await c.automations.get(requireTarget(c, routine))).enabled ? routine.id : null;
      } catch (error) {
        throw new Error(
          `Check Automation for routine ${routine.id} before switching: ${errorMessage(error)}. Repair or remove the routine first`,
          { cause: error },
        );
      }
    },
  );
  return enabled.filter((id) => id !== null);
}

// Repair targets that disappeared after preflight. Replacements always start
// paused. Only the journal decides which schedules resume at the end.
async function scheduleForMove(c: Ctx, routine: Routine) {
  const target = targetOf(c, routine);
  const existing = target && (await nullIfMissing(c.automations.get(target)));
  if (target && existing) return { target, enabled: existing.enabled };
  const owner = ownerOf(c, routine);
  const automationId = await makeAutomation(c, owner, routine, false);
  c.store.updateRoutine(routine.id, { automationId }, c.now());
  return { target: { projectId: owner.homeProjectId, automationId }, enabled: false };
}

async function switchSchedules(
  c: Ctx,
  source: string,
  owner: string,
  resume: boolean,
  warnings?: string[],
): Promise<void> {
  // Settle every mutation before the switch lock can be released, including
  // when one target fails. Each operation holds its own routine lock.
  const failures = await mapLimit(c.store.routinesOf(owner), MAINTENANCE_CONCURRENCY, (row) =>
    lockRoutine(c, row.id, async () => {
      if (c.delivering.has(row.id)) throw new Error(`Routine ${row.id} delivery in flight; retry`);
      const routine = c.store.routine(row.id);
      if (!routine || isSpent(c, routine.schedule)) return;
      const { target, enabled } = await scheduleForMove(c, routine);
      const key = "resume:" + row.id;
      if (resume) {
        if (c.store.moveStep(source, key) && !enabled) await c.automations.resume(target);
      } else if (enabled) {
        c.store.markMoveStep(source, key);
        await c.automations.pause(target);
      }
    }).catch(
      (error: unknown) =>
        `Check routine ${row.id} with bb captain routine show ${row.id}: ${errorMessage(error)}`,
    ),
  );
  for (const failure of failures) {
    if (!failure) continue;
    if (!warnings) throw new Error(failure);
    warnings.push(failure);
  }
  changed(c, owner);
}

// --- Move to another project: bb cannot move an automation, so each routine gets a new one ---

/** How long before a routine is due a move no longer starts. */
const MOVE_MARGIN_MS = 2 * 60_000;

/** When each enabled routine runs next, and which of them a move would get in the way of now. */
async function dueForMove(c: Ctx, captainId: string) {
  const due: Record<string, number> = {};
  const dueFix = c.store.isMoving(captainId)
    ? "Rerun after that time"
    : "Rerun after that time, or pause it first";
  const blockers: Refusal["blockers"] = [];
  await mapLimit(c.store.routinesOf(captainId), MAINTENANCE_CONCURRENCY, async (routine) => {
    const target = targetOf(c, routine);
    const status = target && (await nullIfMissing(c.automations.get(target)));
    if (!status) return;
    const { enabled, nextRunAt } = status;
    const running = status.lastRunStatus === "running" || c.delivering.has(routine.id);
    if (enabled && nextRunAt !== null) due[routine.id] = nextRunAt;
    if (!running && !(enabled && nextRunAt !== null && nextRunAt <= c.now() + MOVE_MARGIN_MS))
      return;
    blockers.push({
      reason: `Routine ${routine.id} ${JSON.stringify(routine.name)} ${running ? "is running" : `is due at ${new Date(nextRunAt!).toISOString()}`}`,
      fix: running ? "Rerun when it has ended" : dueFix,
    });
  });
  return { due, blockers };
}

/** Captain's own automations in a project for `captainId`'s routines, other than the ones they use. */
async function otherAutomations(c: Ctx, captainId: string, projectId: string, warnings?: string[]) {
  const current = new Map(c.store.routinesOf(captainId).map((r) => [r.id, r.automationId]));
  const others = (await c.automations.listRoutineAutomations(projectId)).filter(
    (row) => current.has(row.routineId) && current.get(row.routineId) !== row.automationId,
  );
  // One the user made or changed is never bound or deleted.
  const details = await mapLimit(others, MAINTENANCE_CONCURRENCY, ({ automationId, routineId }) =>
    nullIfMissing(c.automations.ownership({ projectId, automationId }, routineId)),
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
}

/** Delete a move's copies in `projectId`, or throw: what is left could fire a second time. */
async function dropCopies(c: Ctx, captainId: string, projectId: string): Promise<void> {
  for (const { automationId } of await otherAutomations(c, captainId, projectId))
    await nullIfMissing(c.automations.delete({ projectId, automationId }));
}

/** A paused copy of each routine's automation in `projectId`, by routine. A one-shot already spent gets none. */
async function copySchedules(
  c: Ctx,
  captainId: string,
  projectId: string,
): Promise<Map<string, string | null>> {
  await dropCopies(c, captainId, projectId);
  const copies = new Map<string, string | null>();
  for (const routine of c.store.routinesOf(captainId)) {
    const owner = { ...ownerOf(c, routine), homeProjectId: projectId };
    copies.set(
      routine.id,
      isSpent(c, routine.schedule) ? null : await makeAutomation(c, owner, routine, false),
    );
  }
  return copies;
}

/** The automations `captainId`'s routines had in `projectId` before a move, by routine. */
async function schedulesBefore(c: Ctx, captainId: string, projectId: string) {
  const warnings: string[] = [];
  const before = await otherAutomations(c, captainId, projectId, warnings);
  const automations = new Map([
    ...c.store.routinesOf(captainId).map((routine) => [routine.id, null] as const),
    ...before.map((row) => [row.routineId, row.automationId] as const),
  ]);
  return { automations, warnings };
}

/** Queue the automations a move leaves in its old project for deletion; maintenance retries what fails. */
async function retireSchedules(c: Ctx, captainId: string, projectId: string): Promise<void> {
  for (const row of await otherAutomations(c, captainId, projectId))
    c.store.addCleanup({ kind: "delete", projectId, ...row }, "pending", c.now());
}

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
    list: (captainId: string) => Promise.all(c.store.routinesOf(captainId).map((r) => view(c, r))),
    create: (
      captain: RoutineOwner,
      input: z.input<typeof routineFieldsSchema>,
      options?: { paused?: boolean },
    ) => createRoutine(c, captain, input, options),
    update: (
      routine: Routine,
      patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
      expectedUpdatedAt?: number,
    ) =>
      writeRoutineUpdate(
        c,
        routine,
        patchFrom,
        expectedUpdatedAt,
        (saved) => (changed(c, saved.captainId), view(c, saved)),
      ),
    act: bind(act),
    fire: bind(fire),
    preflightSchedules: bind(preflightSchedules),
    switchSchedules: bind(switchSchedules),
    dueForMove: bind(dueForMove),
    dropCopies: bind(dropCopies),
    copySchedules: bind(copySchedules),
    schedulesBefore: bind(schedulesBefore),
    retireSchedules: bind(retireSchedules),
    drainCleanup: () => drainCleanup(c),
    /** The automations in a project that Captain is not already deleting. */
    automationsIn: async (projectId: string) => {
      const leaving = new Set(
        c.store.cleanups().flatMap((each) => (each.kind === "delete" ? [each.automationId] : [])),
      );
      return (await c.automations.listNames(projectId)).filter((each) => !leaving.has(each.id));
    },
    pauseCaptain: bind(pauseCaptain),
    removeCaptain: bind(removeCaptain),
    seedDefaults: bind(seedDefaults),
    backfillDefaults: bind(backfillDefaults),
    reconcile: bind(reconcile),
    maintain: bind(maintain),
    /** Register the maintenance service and the bb events that pause or remove a Captain's routines. */
    register: bind(register),
  };
}
