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
} from "../contract/routines.ts";
import { isMissing, type AutomationsClient, type AutomationTarget } from "./automations-client.ts";
import { createKeyedLock, errorMessage, mapLimit, sleep, withDeadline } from "./deadline.ts";
import {
  checkTarget,
  planDefaultRefresh,
  seedCaptainDefaults,
  unseededSpecs,
  type RefreshWork,
  type SeedResult,
} from "./default-routines.ts";
import { Refusal, refuseWith } from "./output.ts";
import type { Cleanup, RoutineDefaultSeed, Store } from "./store.ts";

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

type DeliveryRecord = { routine: Routine; run: Omit<RoutineRun, "id" | "status" | "reason"> };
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

const namesKey = (captainId: string) => `names:${captainId}`;
const ownerFromRow = (captain: RoutineOwner): RoutineOwner => ({
  threadId: captain.threadId,
  name: captain.name,
  homeProjectId: captain.homeProjectId,
});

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

function mergeResults(results: readonly (SeedResult | undefined)[], expected: number): SeedResult {
  return {
    complete: results.length === expected && results.every((result) => result?.complete === true),
    warnings: results.flatMap((result) => result?.warnings ?? []),
  };
}

/** The editor, delivery and maintenance share the same locks and Captain lifecycle. */
function createRoutineOperations(deps: RoutinesDeps) {
  const { bb, store, now, automations } = deps;
  let disposed = false;
  const threadDeadlineMs = deps.threadDeadlineMs ?? 10_000;
  const serial = createKeyedLock();

  const removing = new Set<string>();
  const archived = new Set<string>();
  const changed = (captainId: string) => bb.rpc.experimental_invalidate([routinesTag(captainId)]);

  function requireActiveGeneration(): void {
    if (disposed) {
      refuseWith("Captain was reloaded before the operation finished", "the next run tries again");
    }
  }

  function ownerOf(routine: Routine): RoutineOwner {
    const row = store.captain(routine.captainId);
    if (row === null) {
      refuseWith(`routine ${routine.id} has no Captain`, "bb captain routine list");
    }
    return ownerFromRow(row);
  }

  function targetOf(routine: Routine): AutomationTarget | null {
    return routine.automationId === null
      ? null
      : { projectId: ownerOf(routine).homeProjectId, automationId: routine.automationId };
  }

  function requireTarget(routine: Routine): AutomationTarget {
    const found = targetOf(routine);
    if (found !== null) return found;
    refuseWith(
      `routine ${routine.id} has no schedule`,
      `bb captain routine update ${routine.id} --cron <cron> to schedule it again`,
    );
  }

  function currentRoutine(routineId: string): Routine {
    const found = store.routine(routineId);
    if (found !== null) return found;
    refuseWith(`routine ${routineId} was removed`, "bb captain routine list");
  }

  const isSpent = (schedule: Schedule): boolean => "at" in schedule && schedule.at <= now();

  const boundedThread = <T>(work: () => Promise<T>, what: string): Promise<T> =>
    withDeadline(
      work,
      threadDeadlineMs,
      undefined,
      `bb did not answer ${what} in ${threadDeadlineMs / 1000}s`,
    );

  async function settleDelete(key: string, found: AutomationTarget): Promise<void> {
    try {
      await automations.delete(found);
    } catch (error) {
      if (!isMissing(error)) {
        store.setCleanupError(key, errorMessage(error));
        return;
      }
    }
    store.removeCleanup(key);
  }

  async function deleteAutomation(found: AutomationTarget, routineId: string): Promise<void> {
    const key = store.addCleanup({ kind: "delete", ...found, routineId }, "pending", now());
    await settleDelete(key, found);
  }

  async function retireRoutine(routine: Routine): Promise<void> {
    const found = targetOf(routine);
    const key = store.retireRoutine(routine.id, found, now());
    if (key !== null && found !== null) await settleDelete(key, found);
  }

  const makeAutomation = async (owner: RoutineOwner, routine: Routine, enabled: boolean) =>
    (await automations.create(owner.homeProjectId, owner.name, routine, enabled)).id;

  /**
   * Parse fields the way the CLI and the app share. A new one-shot must be in
   * the future; `newSchedule: false` keeps a spent one-shot editable by name
   * or instruction.
   */
  function parseFields(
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
    if (newSchedule && isSpent(parsed.data.schedule)) {
      refuseWith("a one-shot's time has passed", "pass a later --at or --in");
    }
    return parsed.data;
  }

  async function view(routine: Routine): Promise<RoutineView> {
    const timezone = "at" in routine.schedule ? deps.defaultTimezone : routine.schedule.timezone;
    const base = {
      ...routine,
      when: describeSchedule(routine.schedule, timezone),
      lastRun: store.routineRuns(routine.id, 1)[0] ?? null,
    };
    const found = targetOf(routine);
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
      const status = await automations.get(found);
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

  async function create(
    captain: RoutineOwner,
    input: z.input<typeof routineFieldsSchema>,
    options: { paused?: boolean; defaultSeed?: RoutineDefaultSeed } = {},
  ): Promise<RoutineView> {
    const fields = parseFields(input);
    // Name changes run one at a time per Captain, so a reservation another
    // operation later releases never refuses this one.
    return serial(namesKey(captain.threadId), async () => {
      store.requireAvailable(captain.threadId);
      // Native archive does not archive the registry row. Check after waiting for the name lock.
      const thread = await boundedThread(
        () => bb.sdk.threads.get({ threadId: captain.threadId }),
        "reading the Captain",
      ).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      const live = store.captain(captain.threadId);
      if (
        removing.has(captain.threadId) ||
        archived.has(captain.threadId) ||
        live === null ||
        live.archivedAt !== null ||
        thread === null ||
        thread.deletedAt != null ||
        thread.archivedAt !== null
      ) {
        refuseWith(`${captain.name} Captain is no longer live`, "no routine was added");
      }
      // The insert reserves the name; the routine lock is taken before any
      // await, so reconcile never sees the automation before its id is saved.
      const draft = store.createRoutine({
        ...fields,
        captainId: captain.threadId,
        at: now(),
        ...(options.defaultSeed === undefined ? {} : { defaultSeed: options.defaultSeed }),
      });
      return serial(`routine:${draft.id}`, async () => {
        let automationId: string;
        try {
          automationId = await makeAutomation(captain, draft, options.paused !== true);
        } catch (error) {
          store.deleteRoutine(draft.id);
          throw automationsRefused(error);
        }
        const saved = store.updateRoutine(draft.id, { automationId }, now());
        changed(captain.threadId);
        return view(saved);
      });
    });
  }

  async function syncRoutineAutomation(
    before: Routine,
    owner: RoutineOwner,
    fields: RoutineFields,
    flags: { nameChanged: boolean; scheduleChanged: boolean; rearm: boolean },
  ): Promise<string | null> {
    const found = targetOf(before);
    const remake = async () =>
      isSpent(fields.schedule) ? null : makeAutomation(owner, { ...before, ...fields }, true);
    if (found === null) return remake();
    try {
      if (flags.nameChanged || flags.scheduleChanged) {
        await automations.update(found, owner.name, {
          ...(flags.nameChanged ? { name: fields.name } : {}),
          ...(flags.scheduleChanged ? { schedule: fields.schedule } : {}),
        });
      } else {
        await automations.get(found);
      }
      if (flags.rearm) await automations.resume(found);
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
    routine: Routine,
    patchFrom: InternalRoutinePatch | ((committed: Routine) => InternalRoutinePatch),
    expectedUpdatedAt: number | undefined,
    finish: (saved: Routine) => T | Promise<T>,
  ): Promise<T> {
    return serial(`routine:${routine.id}`, async () => {
      const before = currentRoutine(routine.id);
      store.requireAvailable(before.captainId);
      if (expectedUpdatedAt !== undefined && before.updatedAt !== expectedUpdatedAt) {
        throw new StaleRoutine();
      }
      const patch = typeof patchFrom === "function" ? patchFrom(before) : patchFrom;
      const fields = parseFields(
        {
          name: patch.name ?? before.name,
          instruction: patch.instruction ?? before.instruction,
          schedule: patch.schedule ?? before.schedule,
        },
        patch.schedule !== undefined,
      );
      const owner = ownerOf(before);
      const nameChanged = fields.name !== before.name;
      const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(before.schedule);
      const rearm = scheduleChanged && oneShotFired(before);
      const apply = async () => {
        // Reserve the name now: a concurrent rename to it fails here, before any remote write.
        if (nameChanged) store.updateRoutine(before.id, { name: fields.name }, before.updatedAt);
        let automationId: string | null;
        try {
          automationId = await syncRoutineAutomation(before, owner, fields, {
            nameChanged,
            scheduleChanged,
            rearm,
          });
        } catch (error) {
          if (nameChanged) store.updateRoutine(before.id, { name: before.name }, before.updatedAt);
          throw automationsRefused(error);
        }
        const saved = store.updateRoutine(
          before.id,
          {
            ...fields,
            automationId,
            ...(patch.defaultKey === undefined ? {} : { defaultKey: patch.defaultKey }),
            ...(patch.seededHash === undefined ? {} : { seededHash: patch.seededHash }),
          },
          Math.max(now(), before.updatedAt + 1),
        );
        return finish(saved);
      };
      // Lock order is routine, then names; create takes names, then a routine no one else holds.
      return nameChanged ? serial(namesKey(owner.threadId), apply) : apply();
    });
  }

  async function act(
    routine: Routine,
    action: RoutineAction,
  ): Promise<{ view: RoutineView | null; runId: string | null }> {
    return serial(`routine:${routine.id}`, async () => {
      requireActiveGeneration();
      const latest = currentRoutine(routine.id);
      store.requireAvailable(latest.captainId);
      const owner = ownerOf(latest);
      if (action === "delete") {
        await retireRoutine(latest);
        changed(owner.threadId);
        return { view: null, runId: null };
      }
      const found = requireTarget(latest);
      let runId: string | null = null;
      try {
        if (action === "pause") await automations.pause(found);
        else if (action === "resume") await automations.resume(found);
        else {
          runId = (await automations.run(found)).run.id;
          requireActiveGeneration();
          // Durable, so a reload before the script's fire still finds it.
          store.addTestRun(runId, latest.id, now());
        }
      } catch (error) {
        throw automationsRefused(error);
      }
      requireActiveGeneration();
      // A CLI toggle also supersedes any schedule snapshot the Overview read before it.
      const saved =
        action === "run"
          ? latest
          : store.updateRoutine(latest.id, {}, Math.max(now(), latest.updatedAt + 1));
      changed(owner.threadId);
      return { view: await view(saved), runId };
    });
  }

  return {
    serial,
    removing,
    archived,
    changed,
    requireActiveGeneration,
    boundedThread,
    ownerOf,
    requireTarget,
    targetOf,
    isSpent,
    deleteAutomation,
    retireRoutine,
    makeAutomation,
    parseFields,
    view,
    create,
    writeRoutineUpdate,
    act,
    isDisposed: () => disposed,
    dispose() {
      disposed = true;
    },
  };
}

type RoutineOperations = ReturnType<typeof createRoutineOperations>;

function createRoutineDelivery(
  deps: RoutinesDeps,
  operations: RoutineOperations,
  { scheduleCleanup }: ReturnType<typeof createRoutineMaintenance>,
) {
  const { bb, store, files, now } = deps;
  const { serial, changed, requireActiveGeneration, boundedThread } = operations;
  const dataDir = bb.server.experimental_dataDir;
  const deliveries = (processState.captainRoutineDeliveries ??= new Map<string, DeliveryState>());
  const deliveryState = deliveries.get(dataDir) ?? {
    pending: new Set<string>(),
    recorders: new Set<RecordDelivery>(),
  };
  deliveries.set(dataDir, deliveryState);
  // A live upgrade can inherit this process state from an older generation.
  const waiting = (deliveryState.waiting ??= []);
  const delivering = deliveryState.pending;
  const recorders = deliveryState.recorders;
  const forgetDeliveryState = () => {
    if (
      deliveries.get(dataDir) === deliveryState &&
      delivering.size === 0 &&
      recorders.size === 0
    ) {
      deliveries.delete(dataDir);
    }
  };

  function recordRun(
    { routine, run }: DeliveryRecord,
    status: RoutineRun["status"],
    reason: string | null,
  ): RoutineRun {
    const recorded = store.recordRoutineRun({ ...run, status, reason });
    changed(routine.captainId);
    return recorded;
  }

  function recordSettledDelivery(
    delivery: DeliveryRecord,
    status: RoutineRun["status"],
    reason: string | null,
  ): RoutineRun | null | Promise<RoutineRun | null> {
    const persist = [...recorders].at(-1);
    if (persist !== undefined) return persist(delivery, status, reason);
    // The watcher can stop Captain before loading the replacement. Keep both
    // the outcome and the in-flight claim until the replacement can record it.
    return new Promise((resolve, reject) => {
      waiting.push((recorder) => {
        try {
          resolve(recorder(delivery, status, reason));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  async function alreadyQueued(routine: Routine): Promise<boolean | "unreadable"> {
    try {
      const rows = await boundedThread(
        () => bb.sdk.threads.queuedMessages.list({ threadId: routine.captainId }),
        "reading the queue",
      );
      const token = wakeToken(routine.id);
      return rows.some(
        (row) =>
          PENDING_QUEUE_STATES.has(row.state) &&
          row.content.some((part) => part.type === "text" && part.text.startsWith(token)),
      );
    } catch (error) {
      bb.log.warn(
        `queue of ${routine.captainId} not read for ${routine.id}: ${errorMessage(error)}`,
      );
      return "unreadable";
    }
  }

  async function ensureLiveCaptainForFire(
    routine: Routine,
    delivery: DeliveryRecord,
  ): Promise<void> {
    const captainRow = store.captain(routine.captainId);
    const thread = await boundedThread(
      () => bb.sdk.threads.get({ threadId: routine.captainId }),
      "reading the Captain",
    ).catch((error: unknown) => {
      requireActiveGeneration();
      if (isMissing(error)) return null;
      // Recorded, so a spent one-shot shows as missed with this reason.
      recordRun(delivery, "failed", errorMessage(error));
      throw error;
    });
    requireActiveGeneration();
    if (captainRow === null || thread === null || thread.deletedAt != null) {
      recordRun(delivery, "failed", "Captain deleted");
      scheduleCleanup(routine.captainId, "remove");
      refuseWith(`${routine.captainId} was deleted`, "its routines are removed");
    }
    if (captainRow.archivedAt !== null || thread.archivedAt !== null) {
      recordRun(delivery, "failed", "Captain archived");
      scheduleCleanup(routine.captainId, "pause");
      refuseWith(
        `${captainRow.name} Captain is archived`,
        "its routines are paused; unarchive it and resume them",
      );
    }
  }

  async function sendRoutineWake(
    routine: Routine,
    delivery: DeliveryRecord,
    text: string,
    release: () => void,
  ): Promise<FireResult> {
    const outcome = bb.sdk.threads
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
        run: await recordSettledDelivery(delivery, status, reason),
      }))
      .finally(release);
    let settled: Awaited<typeof outcome>;
    try {
      settled = await boundedThread(() => outcome, "sending the wake");
    } catch (error) {
      refuseWith(
        `no answer yet: ${errorMessage(error)}`,
        "Captain records the run when bb answers; runs until then are skipped",
      );
    }
    if (settled.status === "failed") {
      refuseWith(`not sent to the Captain: ${settled.reason}`, "the next run tries again");
    }
    if (settled.run === null) {
      refuseWith(`routine ${routine.id} was retired during delivery`, "bb captain routine list");
    }
    return { state: settled.status, run: settled.run };
  }

  async function fire(
    routineId: string,
    call: { automationId: string; runId: string | null },
  ): Promise<FireResult> {
    return serial(`routine:${routineId}`, async () => {
      requireActiveGeneration();
      const routine = store.routine(routineId);
      if (routine === null) {
        refuseWith(
          `no routine ${routineId}`,
          "nothing to run; Captain deletes the automation on its next start",
        );
      }
      store.requireAvailable(routine.captainId);
      if (call.automationId !== routine.automationId) {
        refuseWith(
          `automation ${call.automationId || "(none)"} no longer schedules ${routine.id}`,
          "nothing to run; Captain deletes the stale automation on its next start",
        );
      }
      const trigger: RoutineRunTrigger =
        call.runId !== null && store.takeTestRun(call.runId, now() - TEST_RUN_TTL_MS)
          ? "test"
          : "schedule";
      const delivery: DeliveryRecord = {
        routine,
        run: {
          routineId: routine.id,
          trigger,
          at: now(),
          ...(trigger === "test" && call.runId !== null ? { automationRunId: call.runId } : {}),
        },
      };
      if (store.maintenance().enabled)
        return { state: "skipped", run: recordRun(delivery, "skipped", "Captain maintenance") };
      await ensureLiveCaptainForFire(routine, delivery);
      if (delivering.has(routine.id)) {
        return {
          state: "skipped",
          run: recordRun(delivery, "skipped", "previous delivery in flight"),
        };
      }
      const wake = `${wakeToken(routine.id)}${JSON.stringify(routine.name)} · ${trigger === "test" ? "test" : "scheduled"}`;
      const text = `${wake}\n\n${files.read("routine", {
        id: routine.id,
        instruction: routine.instruction,
        why: trigger === "test" ? "as a test run" : "on its schedule",
      })}`;
      // Claim before reading the queue, so reload cannot create a second reader
      // with the same empty snapshot. Keep the claim through the send's settlement.
      const release = () => {
        delivering.delete(routine.id);
        forgetDeliveryState();
      };
      delivering.add(routine.id);
      let queued: boolean | "unreadable";
      try {
        queued = await alreadyQueued(routine);
        requireActiveGeneration();
      } catch (error) {
        release();
        throw error;
      }
      if (queued !== false) {
        release();
        const reason = queued === "unreadable" ? "queue unreadable" : "previous run still queued";
        return { state: "skipped", run: recordRun(delivery, "skipped", reason) };
      }
      return sendRoutineWake(routine, delivery, text, release);
    });
  }

  const persistDelivery: RecordDelivery = ({ routine, run }, status, reason) => {
    const latest = store.routine(routine.id);
    if (latest === null) return null;
    const sameSchedule =
      latest.automationId === routine.automationId &&
      JSON.stringify(latest.schedule) === JSON.stringify(routine.schedule);
    const recorded = store.recordRoutineRun({ ...run, status, reason }, sameSchedule);
    changed(routine.captainId);
    return recorded;
  };
  recorders.add(persistDelivery);
  bb.onDispose(() => {
    operations.dispose();
    recorders.delete(persistDelivery);
    forgetDeliveryState();
  });
  for (const complete of waiting.splice(0)) complete(persistDelivery);

  return { fire, isDelivering: (id: string) => delivering.has(id) };
}

function createRoutineMaintenance(deps: RoutinesDeps, operations: RoutineOperations) {
  const { bb, store, files, now, automations } = deps;
  const {
    serial,
    removing,
    archived,
    changed,
    boundedThread,
    targetOf,
    isSpent,
    deleteAutomation,
    retireRoutine,
    makeAutomation,
    create,
    writeRoutineUpdate,
    isDisposed,
  } = operations;
  const deadlineMs = deps.maintenanceDeadlineMs ?? 20_000;
  const refreshFailed = new Set<string>();
  let reconciled = false;
  let reconcileWarned = false;
  let backfillWarned = false;
  let backfillInFlight: Promise<SeedResult> | null = null;

  async function slowWarning<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    const timer = setTimeout(
      () => bb.log.warn(`routine maintenance: ${label} still running after ${ms / 1000}s`),
      ms,
    );
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
    }
  }

  const runMaintenanceItems = <T, R>(
    items: readonly T[],
    run: (item: T) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R[]> =>
    mapLimit(
      items,
      MAINTENANCE_CONCURRENCY,
      (item) =>
        slowWarning(run(item), deadlineMs, "item").catch((error: unknown) => {
          bb.log.warn(`routine maintenance item skipped: ${errorMessage(error)}`);
          return undefined as R;
        }),
      signal,
    );

  async function pauseOne(routine: Routine): Promise<boolean | "retry"> {
    const found = targetOf(routine);
    if (found === null) return false;
    try {
      const status = await automations.get(found);
      if (!status.enabled) return false;
      await automations.pause(found);
      return true;
    } catch (error) {
      if (!isMissing(error)) {
        bb.log.warn(`routine ${routine.id} not paused: ${errorMessage(error)}`);
        return "retry";
      }
      return false;
    }
  }

  // Fires and maintenance can overlap. Share the pass before reading due
  // pauses so a second snapshot cannot outlive the first pass's backoff.
  const pausing = new Map<string, Promise<string[]>>();
  function pauseCaptain(captainId: string): Promise<string[]> {
    const current = pausing.get(captainId);
    if (current) return current;
    const pass = pauseDue(captainId).finally(() => {
      pausing.delete(captainId);
    });
    pausing.set(captainId, pass);
    return pass;
  }

  async function pauseDue(captainId: string): Promise<string[]> {
    const paused: string[] = [];
    for (const { routineId, attempts } of store.duePauses(captainId, now())) {
      await serial("routine:" + routineId, async () => {
        const latest = store.routine(routineId);
        const result = latest?.captainId === captainId ? await pauseOne(latest) : false;
        if (result === "retry") {
          const delay = Math.min(15, 2 ** attempts) * 60_000;
          store.retryPause(captainId, routineId, now() + delay);
          return;
        }
        store.finishPause(captainId, routineId);
        if (result) paused.push(routineId);
      });
    }
    if (paused.length > 0) changed(captainId);
    return paused;
  }

  async function removeCaptain(captainId: string): Promise<void> {
    // Creates still queued are refused. One already running inserted its row
    // and holds that routine's lock, so the loop below waits for it.
    removing.add(captainId);
    for (const routine of store.routinesOf(captainId)) {
      await serial(`routine:${routine.id}`, async () => {
        const latest = store.routine(routine.id);
        if (latest !== null) await retireRoutine(latest);
      });
    }
    changed(captainId);
  }

  async function rescheduleRoutine(routineId: string, known?: ReadonlySet<string>): Promise<void> {
    const routine = store.routine(routineId);
    // During cutover only switchOperations knows which targets must stay paused.
    if (routine && store.isMoving(routine.captainId)) return;
    if (
      routine === null ||
      (routine.automationId !== null && store.deletePending(routineId, routine.automationId))
    ) {
      return;
    }
    const owner = store.captain(routine.captainId);
    if (owner === null || owner.archivedAt !== null) return;
    if (routine.automationId !== null && known?.has(routine.automationId) === true) return;
    const found = targetOf(routine);
    if (found !== null) {
      // Made after the list was read, or not listed: ask for it directly.
      const gone = await automations.get(found).then(
        () => false,
        (error: unknown) => {
          if (isMissing(error)) return true;
          throw error;
        },
      );
      if (!gone) return;
    }
    if (isSpent(routine.schedule)) {
      if (routine.automationId !== null)
        store.updateRoutine(routine.id, { automationId: null }, now());
      return;
    }
    const automationId = await makeAutomation(ownerFromRow(owner), routine, true);
    store.updateRoutine(routine.id, { automationId }, now());
    changed(routine.captainId);
  }

  async function reconcile(signal?: AbortSignal): Promise<boolean> {
    if (reconciled) return true;
    const projects = new Set<string>();
    for (const routine of store.allRoutines()) {
      const owner = store.captain(routine.captainId);
      if (owner !== null) projects.add(owner.homeProjectId);
    }
    for (const captain of store.liveCaptainIdentities()) projects.add(captain.homeProjectId);
    for (const cleanup of store.cleanups()) {
      if (cleanup.kind === "delete") projects.add(cleanup.projectId);
    }
    const listed: { projectId: string; automationId: string; routineId: string }[] = [];
    try {
      for (const projectId of projects) {
        if (signal?.aborted === true) return false;
        for (const row of await automations.listRoutineAutomations(projectId)) {
          listed.push({ projectId, ...row });
        }
      }
    } catch (error) {
      if (!reconcileWarned) bb.log.warn(`routines not reconciled yet: ${errorMessage(error)}`);
      reconcileWarned = true;
      return false;
    }
    const orphans = await runMaintenanceItems(
      listed,
      async (row) =>
        serial(`routine:${row.routineId}`, async () => {
          if (store.routine(row.routineId)?.automationId === row.automationId) return true;
          const found = { projectId: row.projectId, automationId: row.automationId };
          // Never delete what Captain did not make: the script and env must be exactly its own.
          // An exact copy is deleted on purpose: it would fire this same routine a second time.
          if (!(await automations.ownedBy(found, row.routineId))) return true;
          await deleteAutomation(found, row.routineId);
          return true;
        }).catch((error: unknown) => {
          bb.log.warn(`automation ${row.automationId} not checked: ${errorMessage(error)}`);
          return false;
        }),
      signal,
    );
    const known = new Set(listed.map((row) => row.automationId));
    await runMaintenanceItems(
      store.allRoutines(),
      (routine) =>
        serial(`routine:${routine.id}`, () => rescheduleRoutine(routine.id, known)).catch(
          (error: unknown) => {
            store.addCleanup({ kind: "repair", routineId: routine.id }, errorMessage(error), now());
          },
        ),
      signal,
    );
    // A stopped pass skipped items, so it proves nothing.
    reconciled = signal?.aborted !== true && orphans.every(Boolean);
    return reconciled;
  }

  async function drainCleanup(signal?: AbortSignal): Promise<void> {
    await runMaintenanceItems(
      store.cleanups(),
      async (cleanup: Cleanup) => {
        try {
          if (cleanup.kind === "delete") {
            const found = { projectId: cleanup.projectId, automationId: cleanup.automationId };
            // Recheck against the recorded basis: an automation changed since is no longer Captain's.
            const owned =
              cleanup.routineId === null
                ? false
                : await automations.ownedBy(found, cleanup.routineId).catch((error: unknown) => {
                    if (isMissing(error)) return null;
                    throw error;
                  });
            if (owned === true) {
              await automations.delete(found).catch((error: unknown) => {
                if (!isMissing(error)) throw error;
              });
            } else if (owned === false) {
              bb.log.warn(`delete of ${cleanup.automationId} dropped: it is no longer Captain's`);
            }
          } else {
            await serial(`routine:${cleanup.routineId}`, () =>
              rescheduleRoutine(cleanup.routineId),
            );
          }
          store.removeCleanup(cleanup.key);
        } catch (error) {
          store.setCleanupError(cleanup.key, errorMessage(error));
        }
      },
      signal,
    );
  }

  const seedDeps = () => ({
    store,
    files,
    now,
    timezone: deps.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    isDisposed,
    isLiveInStore: (captainId: string) => {
      const live = store.captain(captainId);
      return (
        !removing.has(captainId) &&
        !archived.has(captainId) &&
        live !== null &&
        live.archivedAt === null
      );
    },
    markArchived: (captainId: string) => {
      archived.add(captainId);
    },
    getThread: (threadId: string) =>
      boundedThread(() => bb.sdk.threads.get({ threadId }), "reading the Captain"),
    createRoutine: (
      captain: RoutineOwner,
      fields: RoutineFields,
      defaultSeed?: RoutineDefaultSeed,
    ) => create(captain, fields, defaultSeed === undefined ? {} : { defaultSeed }),
  });

  async function seedDefaults(captain: RoutineOwner): Promise<SeedResult> {
    if (isDisposed()) return { complete: false, warnings: [] };
    if (unseededSpecs(store, captain.threadId).length === 0)
      return { complete: true, warnings: [] };
    return serial(`seed:${captain.threadId}`, () => seedCaptainDefaults(seedDeps(), captain));
  }

  const maintainedCaptains = () =>
    store
      .liveCaptainIdentities()
      .filter((captain) => !removing.has(captain.threadId) && !archived.has(captain.threadId));

  async function refreshStaleDefault(
    owner: RoutineOwner,
    { routine, spec, body, hash }: RefreshWork["refresh"][number],
  ): Promise<SeedResult & { moved: boolean }> {
    try {
      await writeRoutineUpdate(
        routine,
        { instruction: body, defaultKey: spec.key, seededHash: hash },
        routine.updatedAt,
        () => {},
      );
    } catch (error) {
      if (error instanceof StaleRoutine) return { complete: false, warnings: [], moved: false };
      // Retry a first failure at the next 60 s pass; a repeat waits for the 15-minute one.
      const repeat = refreshFailed.has(routine.id);
      refreshFailed.add(routine.id);
      return {
        complete: repeat,
        warnings: [
          `routine ${routine.id} of ${owner.name} not moved to the current ${JSON.stringify(spec.name)} default: ${errorMessage(error)}`,
        ],
        moved: false,
      };
    }
    refreshFailed.delete(routine.id);
    bb.log.info(
      `routine ${routine.id} of Captain ${owner.name} (${owner.threadId}) moved to the current ${JSON.stringify(spec.name)} default`,
    );
    return { complete: true, warnings: [], moved: true };
  }

  /**
   * Adopt pre-existing un-stamped routines already matching a current default
   * body, then move each tracked unedited default routine to the current body
   * while keeping its id, name, schedule, paused state, runs and automation.
   */
  async function refreshStaleDefaults(signal?: AbortSignal): Promise<SeedResult> {
    const captains: { owner: RoutineOwner; stale: RefreshWork["refresh"] }[] = [];
    for (const captain of maintainedCaptains()) {
      const plan = planDefaultRefresh(files, store.routineSeedsOf(captain.threadId));
      for (const item of plan.adopt) {
        store.setRoutineDefaultSeed(item.routineId, item.defaultKey, item.seededHash);
      }
      if (plan.refresh.length > 0)
        captains.push({ owner: ownerFromRow(captain), stale: plan.refresh });
    }
    if (captains.length === 0) return { complete: true, warnings: [] };
    const results = await runMaintenanceItems(
      captains,
      async ({ owner, stale }) => {
        // A native archive leaves the store row live, and a reload forgets `archived`.
        const target = await checkTarget(seedDeps(), owner, "updated");
        if (target.state === "skip") return { complete: true, warnings: [] };
        if (target.state === "retry") {
          return { complete: false, warnings: target.warning === "" ? [] : [target.warning] };
        }
        const items: SeedResult[] = [];
        let moved = false;
        for (const item of stale) {
          if (isDisposed()) break;
          const result = await refreshStaleDefault(owner, item);
          moved ||= result.moved;
          items.push(result);
        }
        if (moved) changed(owner.threadId);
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
  async function backfillDefaults(signal?: AbortSignal): Promise<SeedResult> {
    const stopped = () => signal?.aborted === true || isDisposed();
    if (stopped()) return { complete: false, warnings: [] };
    if (backfillInFlight !== null) return backfillInFlight;
    const pass = (async () => {
      const unseeded = maintainedCaptains().filter(
        (captain) => unseededSpecs(store, captain.threadId).length > 0,
      );
      const seeded =
        unseeded.length === 0
          ? { complete: true, warnings: [] }
          : mergeResults(
              await runMaintenanceItems(
                unseeded,
                (captain) => seedDefaults(ownerFromRow(captain)),
                signal,
              ),
              unseeded.length,
            );
      const refreshed = stopped()
        ? { complete: false, warnings: [] }
        : await refreshStaleDefaults(signal);
      const complete = !stopped() && seeded.complete && refreshed.complete;
      const warnings = [...seeded.warnings, ...refreshed.warnings];
      if (complete) {
        for (const warning of warnings) bb.log.warn(warning);
        backfillWarned = false;
      } else if (warnings.length > 0 && !backfillWarned) {
        for (const warning of warnings) bb.log.warn(warning);
        backfillWarned = true;
      }
      return { complete, warnings };
    })();
    backfillInFlight = pass;
    try {
      return await pass;
    } finally {
      if (backfillInFlight === pass) backfillInFlight = null;
    }
  }

  async function applyCleanup(id: string, action: "pause" | "remove") {
    if (action === "remove") await removeCaptain(id);
    else {
      await pauseCaptain(id);
      if (store.hasPauses(id)) return;
    }
    store.clearRoutineEvent(id, action);
  }

  // Fire already owns a routine lock. Queue cleanup without awaiting that
  // lock, but keep a separate maintenance lease until the last write settles.
  function scheduleCleanup(id: string, action: "pause" | "remove") {
    store.holdRoutineEvent(id, action);
    if (store.maintenance().enabled) return;
    void store
      .guarded("freeze", () => applyCleanup(id, action))
      .catch((error: unknown) => bb.log.warn(`routine cleanup for ${id}: ${errorMessage(error)}`));
  }

  async function maintain(signal?: AbortSignal): Promise<{ pending: boolean }> {
    let defaultsComplete = false;
    const step = async (name: string, work: () => Promise<unknown>) => {
      if (signal?.aborted === true) return;
      try {
        await slowWarning(work(), deadlineMs * 3, name);
      } catch (error) {
        bb.log.warn(`routine maintenance: ${name} skipped: ${errorMessage(error)}`);
      }
    };
    for (const { id, action } of store.routineEvents()) {
      await step(action, () => applyCleanup(id, action));
    }
    await step("reconcile", () => reconcile(signal));
    await step("cleanup", () => drainCleanup(signal));
    await step("defaults", async () => {
      defaultsComplete = (await backfillDefaults(signal)).complete;
    });
    return {
      pending:
        store.routineEvents().length > 0 ||
        !reconciled ||
        store.cleanups().length > 0 ||
        !defaultsComplete,
    };
  }

  function register(host: Pick<BbPluginApi, "events" | "background">): void {
    host.events.on("thread.archived", ({ thread }) => {
      if (store.captain(thread.id) === null) return;
      archived.add(thread.id);
      scheduleCleanup(thread.id, "pause");
    });
    host.events.on("thread.unarchived", ({ thread }) => {
      store.clearRoutineEvent(thread.id, "pause");
      archived.delete(thread.id);
    });
    host.events.on("thread.deleted", ({ thread }) => {
      archived.delete(thread.id);
      if (store.captain(thread.id) === null) return;
      scheduleCleanup(thread.id, "remove");
    });
    host.background.service("routines", {
      async start(signal) {
        while (!signal.aborted) {
          let pending = true;
          try {
            if (!store.maintenance().enabled)
              pending = (await store.guarded("freeze", () => maintain(signal))).pending;
          } catch (error) {
            bb.log.warn(`routine maintenance failed: ${errorMessage(error)}`);
          }
          // Stopped while that pass ran: leave now rather than wait out the sleep.
          if (signal.aborted) break;
          await sleep(pending ? 60_000 : 15 * 60_000, signal);
        }
      },
    });
  }

  return {
    scheduleCleanup,
    pauseCaptain,
    removeCaptain,
    seedDefaults,
    backfillDefaults,
    reconcile,
    maintain,
    register,
  };
}

export function createRoutines(deps: RoutinesDeps) {
  const operations = createRoutineOperations(deps);
  const maintenance = createRoutineMaintenance(deps, operations);
  const delivery = createRoutineDelivery(deps, operations, maintenance);
  const { parseFields, view, create, writeRoutineUpdate, changed, act } = operations;
  const {
    pauseCaptain,
    removeCaptain,
    seedDefaults,
    backfillDefaults,
    reconcile,
    maintain,
    register,
  } = maintenance;
  return {
    parseFields,
    view,
    list: (captainId: string) => Promise.all(deps.store.routinesOf(captainId).map(view)),
    create: (
      captain: RoutineOwner,
      input: z.input<typeof routineFieldsSchema>,
      options?: { paused?: boolean },
    ) => create(captain, input, options),
    update: (
      routine: Routine,
      patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
      expectedUpdatedAt?: number,
    ) =>
      writeRoutineUpdate(routine, patchFrom, expectedUpdatedAt, (saved) => {
        changed(saved.captainId);
        return view(saved);
      }),
    act,
    fire: delivery.fire,
    ...switchOperations(deps, operations, delivery),
    pauseCaptain,
    removeCaptain,
    seedDefaults,
    backfillDefaults,
    reconcile,
    maintain,
    /** Register the maintenance service and the bb events that pause or remove a Captain's routines. */
    register,
  };
}

function switchOperations(
  { store, automations, now }: RoutinesDeps,
  operations: RoutineOperations,
  delivery: ReturnType<typeof createRoutineDelivery>,
) {
  async function preflightSchedules(owner: string) {
    const enabled = await mapLimit(
      store.routinesOf(owner),
      MAINTENANCE_CONCURRENCY,
      async (routine) => {
        if (operations.isSpent(routine.schedule)) return null;
        try {
          return (await automations.get(operations.requireTarget(routine))).enabled
            ? routine.id
            : null;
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
  async function scheduleForMove(routine: Routine) {
    const target = operations.targetOf(routine);
    if (target) {
      try {
        return { target, enabled: (await automations.get(target)).enabled };
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const owner = operations.ownerOf(routine);
    const automationId = await operations.makeAutomation(owner, routine, false);
    store.updateRoutine(routine.id, { automationId }, now());
    return { target: { projectId: owner.homeProjectId, automationId }, enabled: false };
  }

  async function switchSchedules(
    source: string,
    owner: string,
    resume: boolean,
    warnings?: string[],
  ) {
    // Settle every mutation before the switch lock can be released, including
    // when one target fails. Each operation holds its own routine lock.
    const failures = await mapLimit(
      store.routinesOf(owner),
      MAINTENANCE_CONCURRENCY,
      async (row) => {
        return operations
          .serial(`routine:${row.id}`, async () => {
            if (delivery.isDelivering(row.id))
              throw new Error(`Routine ${row.id} delivery in flight; retry`);
            const routine = store.routine(row.id);
            if (!routine || operations.isSpent(routine.schedule)) return;
            const { target, enabled } = await scheduleForMove(routine);
            const key = "resume:" + row.id;
            if (resume) {
              if (store.moveStep(source, key) && !enabled) await automations.resume(target);
            } else if (enabled) {
              store.markMoveStep(source, key);
              await automations.pause(target);
            }
          })
          .catch((error: unknown) => {
            return `Check routine ${row.id} with bb captain routine show ${row.id}: ${errorMessage(error)}`;
          });
      },
    );
    for (const failure of failures) {
      if (!failure) continue;
      if (!warnings) throw new Error(failure);
      warnings.push(failure);
    }
    operations.changed(owner);
  }

  return { preflightSchedules, switchSchedules };
}
