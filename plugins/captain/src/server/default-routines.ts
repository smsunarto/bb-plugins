import { createHash } from "node:crypto";
import { Effect, Result } from "effect";
import type { InstructionFiles } from "@bb-plugins/instructions";
import type { RoutinePreset } from "../contract/rpc.ts";
import {
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineView,
} from "../core/routines.ts";
import { isMissing } from "./automations-client.ts";
import { orFail, type Work } from "./effects.ts";
import { errorMessage } from "../core/errors.ts";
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
  /**
   * SHA-256 (`bodyHash`) of every released body of this default, oldest first;
   * the last is the released file on disk. A default refreshes only when the
   * on-disk file matches the newest entry (so in-place Plugin prompts edits or
   * uncommitted checkout edits never overwrite Captains' routines). Append the
   * new hash here when changing `instructions/routines/<key>.md`.
   */
  readonly released: readonly string[];
};

/** Staggered by 30 minutes in the bb server's time zone so no two defaults land in one turn. */
export const DEFAULT_ROUTINES: readonly DefaultRoutineSpec[] = [
  {
    key: "backlog-grooming",
    name: "Backlog grooming",
    cron: "0 9 * * *",
    instructionFile: "routines/backlog-grooming",
    released: [
      "f62c49b5aebac93960f548cdc4371a842d927e5c1966e2a9c8b30a0abe54de42",
      "29110f8b1a61489b4e70372e3b061f01db8a2f0ba1f2885f4587a21718ae0a50",
      "ebec11ff15fd6cfc578bf29bf325c54ff6f7130b6e3093b94221c70595159164",
      "b6a62639f6f63287b24ab5654009a2426dd1072ec05520c4095a0ddcaa80e068",
      "61e2a152a43d75ac2c3225631db2beef70bb04b86aaba6aba37a54bb57103246",
      "a2f9ab964a9c8e4ecdf41826c87ff7af8fbbd122f1ba4bfa5408aa6e8c2f3e15",
      "4e707d4540b6b904390e9c11bdf52783509f7beaab3a147f87fea3dcae23e4a4",
      "2e3b1d7fdf30c5e19c159ea48a18c27abc1568fb477ae0cdc3cedca2aa4678fd",
      "bab7893aae5758d4c8a445cf6093d200d8ad3349c7d33f158e5b2620107b1331",
    ],
  },
  {
    key: "drive-sweep",
    name: "Drive sweep",
    cron: "30 9 * * *",
    instructionFile: "routines/drive-sweep",
    released: [
      "5f420ed0c5198d601edeb1e48908eca1c100b9bd1788c9673159f4ef938a8219",
      "ddcee2b8663f7b77ec1f87614051ba44d225b0e558c680b20148789c34ca3faf",
      "a73c0bc93abe55fa129e4433b5162415333dabe2d64a3eda99170f1c8961a143",
      "df53e52629eb3ca0ff449b4576e720513739026cd0555e547851150be0f6ccd6",
      "9dc03d154dc218f844feac32a6e3f0219b78d33fb9116d9dc9d101b3379a95eb",
    ],
  },
  {
    key: "rebase-crew-work",
    name: "Rebase crew work",
    cron: "0 10 * * *",
    instructionFile: "routines/rebase-crew-work",
    released: [
      "018fec2ac472e24d6f53972f8193cfc0614b092281fc2e6a80f49fd567cb5b17",
      "6d7f0b8bc958910846fbd57125531e677280924dc1ebbf503591491c6529c519",
      "a8172a2f2494ff809494be1afb4eeb2851e4935a81a95d1e0c48bed969d90b61",
      "885cf09778de14e5db9eafdf0f762d6d24f4a76911f60983bc21019fb0c37ba7",
      "3b411e0c85bba842f020e9ba36a899c34e8aaf4991f08f898542c36953e7e12d",
      "2fe09da291a0b0dc656cef7ecd842798816dee30d241032c2caa12e1e86bc9ac",
      "6f89fb1a588e583ee237d87f35745014ecf6aa0c6ecf1d8811637263dd0f05f2",
      "ac853abb92c40f2abc83b400762a8c3347199163a72458e7766ff6b3002b35b9",
    ],
  },
  {
    key: "stuck-crew-cleanup",
    name: "Stuck crew cleanup",
    cron: "30 10 * * *",
    instructionFile: "routines/stuck-crew-cleanup",
    released: [
      "7ba66959ed3b2a237c246815346a063c640fed00431a0ccd07bf0d5e0b8eef49",
      "8b8d535b0cdb17ec2ee5584ab560aecd8728eb27d1089fb5fab8311a99e408be",
      "8b03f359c3060f1f7dc0d5206b0520b3ee6393b499a604a59497f3e4c9cbac83",
      "db9e72230646486f8160b48447b6244504242108414dfee94dc5cef840a796bb",
      "3ee860ecf817433b5926cb8ab9439a3902e5b317e43e42bc1639f780c04df0a5",
      "7c5c76bd95e7b9755f38a3d31398e955cf760f2909da398b3daabf0de17a7279",
      "e0ccee00211ed64b1e2d39fff3844eb19a109aca2e3e6cc4d326e67d8990dbf1",
    ],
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
  ) => Work<{ archivedAt: number | null; deletedAt?: number | null } | null>;
  createRoutine: (
    captain: RoutineOwner,
    fields: RoutineFields,
    defaultSeed?: RoutineDefaultSeed,
  ) => Work<RoutineView>;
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
export const checkTarget = Effect.fnUntraced(function* (
  deps: Pick<
    SeedDeps,
    "store" | "now" | "isDisposed" | "isLiveInStore" | "markArchived" | "getThread"
  >,
  captain: RoutineOwner,
  verb: "added" | "updated" = "added",
): Effect.fn.Return<TargetCheck> {
  if (deps.isDisposed()) return { state: "retry", warning: "" };
  if (!deps.isLiveInStore(captain.threadId)) return { state: "skip" };
  const read = yield* Effect.result(deps.getThread(captain.threadId));
  if (Result.isFailure(read)) {
    const error = read.failure;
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
  const thread = read.success;
  if (thread === null || thread.deletedAt != null) {
    if (verb === "added") markAllSeeded(deps.store, captain.threadId, deps.now());
    return { state: "skip" };
  }
  if (thread.archivedAt !== null) {
    deps.markArchived(captain.threadId);
    return { state: "skip" };
  }
  return { state: "live" };
});

type StepOutcome = { outcome: "done" | "stop" | "retry"; warning?: string };

const seedOne = Effect.fnUntraced(function* (
  deps: SeedDeps,
  captain: RoutineOwner,
  spec: DefaultRoutineSpec,
): Effect.fn.Return<StepOutcome> {
  if (deps.store.defaultRoutineSeeded(captain.threadId, spec.key)) return { outcome: "done" };
  const markDone = (warning?: string): StepOutcome => {
    deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    return warning === undefined ? { outcome: "done" } : { outcome: "done", warning };
  };
  const settled = (checkLive: boolean): StepOutcome | null => {
    const rows = deps.store.routinesOf(captain.threadId);
    if (hasRoutineNamed(rows, spec.name)) return markDone();
    if (checkLive && !deps.isLiveInStore(captain.threadId)) return { outcome: "stop" };
    return rows.length >= ROUTINES_PER_CAPTAIN
      ? markDone(capWarning(captain.name, spec.name))
      : null;
  };
  const before = settled(false);
  if (before) return before;
  return yield* Effect.gen(function* (): Effect.fn.Return<StepOutcome, Error> {
    const instruction = deps.files.read(spec.instructionFile);
    const hash = bodyHash(instruction);
    // Track only released bodies so an in-place prompt edit is not overwritten on the next release.
    const defaultSeed = spec.released.includes(hash)
      ? { defaultKey: spec.key, seededHash: hash }
      : undefined;
    yield* deps.createRoutine(
      captain,
      { name: spec.name, instruction, schedule: { cron: spec.cron, timezone: deps.timezone } },
      defaultSeed,
    );
    if (!deps.isDisposed()) markDone();
    return { outcome: "done" };
  }).pipe(
    orFail,
    Effect.catch((error) =>
      Effect.sync((): StepOutcome => {
        if (deps.isDisposed()) return { outcome: "retry", warning: "" };
        return (
          settled(true) ?? {
            outcome: "retry",
            warning: `default routine ${JSON.stringify(spec.name)} not added to ${captain.name}: ${errorMessage(error)}`,
          }
        );
      }),
    ),
  );
});

/**
 * Seed any unseeded built-in daily routines for one Captain (caller holds the
 * per-Captain seed lock). Each default is marked seeded as soon as it is
 * created or skipped (existing name or 20-routine cap), so a removed default
 * never comes back on a rerun or retry.
 */
export const seedCaptainDefaults = Effect.fnUntraced(function* (
  deps: SeedDeps,
  captain: RoutineOwner,
): Effect.fn.Return<SeedResult> {
  if (deps.isDisposed()) return { complete: false, warnings: [] };
  const pending = unseededSpecs(deps.store, captain.threadId);
  if (pending.length === 0) return { complete: true, warnings: [] };
  const target = yield* checkTarget(deps, captain, "added");
  if (target.state === "skip") return { complete: true, warnings: [] };
  if (target.state === "retry") {
    return { complete: false, warnings: target.warning === "" ? [] : [target.warning] };
  }
  const warnings: string[] = [];
  for (const spec of pending) {
    if (deps.isDisposed()) return { complete: false, warnings };
    const step = yield* seedOne(deps, captain, spec);
    if (step.outcome === "stop") return { complete: true, warnings };
    if (step.outcome === "retry") {
      if (step.warning !== undefined && step.warning !== "") warnings.push(step.warning);
      return { complete: false, warnings };
    }
    if (step.warning !== undefined) warnings.push(step.warning);
  }
  return { complete: true, warnings };
});

export type RoutineSeedRow = {
  routine: Routine;
  defaultKey: string | null;
  seededHash: string | null;
};

export type RefreshWork = {
  adopt: { routineId: string; defaultKey: string; seededHash: string }[];
  refresh: { routine: Routine; spec: DefaultRoutineSpec; body: string; hash: string }[];
};

type EligibleTarget = { spec: DefaultRoutineSpec; body: string; hash: string };

/** Defaults whose file on disk matches their newest released hash. */
function eligibleTargets(
  files: Pick<InstructionFiles, "read">,
  specs: readonly DefaultRoutineSpec[],
) {
  const byKey = new Map<string, EligibleTarget>();
  const byReleasedHash = new Map<string, EligibleTarget>();
  for (const spec of specs) {
    const body = files.read(spec.instructionFile);
    const hash = bodyHash(body);
    if (spec.released.at(-1) !== hash) continue;
    const target: EligibleTarget = { spec, body, hash };
    byKey.set(spec.key, target);
    for (const releasedHash of spec.released) byReleasedHash.set(releasedHash, target);
  }
  return { byKey, byReleasedHash };
}

/**
 * Decide which of a Captain's routines to adopt (untracked rows carrying the
 * current released body) and which to refresh (tracked unedited rows or
 * untracked rows on an earlier released body) when the on-disk file matches
 * its newest entry in `released`.
 */
export function planDefaultRefresh(
  files: Pick<InstructionFiles, "read">,
  rows: readonly RoutineSeedRow[],
  specs: readonly DefaultRoutineSpec[] = DEFAULT_ROUTINES,
): RefreshWork {
  const { byKey, byReleasedHash } = eligibleTargets(files, specs);
  const adopt: RefreshWork["adopt"] = [];
  const refresh: RefreshWork["refresh"] = [];
  for (const { routine, defaultKey, seededHash } of rows) {
    const currentHash = bodyHash(routine.instruction);
    if (defaultKey === null) {
      const matched = byReleasedHash.get(currentHash);
      if (matched === undefined) continue;
      if (currentHash === matched.hash) {
        adopt.push({
          routineId: routine.id,
          defaultKey: matched.spec.key,
          seededHash: matched.hash,
        });
      } else {
        refresh.push({ routine, spec: matched.spec, body: matched.body, hash: matched.hash });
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
