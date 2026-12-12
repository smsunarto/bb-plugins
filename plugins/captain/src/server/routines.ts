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
import { Refusal } from "./output.ts";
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
  defaultTimezone?: string;
  maintenanceDeadlineMs?: number;
  threadDeadlineMs?: number;
};

export type RoutineOwner = { threadId: string; name: string; homeProjectId: string };

const MAINTENANCE_CONCURRENCY = 4;
const TEST_RUN_TTL_MS = 24 * 60 * 60_000;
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
const ownerFromRow = ({ threadId, name, homeProjectId }: RoutineOwner): RoutineOwner => ({
  threadId,
  name,
  homeProjectId,
});
const warnOnErr = (bb: RoutinesDeps["bb"], prefix: string) => (error: unknown) =>
  bb.log.warn(`${prefix}: ${errorMessage(error)}`);

const nullOnMissing = (error: unknown): null => {
  if (isMissing(error)) return null;
  throw error;
};

const emptySeed = (complete: boolean): SeedResult => ({ complete, warnings: [] });

function refuse(reason: string, fix: string): never {
  throw new Refusal([{ reason, fix }]);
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

function mergeResults(results: readonly (SeedResult | undefined)[], expected: number): SeedResult {
  return {
    complete: results.length === expected && results.every((r) => r?.complete === true),
    warnings: results.flatMap((r) => r?.warnings ?? []),
  };
}

class RoutinesService {
  private readonly serial = createKeyedLock();
  private readonly dataDir: string;
  private readonly deliveries: Map<string, DeliveryState>;
  private readonly deliveryState: DeliveryState;
  private readonly waiting: ((recorder: RecordDelivery) => void)[];
  private readonly removing = new Set<string>();
  private readonly archived = new Set<string>();
  private readonly refreshFailed = new Set<string>();
  private disposed = false;
  private reconciled = false;
  private reconcileWarned = false;
  private backfillWarned = false;
  private backfillInFlight: Promise<SeedResult> | null = null;
  private readonly deps: RoutinesDeps;

  constructor(deps: RoutinesDeps) {
    this.deps = deps;
    this.dataDir = deps.bb.server.experimental_dataDir;
    this.deliveries = processState.captainRoutineDeliveries ??= new Map<string, DeliveryState>();
    this.deliveryState = this.deliveries.get(this.dataDir) ?? {
      pending: new Set<string>(),
      recorders: new Set<RecordDelivery>(),
    };
    this.deliveries.set(this.dataDir, this.deliveryState);
    // A live upgrade can inherit this process state from an older generation.
    this.waiting = this.deliveryState.waiting ??= [];

    const persistDelivery: RecordDelivery = ({ routine, run }, status, reason) => {
      const latest = this.store.routine(routine.id);
      if (latest === null) return null;
      const sameSchedule =
        latest.automationId === routine.automationId &&
        JSON.stringify(latest.schedule) === JSON.stringify(routine.schedule);
      const recorded = this.store.recordRoutineRun({ ...run, status, reason }, sameSchedule);
      this.changed(routine.captainId);
      return recorded;
    };
    this.deliveryState.recorders.add(persistDelivery);
    this.bb.onDispose(() => {
      this.disposed = true;
      this.deliveryState.recorders.delete(persistDelivery);
      this.forgetDeliveryState();
    });
    for (const complete of this.waiting.splice(0)) complete(persistDelivery);
  }

  private get bb() {
    return this.deps.bb;
  }
  private get store() {
    return this.deps.store;
  }
  private get files() {
    return this.deps.files;
  }
  private get now() {
    return this.deps.now;
  }
  private get automations() {
    return this.deps.automations;
  }
  private get deadlineMs() {
    return this.deps.maintenanceDeadlineMs ?? 20_000;
  }
  private get threadDeadlineMs() {
    return this.deps.threadDeadlineMs ?? 10_000;
  }

  private forgetDeliveryState(): void {
    if (
      this.deliveries.get(this.dataDir) === this.deliveryState &&
      this.deliveryState.pending.size === 0 &&
      this.deliveryState.recorders.size === 0
    ) {
      this.deliveries.delete(this.dataDir);
    }
  }

  private changed(captainId: string): void {
    this.bb.rpc.experimental_invalidate([routinesTag(captainId)]);
  }

  private requireActiveGeneration(): void {
    if (this.disposed) {
      refuse("Captain was reloaded before the operation finished", "the next run tries again");
    }
  }

  private ownerOf(routine: Routine): RoutineOwner {
    const row = this.store.captain(routine.captainId);
    if (row === null) refuse(`routine ${routine.id} has no Captain`, "bb captain routine list");
    return ownerFromRow(row);
  }

  private targetOf(routine: Routine): AutomationTarget | null {
    return routine.automationId === null
      ? null
      : { projectId: this.ownerOf(routine).homeProjectId, automationId: routine.automationId };
  }

  private requireTarget(routine: Routine): AutomationTarget {
    const found = this.targetOf(routine);
    if (found !== null) return found;
    refuse(
      `routine ${routine.id} has no schedule`,
      `bb captain routine update ${routine.id} --cron <cron> to schedule it again`,
    );
  }

  private currentRoutine(routineId: string): Routine {
    const found = this.store.routine(routineId);
    if (found !== null) return found;
    refuse(`routine ${routineId} was removed`, "bb captain routine list");
  }

  private isSpent(schedule: Schedule): boolean {
    return "at" in schedule && schedule.at <= this.now();
  }

  private boundedThread<T>(work: () => Promise<T>, what: string): Promise<T> {
    return withDeadline(
      work,
      this.threadDeadlineMs,
      undefined,
      `bb did not answer ${what} in ${this.threadDeadlineMs / 1000}s`,
    );
  }

  private async slowWarning<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    const timer = setTimeout(
      () => this.bb.log.warn(`routine maintenance: ${label} still running after ${ms / 1000}s`),
      ms,
    );
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
    }
  }

  private runMaintenanceItems<T, R>(
    items: readonly T[],
    run: (item: T) => Promise<R>,
    signal?: AbortSignal,
  ): Promise<R[]> {
    return mapLimit(
      items,
      MAINTENANCE_CONCURRENCY,
      (item) =>
        this.slowWarning(run(item), this.deadlineMs, "item").catch((error: unknown) => {
          this.bb.log.warn(`routine maintenance item skipped: ${errorMessage(error)}`);
          return undefined as R;
        }),
      signal,
    );
  }

  private async settleDelete(key: string, found: AutomationTarget): Promise<void> {
    try {
      await this.automations.delete(found);
    } catch (error) {
      if (!isMissing(error)) {
        this.store.setCleanupError(key, errorMessage(error));
        return;
      }
    }
    this.store.removeCleanup(key);
  }

  private async deleteAutomation(found: AutomationTarget, routineId: string): Promise<void> {
    const key = this.store.addCleanup(
      { kind: "delete", ...found, routineId },
      "pending",
      this.now(),
    );
    await this.settleDelete(key, found);
  }

  private async retireRoutine(routine: Routine): Promise<void> {
    const found = this.targetOf(routine);
    const key = this.store.retireRoutine(routine.id, found, this.now());
    if (key !== null && found !== null) await this.settleDelete(key, found);
  }

  private async makeAutomation(owner: RoutineOwner, routine: Routine, enabled: boolean) {
    return (await this.automations.create(owner.homeProjectId, owner.name, routine, enabled)).id;
  }

  parseFields(input: z.input<typeof routineFieldsSchema>, newSchedule = true): RoutineFields {
    const parsed = routineFieldsSchema.safeParse(input);
    if (!parsed.success) {
      throw new Refusal(
        parsed.error.issues.map((issue) => ({
          reason: `${issue.path.join(".") || "routine"}: ${issue.message}`,
          fix: "fix that field and rerun",
        })),
      );
    }
    if (newSchedule && this.isSpent(parsed.data.schedule)) {
      refuse("a one-shot's time has passed", "pass a later --at or --in");
    }
    return parsed.data;
  }

  async view(routine: Routine): Promise<RoutineView> {
    const timezone =
      "at" in routine.schedule ? this.deps.defaultTimezone : routine.schedule.timezone;
    const base = {
      ...routine,
      when: describeSchedule(routine.schedule, timezone),
      lastRun: this.store.routineRuns(routine.id, 1)[0] ?? null,
    };
    const found = this.targetOf(routine);
    if (found === null) {
      const fired = oneShotFired(routine);
      const delivered = oneShotDelivered(routine);
      return {
        ...base,
        automation: null,
        automationError: fired ? null : "no schedule; update the routine to schedule it again",
        done: delivered,
        missed: fired && !delivered,
      };
    }
    try {
      const { enabled, nextRunAt, lastRunAt } = await this.automations.get(found);
      return {
        ...base,
        automation: { enabled, nextRunAt, lastRunAt },
        automationError: null,
        done: !enabled && oneShotDelivered(routine),
        missed: !enabled && oneShotFired(routine) && !oneShotDelivered(routine),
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

  list(captainId: string): Promise<RoutineView[]> {
    return Promise.all(this.store.routinesOf(captainId).map((routine) => this.view(routine)));
  }

  update(
    routine: Routine,
    patchFrom: RoutinePatch | ((committed: Routine) => RoutinePatch),
    expectedUpdatedAt?: number,
  ): Promise<RoutineView> {
    return this.writeRoutineUpdate(routine, patchFrom, expectedUpdatedAt, (saved) => {
      this.changed(saved.captainId);
      return this.view(saved);
    });
  }

  create(
    captain: RoutineOwner,
    input: z.input<typeof routineFieldsSchema>,
    options?: { paused?: boolean },
  ): Promise<RoutineView> {
    return this.createInternal(captain, input, options);
  }

  private async createInternal(
    captain: RoutineOwner,
    input: z.input<typeof routineFieldsSchema>,
    options: { paused?: boolean; defaultSeed?: RoutineDefaultSeed } = {},
  ): Promise<RoutineView> {
    const fields = this.parseFields(input);
    return this.serial(namesKey(captain.threadId), async () => {
      // Native archive does not archive the registry row. Check after waiting for the name lock.
      const thread = await this.boundedThread(
        () => this.bb.sdk.threads.get({ threadId: captain.threadId }),
        "reading the Captain",
      ).catch(nullOnMissing);
      const live = this.store.captain(captain.threadId);
      if (
        this.removing.has(captain.threadId) ||
        this.archived.has(captain.threadId) ||
        live === null ||
        live.archivedAt !== null ||
        thread === null ||
        thread.deletedAt != null ||
        thread.archivedAt !== null
      ) {
        refuse(`${captain.name} Captain is no longer live`, "no routine was added");
      }
      // The insert reserves the name; the routine lock is taken before any
      // await, so reconcile never sees the automation before its id is saved.
      const draft = this.store.createRoutine({
        ...fields,
        captainId: captain.threadId,
        at: this.now(),
        ...(options.defaultSeed === undefined ? {} : { defaultSeed: options.defaultSeed }),
      });
      return this.serial(`routine:${draft.id}`, async () => {
        let automationId: string;
        try {
          automationId = await this.makeAutomation(captain, draft, options.paused !== true);
        } catch (error) {
          this.store.deleteRoutine(draft.id);
          throw automationsRefused(error);
        }
        const saved = this.store.updateRoutine(draft.id, { automationId }, this.now());
        this.changed(captain.threadId);
        return this.view(saved);
      });
    });
  }

  private async syncRoutineAutomation(
    before: Routine,
    owner: RoutineOwner,
    fields: RoutineFields,
    flags: { nameChanged: boolean; scheduleChanged: boolean; rearm: boolean },
  ): Promise<string | null> {
    const found = this.targetOf(before);
    const remake = async () =>
      this.isSpent(fields.schedule)
        ? null
        : this.makeAutomation(owner, { ...before, ...fields }, true);
    if (found === null) return remake();
    try {
      if (flags.nameChanged || flags.scheduleChanged) {
        await this.automations.update(found, owner.name, {
          ...(flags.nameChanged ? { name: fields.name } : {}),
          ...(flags.scheduleChanged ? { schedule: fields.schedule } : {}),
        });
      } else {
        await this.automations.get(found);
      }
      if (flags.rearm) await this.automations.resume(found);
      return before.automationId;
    } catch (error) {
      if (!isMissing(error)) throw error;
      return remake();
    }
  }

  private async writeRoutineUpdate<T>(
    routine: Routine,
    patchFrom: InternalRoutinePatch | ((committed: Routine) => InternalRoutinePatch),
    expectedUpdatedAt: number | undefined,
    finish: (saved: Routine) => T | Promise<T>,
  ): Promise<T> {
    return this.serial(`routine:${routine.id}`, async () => {
      const before = this.currentRoutine(routine.id);
      if (expectedUpdatedAt !== undefined && before.updatedAt !== expectedUpdatedAt) {
        throw new StaleRoutine();
      }
      const patch = typeof patchFrom === "function" ? patchFrom(before) : patchFrom;
      const fields = this.parseFields(
        {
          name: patch.name ?? before.name,
          instruction: patch.instruction ?? before.instruction,
          schedule: patch.schedule ?? before.schedule,
        },
        patch.schedule !== undefined,
      );
      const owner = this.ownerOf(before);
      const nameChanged = fields.name !== before.name;
      const scheduleChanged = JSON.stringify(fields.schedule) !== JSON.stringify(before.schedule);
      const rearm = scheduleChanged && oneShotFired(before);
      const apply = async () => {
        if (nameChanged)
          this.store.updateRoutine(before.id, { name: fields.name }, before.updatedAt);
        let automationId: string | null;
        try {
          automationId = await this.syncRoutineAutomation(before, owner, fields, {
            nameChanged,
            scheduleChanged,
            rearm,
          });
        } catch (error) {
          if (nameChanged) {
            this.store.updateRoutine(before.id, { name: before.name }, before.updatedAt);
          }
          throw automationsRefused(error);
        }
        const saved = this.store.updateRoutine(
          before.id,
          {
            ...fields,
            automationId,
            ...(patch.defaultKey === undefined ? {} : { defaultKey: patch.defaultKey }),
            ...(patch.seededHash === undefined ? {} : { seededHash: patch.seededHash }),
          },
          Math.max(this.now(), before.updatedAt + 1),
        );
        return finish(saved);
      };
      // Lock order is routine, then names; create takes names, then a routine no one else holds.
      return nameChanged ? this.serial(namesKey(owner.threadId), apply) : apply();
    });
  }

  async act(
    routine: Routine,
    action: RoutineAction,
  ): Promise<{ view: RoutineView | null; runId: string | null }> {
    return this.serial(`routine:${routine.id}`, async () => {
      this.requireActiveGeneration();
      const latest = this.currentRoutine(routine.id);
      const owner = this.ownerOf(latest);
      if (action === "delete") {
        await this.retireRoutine(latest);
        this.changed(owner.threadId);
        return { view: null, runId: null };
      }
      const found = this.requireTarget(latest);
      let runId: string | null = null;
      try {
        if (action === "pause") await this.automations.pause(found);
        else if (action === "resume") await this.automations.resume(found);
        else {
          runId = (await this.automations.run(found)).run.id;
          this.requireActiveGeneration();
          this.store.addTestRun(runId, latest.id, this.now());
        }
      } catch (error) {
        throw automationsRefused(error);
      }
      this.requireActiveGeneration();
      const saved =
        action === "run"
          ? latest
          : this.store.updateRoutine(latest.id, {}, Math.max(this.now(), latest.updatedAt + 1));
      this.changed(owner.threadId);
      return { view: await this.view(saved), runId };
    });
  }

  private recordRun(
    { routine, run }: DeliveryRecord,
    status: RoutineRun["status"],
    reason: string | null,
  ): RoutineRun {
    const recorded = this.store.recordRoutineRun({ ...run, status, reason });
    this.changed(routine.captainId);
    return recorded;
  }

  private recordSettledDelivery(
    delivery: DeliveryRecord,
    status: RoutineRun["status"],
    reason: string | null,
  ): RoutineRun | null | Promise<RoutineRun | null> {
    const persist = [...this.deliveryState.recorders].at(-1);
    if (persist !== undefined) return persist(delivery, status, reason);
    return new Promise((resolve, reject) => {
      this.waiting.push((recorder) => {
        try {
          resolve(recorder(delivery, status, reason));
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  private async alreadyQueued(routine: Routine): Promise<boolean | "unreadable"> {
    try {
      const rows = await this.boundedThread(
        () => this.bb.sdk.threads.queuedMessages.list({ threadId: routine.captainId }),
        "reading the queue",
      );
      const token = wakeToken(routine.id);
      return rows.some(
        (row) =>
          PENDING_QUEUE_STATES.has(row.state) &&
          row.content.some((part) => part.type === "text" && part.text.startsWith(token)),
      );
    } catch (error) {
      this.bb.log.warn(
        `queue of ${routine.captainId} not read for ${routine.id}: ${errorMessage(error)}`,
      );
      return "unreadable";
    }
  }

  private async ensureLiveCaptainForFire(
    routine: Routine,
    delivery: DeliveryRecord,
  ): Promise<void> {
    const captainRow = this.store.captain(routine.captainId);
    const thread = await this.boundedThread(
      () => this.bb.sdk.threads.get({ threadId: routine.captainId }),
      "reading the Captain",
    ).catch((error: unknown) => {
      this.requireActiveGeneration();
      if (isMissing(error)) return null;
      this.recordRun(delivery, "failed", errorMessage(error));
      throw error;
    });
    this.requireActiveGeneration();
    if (captainRow === null || thread === null || thread.deletedAt != null) {
      this.recordRun(delivery, "failed", "Captain deleted");
      void this.removeCaptain(routine.captainId).catch(
        warnOnErr(this.bb, `routines of ${routine.captainId} not removed`),
      );
      refuse(`${routine.captainId} was deleted`, "its routines are removed");
    }
    if (captainRow.archivedAt !== null || thread.archivedAt !== null) {
      this.recordRun(delivery, "failed", "Captain archived");
      await this.pauseOne(routine);
      this.requireActiveGeneration();
      void this.pauseCaptain(routine.captainId, routine.id);
      refuse(
        `${captainRow.name} Captain is archived`,
        "its routines are paused; unarchive it and resume them",
      );
    }
  }

  private async sendRoutineWake(
    routine: Routine,
    delivery: DeliveryRecord,
    text: string,
    release: () => void,
  ): Promise<FireResult> {
    const outcome = this.bb.sdk.threads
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
        run: await this.recordSettledDelivery(delivery, status, reason),
      }))
      .finally(release);
    let settled: Awaited<typeof outcome>;
    try {
      settled = await this.boundedThread(() => outcome, "sending the wake");
    } catch (error) {
      refuse(
        `no answer yet: ${errorMessage(error)}`,
        "Captain records the run when bb answers; runs until then are skipped",
      );
    }
    if (settled.status === "failed") {
      refuse(`not sent to the Captain: ${settled.reason}`, "the next run tries again");
    }
    if (settled.run === null) {
      refuse(`routine ${routine.id} was retired during delivery`, "bb captain routine list");
    }
    return { state: settled.status, run: settled.run };
  }

  async fire(
    routineId: string,
    call: { automationId: string; runId: string | null },
  ): Promise<FireResult> {
    return this.serial(`routine:${routineId}`, async () => {
      this.requireActiveGeneration();
      const routine = this.store.routine(routineId);
      if (routine === null) {
        refuse(
          `no routine ${routineId}`,
          "nothing to run; Captain deletes the automation on its next start",
        );
      }
      if (call.automationId !== routine.automationId) {
        refuse(
          `automation ${call.automationId || "(none)"} no longer schedules ${routine.id}`,
          "nothing to run; Captain deletes the stale automation on its next start",
        );
      }
      const trigger: RoutineRunTrigger =
        call.runId !== null && this.store.takeTestRun(call.runId, this.now() - TEST_RUN_TTL_MS)
          ? "test"
          : "schedule";
      const delivery: DeliveryRecord = {
        routine,
        run: {
          routineId: routine.id,
          trigger,
          at: this.now(),
          ...(trigger === "test" && call.runId !== null ? { automationRunId: call.runId } : {}),
        },
      };
      await this.ensureLiveCaptainForFire(routine, delivery);
      if (this.deliveryState.pending.has(routine.id)) {
        return {
          state: "skipped",
          run: this.recordRun(delivery, "skipped", "previous delivery in flight"),
        };
      }
      const wake = `${wakeToken(routine.id)}${JSON.stringify(routine.name)} · ${trigger === "test" ? "test" : "scheduled"}`;
      const text = `${wake}\n\n${this.files.read("routine", {
        id: routine.id,
        instruction: routine.instruction,
        why: trigger === "test" ? "as a test run" : "on its schedule",
      })}`;
      const release = () => {
        this.deliveryState.pending.delete(routine.id);
        this.forgetDeliveryState();
      };
      this.deliveryState.pending.add(routine.id);
      let queued: boolean | "unreadable";
      try {
        queued = await this.alreadyQueued(routine);
        this.requireActiveGeneration();
      } catch (error) {
        release();
        throw error;
      }
      if (queued !== false) {
        release();
        const reason = queued === "unreadable" ? "queue unreadable" : "previous run still queued";
        return { state: "skipped", run: this.recordRun(delivery, "skipped", reason) };
      }
      return this.sendRoutineWake(routine, delivery, text, release);
    });
  }

  private async pauseOne(routine: Routine): Promise<boolean> {
    const found = this.targetOf(routine);
    if (found === null) return false;
    try {
      const status = await this.automations.get(found);
      if (!status.enabled) return false;
      await this.automations.pause(found);
      return true;
    } catch (error) {
      if (!isMissing(error)) {
        this.bb.log.warn(`routine ${routine.id} not paused: ${errorMessage(error)}`);
      }
      return false;
    }
  }

  async pauseCaptain(captainId: string, skip?: string): Promise<string[]> {
    const paused: string[] = [];
    for (const routine of this.store.routinesOf(captainId)) {
      if (routine.id === skip) continue;
      const done = await this.serial(`routine:${routine.id}`, async () => {
        const latest = this.store.routine(routine.id);
        return latest === null ? false : this.pauseOne(latest);
      });
      if (done) paused.push(routine.id);
    }
    if (paused.length > 0) this.changed(captainId);
    return paused;
  }

  async removeCaptain(captainId: string): Promise<void> {
    this.removing.add(captainId);
    for (const routine of this.store.routinesOf(captainId)) {
      await this.serial(`routine:${routine.id}`, async () => {
        const latest = this.store.routine(routine.id);
        if (latest !== null) await this.retireRoutine(latest);
      });
    }
    this.changed(captainId);
  }

  private async rescheduleRoutine(routineId: string, known?: ReadonlySet<string>): Promise<void> {
    const routine = this.store.routine(routineId);
    if (
      routine === null ||
      (routine.automationId !== null && this.store.deletePending(routineId, routine.automationId))
    ) {
      return;
    }
    const owner = this.store.captain(routine.captainId);
    if (owner === null || owner.archivedAt !== null) return;
    if (routine.automationId !== null && known?.has(routine.automationId) === true) return;
    const found = this.targetOf(routine);
    if (found !== null) {
      const gone = await this.automations.get(found).then(
        () => false,
        (error: unknown) => {
          if (isMissing(error)) return true;
          throw error;
        },
      );
      if (!gone) return;
    }
    if (this.isSpent(routine.schedule)) {
      if (routine.automationId !== null) {
        this.store.updateRoutine(routine.id, { automationId: null }, this.now());
      }
      return;
    }
    const automationId = await this.makeAutomation(ownerFromRow(owner), routine, true);
    this.store.updateRoutine(routine.id, { automationId }, this.now());
    this.changed(routine.captainId);
  }

  async reconcile(signal?: AbortSignal): Promise<boolean> {
    if (this.reconciled) return true;
    const projects = new Set<string>();
    for (const routine of this.store.allRoutines()) {
      const owner = this.store.captain(routine.captainId);
      if (owner !== null) projects.add(owner.homeProjectId);
    }
    for (const captain of this.store.liveCaptains()) projects.add(captain.homeProjectId);
    for (const cleanup of this.store.cleanups()) {
      if (cleanup.kind === "delete") projects.add(cleanup.projectId);
    }
    const listed: { projectId: string; automationId: string; routineId: string }[] = [];
    try {
      for (const projectId of projects) {
        if (signal?.aborted === true) return false;
        for (const row of await this.automations.listRoutineAutomations(projectId)) {
          listed.push({ projectId, ...row });
        }
      }
    } catch (error) {
      if (!this.reconcileWarned) {
        this.bb.log.warn(`routines not reconciled yet: ${errorMessage(error)}`);
      }
      this.reconcileWarned = true;
      return false;
    }
    const orphans = await this.runMaintenanceItems(
      listed,
      async (row) =>
        this.serial(`routine:${row.routineId}`, async () => {
          if (this.store.routine(row.routineId)?.automationId === row.automationId) return true;
          const found = { projectId: row.projectId, automationId: row.automationId };
          if (!(await this.automations.ownedBy(found, row.routineId))) return true;
          await this.deleteAutomation(found, row.routineId);
          return true;
        }).catch((error: unknown) => {
          this.bb.log.warn(`automation ${row.automationId} not checked: ${errorMessage(error)}`);
          return false;
        }),
      signal,
    );
    const known = new Set(listed.map((row) => row.automationId));
    await this.runMaintenanceItems(
      this.store.allRoutines(),
      (routine) =>
        this.serial(`routine:${routine.id}`, () => this.rescheduleRoutine(routine.id, known)).catch(
          (error: unknown) => {
            this.store.addCleanup(
              { kind: "repair", routineId: routine.id },
              errorMessage(error),
              this.now(),
            );
          },
        ),
      signal,
    );
    this.reconciled = signal?.aborted !== true && orphans.every(Boolean);
    return this.reconciled;
  }

  private async drainCleanup(signal?: AbortSignal): Promise<void> {
    await this.runMaintenanceItems(
      this.store.cleanups(),
      async (cleanup: Cleanup) => {
        try {
          if (cleanup.kind === "delete") {
            const found = { projectId: cleanup.projectId, automationId: cleanup.automationId };
            const owned =
              cleanup.routineId === null
                ? false
                : await this.automations.ownedBy(found, cleanup.routineId).catch(nullOnMissing);
            if (owned === true) {
              await this.automations.delete(found).catch(nullOnMissing);
            } else if (owned === false) {
              this.bb.log.warn(
                `delete of ${cleanup.automationId} dropped: it is no longer Captain's`,
              );
            }
          } else {
            await this.serial(`routine:${cleanup.routineId}`, () =>
              this.rescheduleRoutine(cleanup.routineId),
            );
          }
          this.store.removeCleanup(cleanup.key);
        } catch (error) {
          this.store.setCleanupError(cleanup.key, errorMessage(error));
        }
      },
      signal,
    );
  }

  private seedDeps() {
    return {
      store: this.store,
      files: this.files,
      now: this.now,
      timezone: this.deps.defaultTimezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      isDisposed: () => this.disposed,
      isLiveInStore: (captainId: string) => {
        const live = this.store.captain(captainId);
        return (
          !this.removing.has(captainId) &&
          !this.archived.has(captainId) &&
          live !== null &&
          live.archivedAt === null
        );
      },
      markArchived: (captainId: string) => {
        this.archived.add(captainId);
      },
      getThread: (threadId: string) =>
        this.boundedThread(() => this.bb.sdk.threads.get({ threadId }), "reading the Captain"),
      createRoutine: (
        captain: RoutineOwner,
        fields: RoutineFields,
        defaultSeed?: RoutineDefaultSeed,
      ) => this.createInternal(captain, fields, defaultSeed === undefined ? {} : { defaultSeed }),
    };
  }

  async seedDefaults(captain: RoutineOwner): Promise<SeedResult> {
    if (this.disposed) return emptySeed(false);
    if (unseededSpecs(this.store, captain.threadId).length === 0) return emptySeed(true);
    return this.serial(`seed:${captain.threadId}`, () =>
      seedCaptainDefaults(this.seedDeps(), captain),
    );
  }

  private maintainedCaptains() {
    return this.store
      .liveCaptains()
      .filter((c) => !this.removing.has(c.threadId) && !this.archived.has(c.threadId));
  }

  private async refreshStaleDefault(
    owner: RoutineOwner,
    { routine, spec, body, hash }: RefreshWork["refresh"][number],
  ): Promise<SeedResult & { moved: boolean }> {
    try {
      await this.writeRoutineUpdate(
        routine,
        { instruction: body, defaultKey: spec.key, seededHash: hash },
        routine.updatedAt,
        () => {},
      );
    } catch (error) {
      if (error instanceof StaleRoutine) return { ...emptySeed(false), moved: false };
      const repeat = this.refreshFailed.has(routine.id);
      this.refreshFailed.add(routine.id);
      return {
        complete: repeat,
        warnings: [
          `routine ${routine.id} of ${owner.name} not moved to the current ${JSON.stringify(spec.name)} default: ${errorMessage(error)}`,
        ],
        moved: false,
      };
    }
    this.refreshFailed.delete(routine.id);
    this.bb.log.info(
      `routine ${routine.id} of Captain ${owner.name} (${owner.threadId}) moved to the current ${JSON.stringify(spec.name)} default`,
    );
    return { ...emptySeed(true), moved: true };
  }

  private async refreshStaleDefaults(signal?: AbortSignal): Promise<SeedResult> {
    const captains: { owner: RoutineOwner; stale: RefreshWork["refresh"] }[] = [];
    for (const captain of this.maintainedCaptains()) {
      const plan = planDefaultRefresh(this.files, this.store.routineSeedsOf(captain.threadId));
      for (const item of plan.adopt) {
        this.store.setRoutineDefaultSeed(item.routineId, item.defaultKey, item.seededHash);
      }
      if (plan.refresh.length > 0) {
        captains.push({ owner: ownerFromRow(captain), stale: plan.refresh });
      }
    }
    if (captains.length === 0) return emptySeed(true);
    const results = await this.runMaintenanceItems(
      captains,
      async ({ owner, stale }) => {
        const target = await checkTarget(this.seedDeps(), owner, "updated");
        if (target.state === "skip") return emptySeed(true);
        if (target.state === "retry") {
          return { complete: false, warnings: target.warning === "" ? [] : [target.warning] };
        }
        const items: SeedResult[] = [];
        let moved = false;
        for (const item of stale) {
          if (this.disposed) break;
          const result = await this.refreshStaleDefault(owner, item);
          moved ||= result.moved;
          items.push(result);
        }
        if (moved) this.changed(owner.threadId);
        return mergeResults(items, stale.length);
      },
      signal,
    );
    return mergeResults(results, captains.length);
  }

  async backfillDefaults(signal?: AbortSignal): Promise<SeedResult> {
    const stopped = () => signal?.aborted === true || this.disposed;
    if (stopped()) return emptySeed(false);
    if (this.backfillInFlight !== null) return this.backfillInFlight;
    const pass = (async () => {
      const unseeded = this.maintainedCaptains().filter(
        (c) => unseededSpecs(this.store, c.threadId).length > 0,
      );
      const seeded =
        unseeded.length === 0
          ? emptySeed(true)
          : mergeResults(
              await this.runMaintenanceItems(
                unseeded,
                (c) => this.seedDefaults(ownerFromRow(c)),
                signal,
              ),
              unseeded.length,
            );
      const refreshed = stopped() ? emptySeed(false) : await this.refreshStaleDefaults(signal);
      const complete = !stopped() && seeded.complete && refreshed.complete;
      const warnings = [...seeded.warnings, ...refreshed.warnings];
      if (complete || (warnings.length > 0 && !this.backfillWarned)) {
        for (const warning of warnings) this.bb.log.warn(warning);
        this.backfillWarned = !complete;
      }
      return { complete, warnings };
    })();
    this.backfillInFlight = pass;
    try {
      return await pass;
    } finally {
      if (this.backfillInFlight === pass) this.backfillInFlight = null;
    }
  }

  async maintain(signal?: AbortSignal): Promise<{ pending: boolean }> {
    let defaultsComplete = false;
    const step = async (name: string, work: () => Promise<unknown>) => {
      if (signal?.aborted === true) return;
      try {
        await this.slowWarning(work(), this.deadlineMs * 3, name);
      } catch (error) {
        this.bb.log.warn(`routine maintenance: ${name} skipped: ${errorMessage(error)}`);
      }
    };
    await step("reconcile", () => this.reconcile(signal));
    await step("cleanup", () => this.drainCleanup(signal));
    await step("defaults", async () => {
      defaultsComplete = (await this.backfillDefaults(signal)).complete;
    });
    return { pending: !this.reconciled || this.store.cleanups().length > 0 || !defaultsComplete };
  }

  register(host: Pick<BbPluginApi, "events" | "background">): void {
    host.events.on("thread.archived", ({ thread }) => {
      if (this.store.captain(thread.id) === null) return;
      this.archived.add(thread.id);
      void this.pauseCaptain(thread.id).catch(
        warnOnErr(this.bb, `routines of ${thread.id} not paused`),
      );
    });
    host.events.on("thread.unarchived", ({ thread }) => {
      this.archived.delete(thread.id);
    });
    host.events.on("thread.deleted", ({ thread }) => {
      this.archived.delete(thread.id);
      if (this.store.captain(thread.id) === null) return;
      void this.removeCaptain(thread.id).catch(
        warnOnErr(this.bb, `routines of ${thread.id} not removed`),
      );
    });
    host.background.service("routines", {
      start: async (signal) => {
        while (!signal.aborted) {
          let pending = true;
          try {
            pending = (await this.maintain(signal)).pending;
          } catch (error) {
            warnOnErr(this.bb, "routine maintenance failed")(error);
          }
          if (signal.aborted) break;
          await sleep(pending ? 60_000 : 15 * 60_000, signal);
        }
      },
    });
  }
}

export function createRoutines(deps: RoutinesDeps): RoutinesService {
  return new RoutinesService(deps);
}
