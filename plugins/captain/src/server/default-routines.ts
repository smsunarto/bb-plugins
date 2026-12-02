import { createHash } from "node:crypto";
import type { InstructionFiles } from "@bb-plugins/instructions";
import {
  ROUTINES_PER_CAPTAIN,
  type Routine,
  type RoutineFields,
  type RoutineView,
} from "../contract/routines.ts";
import { isMissing } from "./automations-client.ts";
import type { RoutineOwner } from "./routines.ts";
import type { Store } from "./store.ts";

/**
 * Built-in daily routines seeded once per Captain: created by `bb captain new`
 * and backfilled once for existing Captains. Each becomes an ordinary routine
 * the user can pause, edit, or remove; prompt bodies live under
 * `instructions/routines/`. A routine still carrying an earlier shipped body
 * (`shipped`) is moved to the current one; an edited routine is never touched.
 */
export type DefaultRoutineSpec = {
  /** Stable per-routine key for the per-(captain, spec) seeded notice. */
  readonly key: string;
  readonly name: string;
  readonly cron: string;
  /** Path relative to `instructions/` (without `.md`), read through `instructionFiles`. */
  readonly instructionFile: string;
  /**
   * Every body this default has shipped with, oldest first; the last is the
   * file on disk. A routine still carrying an earlier one was never edited, so
   * the refresh moves it to the current body. When you change the file, append
   * its new hash here (the default-routines test prints it) and keep the old ones.
   */
  readonly shipped: readonly ShippedBody[];
};

/** One shipped body of a default: the task that shipped it and `bodyHash` of the text. */
export type ShippedBody = { readonly version: string; readonly sha256: string };

/** Staggered by 30 minutes in the bb server's time zone so no two defaults land in one turn. */
export const DEFAULT_ROUTINES: readonly DefaultRoutineSpec[] = [
  {
    key: "backlog-grooming",
    name: "Backlog grooming",
    cron: "0 9 * * *",
    instructionFile: "routines/backlog-grooming",
    shipped: [
      {
        version: "BBP-128 seed",
        sha256: "f62c49b5aebac93960f548cdc4371a842d927e5c1966e2a9c8b30a0abe54de42",
      },
      {
        version: "BBP-128 hardening",
        sha256: "29110f8b1a61489b4e70372e3b061f01db8a2f0ba1f2885f4587a21718ae0a50",
      },
      {
        version: "BBP-143",
        sha256: "ebec11ff15fd6cfc578bf29bf325c54ff6f7130b6e3093b94221c70595159164",
      },
      {
        version: "BBP-145",
        sha256: "b6a62639f6f63287b24ab5654009a2426dd1072ec05520c4095a0ddcaa80e068",
      },
      {
        version: "BBP-172",
        sha256: "61e2a152a43d75ac2c3225631db2beef70bb04b86aaba6aba37a54bb57103246",
      },
      {
        version: "BBP-171",
        sha256: "a2f9ab964a9c8e4ecdf41826c87ff7af8fbbd122f1ba4bfa5408aa6e8c2f3e15",
      },
      {
        version: "BBP-228",
        sha256: "4e707d4540b6b904390e9c11bdf52783509f7beaab3a147f87fea3dcae23e4a4",
      },
    ],
  },
  {
    key: "drive-sweep",
    name: "Drive sweep",
    cron: "30 9 * * *",
    instructionFile: "routines/drive-sweep",
    shipped: [
      {
        version: "BBP-128 seed",
        sha256: "5f420ed0c5198d601edeb1e48908eca1c100b9bd1788c9673159f4ef938a8219",
      },
      {
        version: "BBP-128 hardening",
        sha256: "ddcee2b8663f7b77ec1f87614051ba44d225b0e558c680b20148789c34ca3faf",
      },
      {
        version: "BBP-145",
        sha256: "a73c0bc93abe55fa129e4433b5162415333dabe2d64a3eda99170f1c8961a143",
      },
    ],
  },
  {
    key: "rebase-crew-work",
    name: "Rebase crew work",
    cron: "0 10 * * *",
    instructionFile: "routines/rebase-crew-work",
    shipped: [
      {
        version: "BBP-138",
        sha256: "018fec2ac472e24d6f53972f8193cfc0614b092281fc2e6a80f49fd567cb5b17",
      },
      {
        version: "BBP-145",
        sha256: "6d7f0b8bc958910846fbd57125531e677280924dc1ebbf503591491c6529c519",
      },
      {
        version: "BBP-172",
        sha256: "a8172a2f2494ff809494be1afb4eeb2851e4935a81a95d1e0c48bed969d90b61",
      },
      {
        version: "BBP-171",
        sha256: "885cf09778de14e5db9eafdf0f762d6d24f4a76911f60983bc21019fb0c37ba7",
      },
    ],
  },
  {
    key: "stuck-crew-cleanup",
    name: "Stuck crew cleanup",
    cron: "30 10 * * *",
    instructionFile: "routines/stuck-crew-cleanup",
    shipped: [
      {
        version: "BBP-138",
        sha256: "7ba66959ed3b2a237c246815346a063c640fed00431a0ccd07bf0d5e0b8eef49",
      },
      {
        version: "BBP-145",
        sha256: "8b8d535b0cdb17ec2ee5584ab560aecd8728eb27d1089fb5fab8311a99e408be",
      },
      {
        version: "BBP-171",
        sha256: "8b03f359c3060f1f7dc0d5206b0520b3ee6393b499a604a59497f3e4c9cbac83",
      },
      {
        version: "BBP-191",
        sha256: "db9e72230646486f8160b48447b6244504242108414dfee94dc5cef840a796bb",
      },
    ],
  },
];

export type SeedResult = {
  /** False only when a transient error prevented seeding, so maintenance retries. */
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
  getThread: (threadId: string) => Promise<{ deletedAt?: unknown; archivedAt: number | null }>;
  createRoutine: (captain: RoutineOwner, fields: RoutineFields) => Promise<RoutineView>;
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Built-in routines not yet marked seeded for this Captain. */
export function unseededSpecs(
  store: Pick<Store, "defaultRoutineSeeded">,
  captainId: string,
): DefaultRoutineSpec[] {
  return DEFAULT_ROUTINES.filter((spec) => !store.defaultRoutineSeeded(captainId, spec.key));
}

function hasRoutineNamed(routines: readonly Pick<Routine, "name">[], name: string): boolean {
  const wanted = name.toLowerCase();
  return routines.some((routine) => routine.name.toLowerCase() === wanted);
}

function capWarning(captainName: string, routineName: string): string {
  return `default routine ${JSON.stringify(routineName)} not added to ${captainName}: already at the ${ROUTINES_PER_CAPTAIN}-routine limit`;
}

function markAllSeeded(deps: SeedDeps, captainId: string): void {
  const at = deps.now();
  for (const spec of DEFAULT_ROUTINES) deps.store.markDefaultRoutineSeeded(captainId, spec.key, at);
}

/**
 * Read the Captain thread to decide whether its defaults should be seeded or
 * updated now (`purpose` names which in the retry warning).
 * Deleted threads are marked seeded so later passes skip them quietly;
 * archived threads are recorded in `archived` and skipped without failing maintenance.
 */
export async function checkTarget(
  deps: SeedDeps,
  captain: RoutineOwner,
  purpose: "seeded" | "updated" = "seeded",
): Promise<{ state: "ready" | "skip" } | { state: "retry"; warning: string }> {
  if (!deps.isLiveInStore(captain.threadId)) return { state: "skip" };
  try {
    const thread = await deps.getThread(captain.threadId);
    if (deps.isDisposed()) return { state: "retry", warning: "" };
    if (thread.deletedAt != null) {
      markAllSeeded(deps, captain.threadId);
      return { state: "skip" };
    }
    if (thread.archivedAt !== null) {
      deps.markArchived(captain.threadId);
      return { state: "skip" };
    }
    return { state: "ready" };
  } catch (error) {
    if (deps.isDisposed()) return { state: "retry", warning: "" };
    if (isMissing(error)) {
      markAllSeeded(deps, captain.threadId);
      return { state: "skip" };
    }
    return {
      state: "retry",
      warning: `default routines of ${captain.name} not ${purpose} yet: ${errorMessage(error)}`,
    };
  }
}

type StepOutcome =
  | { outcome: "done"; warning?: string }
  | { outcome: "stop" }
  | { outcome: "retry"; warning: string };

/**
 * Seed one built-in routine for a live Captain and mark it seeded as soon as
 * it is created or skipped (by existing name or the 20-routine cap).
 */
async function seedOne(
  deps: SeedDeps,
  captain: RoutineOwner,
  spec: DefaultRoutineSpec,
): Promise<StepOutcome> {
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
    await deps.createRoutine(captain, {
      name: spec.name,
      instruction,
      schedule: { cron: spec.cron, timezone: deps.timezone },
    });
    if (!deps.isDisposed()) {
      deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    }
    return { outcome: "done" };
  } catch (error) {
    return classifyFailure(deps, captain, spec, error);
  }
}

function classifyFailure(
  deps: SeedDeps,
  captain: RoutineOwner,
  spec: DefaultRoutineSpec,
  error: unknown,
): StepOutcome {
  if (deps.isDisposed()) return { outcome: "retry", warning: "" };
  const existing = deps.store.routinesOf(captain.threadId);
  if (hasRoutineNamed(existing, spec.name)) {
    deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    return { outcome: "done" };
  }
  if (!deps.isLiveInStore(captain.threadId)) return { outcome: "stop" };
  if (existing.length >= ROUTINES_PER_CAPTAIN) {
    deps.store.markDefaultRoutineSeeded(captain.threadId, spec.key, deps.now());
    return { outcome: "done", warning: capWarning(captain.name, spec.name) };
  }
  return {
    outcome: "retry",
    warning: `default routine ${JSON.stringify(spec.name)} not added to ${captain.name}: ${errorMessage(error)}`,
  };
}

async function seedPendingSpecs(
  deps: SeedDeps,
  captain: RoutineOwner,
  pending: readonly DefaultRoutineSpec[],
): Promise<SeedResult> {
  const warnings: string[] = [];
  for (const spec of pending) {
    if (deps.isDisposed()) return { complete: false, warnings };
    const step = await seedOne(deps, captain, spec);
    if (step.outcome === "stop") return { complete: true, warnings };
    if (step.outcome === "retry") {
      if (step.warning !== "") warnings.push(step.warning);
      return { complete: false, warnings };
    }
    if (step.warning !== undefined) warnings.push(step.warning);
  }
  return { complete: true, warnings };
}

/**
 * Seed any unseeded built-in daily routines for one Captain (caller holds the
 * per-Captain seed lock). Each default is marked seeded as soon as it is
 * created or skipped, so a removed default never returns even after a partial
 * failure on another default.
 */
export async function seedCaptainDefaults(
  deps: SeedDeps,
  captain: RoutineOwner,
): Promise<SeedResult> {
  if (deps.isDisposed()) return { complete: false, warnings: [] };
  const pending = unseededSpecs(deps.store, captain.threadId);
  if (pending.length === 0) return { complete: true, warnings: [] };
  const target = await checkTarget(deps, captain);
  if (target.state === "skip") return { complete: true, warnings: [] };
  if (target.state === "retry") {
    return {
      complete: false,
      warnings: target.warning === "" ? [] : [target.warning],
    };
  }
  return seedPendingSpecs(deps, captain, pending);
}

/**
 * The hash `shipped` records: sha256 of the body as a routine stores it,
 * trimmed as `instructionFiles.read` and the routine schema both trim. Any
 * other byte difference is an edit.
 */
export function bodyHash(body: string): string {
  return createHash("sha256").update(body.trim()).digest("hex");
}

/** A default the refresh can move routines to, with the hashes of its earlier bodies. */
export type RefreshTarget = {
  spec: DefaultRoutineSpec;
  body: string;
  current: string;
  earlier: ReadonlyMap<string, string>;
};

/**
 * The defaults whose file on disk is their newest recorded body. A file
 * edited in place (Plugin prompts) or changed without a record is left out,
 * so no routine is moved to a body the next release would not recognise.
 */
export function refreshTargets(files: Pick<InstructionFiles, "read">): RefreshTarget[] {
  return DEFAULT_ROUTINES.flatMap((spec) => {
    const body = files.read(spec.instructionFile);
    const current = bodyHash(body);
    if (spec.shipped.at(-1)?.sha256 !== current) return [];
    const earlier = new Map(spec.shipped.slice(0, -1).map((old) => [old.sha256, old.version]));
    return [{ spec, body, current, earlier }];
  });
}

/** The newer default body for a routine still carrying an earlier shipped one. */
export type StaleDefault = { spec: DefaultRoutineSpec; from: string; body: string };

/**
 * Whether this routine instruction is an earlier shipped body of a default,
 * matched by exact hash, never by name. Null for a current, edited or custom one.
 */
export function staleDefault(
  instruction: string,
  targets: readonly RefreshTarget[],
): StaleDefault | null {
  const hash = bodyHash(instruction);
  if (targets.some((target) => target.current === hash)) return null;
  for (const target of targets) {
    const from = target.earlier.get(hash);
    if (from !== undefined) return { spec: target.spec, from, body: target.body };
  }
  return null;
}
