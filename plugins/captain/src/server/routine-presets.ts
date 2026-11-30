import type { InstructionFiles } from "@bb-plugins/instructions";
import type { RoutinePreset } from "../contract/rpc.ts";

/**
 * Curated routines the New routine form offers as one-click starting points.
 * A preset only fills the form; the user reviews it and saves. They are kept
 * apart from the defaults `bb captain new` seeds (see default-routines.ts),
 * and their instructions live under `instructions/routine-presets/`.
 */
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
