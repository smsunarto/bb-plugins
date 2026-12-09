import type { InstructionFiles } from "@bb-plugins/instructions";
import type { RoutinePreset } from "../contract/rpc.ts";
import {
  ROUTINES_PER_CAPTAIN,
  type RoutineFields,
  type RoutineView,
} from "../contract/routines.ts";
import type { RoutineOwner } from "./routines.ts";
import type { Store } from "./store.ts";

/** Built-in daily routines seeded once per Captain by `bb captain new`. */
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
  createRoutine: (captain: RoutineOwner, fields: RoutineFields) => Promise<RoutineView>;
};

/**
 * Seed any unseeded built-in daily routines for one Captain (caller holds the
 * per-Captain seed lock). Each default is marked seeded as soon as it is
 * created or skipped (existing name or 20-routine cap), so a removed default
 * never comes back on a rerun.
 */
export async function seedCaptainDefaults(
  deps: SeedDeps,
  captain: RoutineOwner,
): Promise<SeedResult> {
  const warnings: string[] = [];
  for (const spec of DEFAULT_ROUTINES) {
    if (deps.isDisposed()) return { complete: false, warnings };
    if (deps.store.defaultRoutineSeeded(captain.threadId, spec.key)) continue;
    const existing = deps.store.routinesOf(captain.threadId);
    const wanted = spec.name.toLowerCase();
    if (existing.some((routine) => routine.name.toLowerCase() === wanted)) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
      continue;
    }
    if (existing.length >= ROUTINES_PER_CAPTAIN) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
      warnings.push(
        `default routine ${JSON.stringify(spec.name)} not added to ${captain.name}: already at the ${ROUTINES_PER_CAPTAIN}-routine limit`,
      );
      continue;
    }
    try {
      await deps.createRoutine(captain, {
        name: spec.name,
        instruction: deps.files.read(spec.instructionFile),
        schedule: { cron: spec.cron, timezone: deps.timezone },
      });
      if (!deps.isDisposed()) {
        deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
      }
    } catch (error) {
      if (!deps.isDisposed()) {
        warnings.push(
          `default routine ${JSON.stringify(spec.name)} not added to ${captain.name}: ${errorMessage(error)}`,
        );
      }
      return { complete: false, warnings };
    }
  }
  return { complete: true, warnings };
}
