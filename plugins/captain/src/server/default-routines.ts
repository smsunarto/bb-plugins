import { createHash } from "node:crypto";
import type { InstructionFiles } from "@bb-plugins/instructions";
import type { RoutinePreset } from "../contract/rpc.ts";
import {
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineView,
} from "../contract/routines.ts";
import { isMissing } from "./automations-client.ts";
import type { RoutineOwner } from "./routines.ts";
import type { RoutineDefaultSeed, Store } from "./store.ts";

/**
 * Built-in daily routines seeded once per Captain (by `bb captain new` and
 * retried by routine maintenance when Automations was unavailable). Each
 * seeded routine records its `default_key` and `seeded_hash`; when the
 * default's instruction file later changes, maintenance updates unedited
 * routines (`bodyHash(instruction) === seededHash`) to the new body while
 * leaving edited and custom routines untouched.
 */
export type DefaultRoutineSpec = {
  readonly key: string;
  readonly name: string;
  readonly cron: string;
  readonly instructionFile: string;
};

/** Staggered by 30 minutes in the bb server's time zone so no two defaults land in one turn. */
export const DEFAULT_ROUTINES: readonly DefaultRoutineSpec[] = [
  {
    key: "backlog-grooming",
    name: "Backlog grooming",
    cron: "0 9 * * *",
    instructionFile: "routines/backlog-grooming",
  },
  {
    key: "drive-sweep",
    name: "Drive sweep",
    cron: "30 9 * * *",
    instructionFile: "routines/drive-sweep",
  },
  {
    key: "rebase-crew-work",
    name: "Rebase crew work",
    cron: "0 10 * * *",
    instructionFile: "routines/rebase-crew-work",
  },
  {
    key: "stuck-crew-cleanup",
    name: "Stuck crew cleanup",
    cron: "30 10 * * *",
    instructionFile: "routines/stuck-crew-cleanup",
  },
];

/** Curated routines offered as one-click starting points in the New routine form. */
const PRESETS: readonly (Omit<RoutinePreset, "instruction"> & { file: string })[] = [
  {
    key: "unreviewed-work-digest",
    name: "Unreviewed work digest",
    description: "Weekdays at 4 PM: finished work still waiting on review or shipping.",
    cron: "0 16 * * 1-5",
    file: "routine-presets/unreviewed-work-digest",
  },
  {
    key: "evening-wrap-up",
    name: "Evening wrap-up",
    description: "Weekdays at 5:30 PM: what crew finished, what runs, what is blocked.",
    cron: "30 17 * * 1-5",
    file: "routine-presets/evening-wrap-up",
  },
  {
    key: "friday-stale-task-cleanup",
    name: "Friday stale-task cleanup",
    description: "Fridays at 4 PM: close dead tasks, ask about the rest.",
    cron: "0 16 * * 5",
    file: "routine-presets/friday-stale-task-cleanup",
  },
  {
    key: "monday-week-plan",
    name: "Monday week plan",
    description: "Mondays at 9 AM: last week's ships and three tasks to start next.",
    cron: "0 9 * * 1",
    file: "routine-presets/monday-week-plan",
  },
];

/** The presets, each with its instruction read now, so an edited file shows on the next open. */
export function routinePresets(files: Pick<InstructionFiles, "read">): RoutinePreset[] {
  return PRESETS.map(({ key, name, description, cron, file }) => ({
    key,
    name,
    description,
    cron,
    instruction: files.read(file),
  }));
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** SHA-256 of a routine body, trimmed as `instructionFiles.read` and the routine schema both trim. */
export function bodyHash(body: string): string {
  return createHash("sha256").update(body.trim()).digest("hex");
}

export type SeedResult = {
  complete: boolean;
  warnings: string[];
};

export type SeedDeps = {
  store: Pick<Store, "routinesOf" | "defaultRoutineSeeded" | "markDefaultRoutineSeeded">;
  files: InstructionFiles;
  now: () => number;
  timezone: string;
  isDisposed: () => boolean;
  isLiveInStore: (captainId: string) => boolean;
  markArchived: (captainId: string) => void;
  getThread: (
    threadId: string,
  ) => Promise<{ archivedAt: number | null; deletedAt?: number | null } | null>;
  createRoutine: (
    captain: RoutineOwner,
    fields: RoutineFields,
    defaultSeed: RoutineDefaultSeed,
  ) => Promise<RoutineView>;
};

export function unseededSpecs(
  store: Pick<Store, "defaultRoutineSeeded">,
  captainId: string,
): DefaultRoutineSpec[] {
  return DEFAULT_ROUTINES.filter((spec) => !store.defaultRoutineSeeded(captainId, spec.key));
}

function markAllSeeded(
  store: Pick<Store, "markDefaultRoutineSeeded">,
  captainId: string,
  now: number,
): void {
  for (const spec of DEFAULT_ROUTINES) store.markDefaultRoutineSeeded(captainId, spec.key, now);
}

const hasRoutineNamed = (routines: readonly Routine[], name: string): boolean => {
  const wanted = name.toLowerCase();
  return routines.some((routine) => routine.name.toLowerCase() === wanted);
};

const capWarning = (captainName: string, specName: string): string =>
  `default routine ${JSON.stringify(specName)} not added to ${captainName}: already at the ${ROUTINES_PER_CAPTAIN}-routine limit`;

type TargetCheck = { state: "live" | "skip" } | { state: "retry"; warning: string };

/** Confirm a Captain is still live in bb before seeding or refreshing its default routines. */
export async function checkTarget(
  deps: Pick<
    SeedDeps,
    "store" | "now" | "isDisposed" | "isLiveInStore" | "markArchived" | "getThread"
  >,
  captain: RoutineOwner,
  verb: "added" | "updated" = "added",
): Promise<TargetCheck> {
  if (deps.isDisposed()) return { state: "retry", warning: "" };
  if (!deps.isLiveInStore(captain.threadId)) return { state: "skip" };
  let thread: { archivedAt: number | null; deletedAt?: number | null } | null;
  try {
    thread = await deps.getThread(captain.threadId);
  } catch (error) {
    if (isMissing(error)) {
      if (verb === "added" && !deps.isDisposed())
        markAllSeeded(deps.store, captain.threadId, deps.now());
      return { state: "skip" };
    }
    return {
      state: "retry",
      warning: deps.isDisposed()
        ? ""
        : `default routines not ${verb} for ${captain.name}: ${errorMessage(error)}`,
    };
  }
  if (deps.isDisposed()) return { state: "retry", warning: "" };
  if (thread === null || thread.deletedAt != null) {
    if (verb === "added") markAllSeeded(deps.store, captain.threadId, deps.now());
    return { state: "skip" };
  }
  if (thread.archivedAt !== null) {
    deps.markArchived(captain.threadId);
    return { state: "skip" };
  }
  return { state: "live" };
}

type StepOutcome = { outcome: "done" | "stop" | "retry"; warning?: string };

async function seedOne(
  deps: SeedDeps,
  captain: RoutineOwner,
  spec: DefaultRoutineSpec,
): Promise<StepOutcome> {
  if (deps.store.defaultRoutineSeeded(captain.threadId, spec.key)) return { outcome: "done" };
  const existing = deps.store.routinesOf(captain.threadId);
  if (hasRoutineNamed(existing, spec.name)) {
    deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    return { outcome: "done" };
  }
  if (existing.length >= ROUTINES_PER_CAPTAIN) {
    deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    return { outcome: "done", warning: capWarning(captain.name, spec.name) };
  }
  try {
    const instruction = deps.files.read(spec.instructionFile);
    await deps.createRoutine(
      captain,
      { name: spec.name, instruction, schedule: { cron: spec.cron, timezone: deps.timezone } },
      { defaultKey: spec.key, seededHash: bodyHash(instruction) },
    );
    if (!deps.isDisposed()) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    }
    return { outcome: "done" };
  } catch (error) {
    if (deps.isDisposed()) return { outcome: "retry", warning: "" };
    const after = deps.store.routinesOf(captain.threadId);
    if (hasRoutineNamed(after, spec.name)) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
      return { outcome: "done" };
    }
    if (!deps.isLiveInStore(captain.threadId)) return { outcome: "stop" };
    if (after.length >= ROUTINES_PER_CAPTAIN) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
      return { outcome: "done", warning: capWarning(captain.name, spec.name) };
    }
    return {
      outcome: "retry",
      warning: `default routine ${JSON.stringify(spec.name)} not added to ${captain.name}: ${errorMessage(error)}`,
    };
  }
}

/**
 * Seed any unseeded built-in daily routines for one Captain (caller holds the
 * per-Captain seed lock). Each default is marked seeded as soon as it is
 * created or skipped (existing name or 20-routine cap), so a removed default
 * never comes back on a rerun or retry.
 */
export async function seedCaptainDefaults(
  deps: SeedDeps,
  captain: RoutineOwner,
): Promise<SeedResult> {
  if (deps.isDisposed()) return { complete: false, warnings: [] };
  const pending = unseededSpecs(deps.store, captain.threadId);
  if (pending.length === 0) return { complete: true, warnings: [] };
  const target = await checkTarget(deps, captain, "added");
  if (target.state === "skip") return { complete: true, warnings: [] };
  if (target.state === "retry") {
    return { complete: false, warnings: target.warning === "" ? [] : [target.warning] };
  }
  const warnings: string[] = [];
  for (const spec of pending) {
    if (deps.isDisposed()) return { complete: false, warnings };
    const step = await seedOne(deps, captain, spec);
    if (step.outcome === "stop") return { complete: true, warnings };
    if (step.outcome === "retry") {
      if (step.warning !== undefined && step.warning !== "") warnings.push(step.warning);
      return { complete: false, warnings };
    }
    if (step.warning !== undefined) warnings.push(step.warning);
  }
  return { complete: true, warnings };
}

export type RoutineSeedRow = {
  routine: Routine;
  defaultKey: string | null;
  seededHash: string | null;
};

export type RefreshWork = {
  adopt: { routineId: string; defaultKey: string; seededHash: string }[];
  refresh: { routine: Routine; spec: DefaultRoutineSpec; body: string; hash: string }[];
};

/**
 * Decide which of a Captain's routines to adopt (pre-existing un-stamped rows
 * already carrying a current default body) and which to refresh (tracked
 * default rows still carrying their seeded body when the default file changed).
 */
export function planDefaultRefresh(
  files: Pick<InstructionFiles, "read">,
  rows: readonly RoutineSeedRow[],
): RefreshWork {
  const byKey = new Map<string, { spec: DefaultRoutineSpec; body: string; hash: string }>();
  const byHash = new Map<string, { spec: DefaultRoutineSpec; hash: string }>();
  for (const spec of DEFAULT_ROUTINES) {
    const body = files.read(spec.instructionFile);
    const hash = bodyHash(body);
    byKey.set(spec.key, { spec, body, hash });
    byHash.set(hash, { spec, hash });
  }
  const adopt: RefreshWork["adopt"] = [];
  const refresh: RefreshWork["refresh"] = [];
  for (const { routine, defaultKey, seededHash } of rows) {
    const currentHash = bodyHash(routine.instruction);
    if (defaultKey === null) {
      const matched = byHash.get(currentHash);
      if (matched !== undefined) {
        adopt.push({
          routineId: routine.id,
          defaultKey: matched.spec.key,
          seededHash: matched.hash,
        });
      }
      continue;
    }
    const target = byKey.get(defaultKey);
    if (target === undefined || seededHash === null) continue;
    if (currentHash === seededHash && target.hash !== seededHash) {
      refresh.push({ routine, spec: target.spec, body: target.body, hash: target.hash });
    }
  }
  return { adopt, refresh };
}
