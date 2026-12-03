import { cliCommand } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { scheduleSpent } from "../../contract/routines.ts";
import { CAPTAINS_TAG } from "../../contract/rpc.ts";
import { markPersonFacing } from "../audience.ts";
import { createAutomationsClient, isMissing } from "../automations-client.ts";
import { refuseCrew } from "../caller.ts";
import {
  captainProjectName,
  captainSlug,
  ensureCaptainProject,
  syncCaptainFolders,
} from "../captain-project.ts";
import { refreshIcon } from "../icon.ts";
import { guard, Refusal, render, type Item } from "../output.ts";
import { setPushLevel } from "../push.ts";
import { NOTICE, type CaptainRow, type MigrationRoutine, type MigrationRow } from "../store.ts";
import { ensureStorageRoot, JSON_OPTION, type CommandDeps } from "./deps.ts";
import { createDriveFiles, spawnCaptain } from "./new.ts";

/*
 * `bb captain migrate` moves a Captain from the shared "Captains" project
 * into its own, in one fenced run:
 *
 *   claim → preconditions → fence → build → copy Drive → copy routines →
 *   recheck → commit → hand-off
 *
 * Before the commit the old Captain stays fully live, and any failure rolls
 * the run back, so a rerun starts clean. The commit rewrites every row in one
 * transaction. After it, each hand-off step is retried in the run; one that
 * still fails leaves the claim `committed` naming it, and a rerun repeats only
 * the hand-off, whose steps are each safe to repeat.
 */

/** This server's runs, by claim token: a claim whose token is not here belongs to a run that stopped. */
const RUNNING = new Set<string>();
const BOOT = randomUUID().slice(0, 8);
let runSerial = 0;

const CREW_PAGE = 200;
const COPY_CONCURRENCY = 16;
/**
 * bb's spawn always carries a first message. Migrate deletes it from the
 * queue at once and sends the prompt itself at hand-off; should bb refuse
 * that delete, the message stays held this long, never on a near clock.
 */
const FIRST_MESSAGE_HOLD_MS = 365 * 24 * 60 * 60_000;

/** How often a hand-off step is tried, and the wait between tries. Tests shorten the wait. */
export const MIGRATE_RETRY = { attempts: 4, delayMs: 2_000 };

export function migrateCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Recreate a Captain in its own bb project with its Drive, tasks, asks, routines and crew, then archive the old thread",
    options: {
      captain: {
        type: "string",
        required: true,
        placeholder: "thread-id-or-name",
        description: "The Captain to migrate; rerun with the same value to finish a hand-off",
      },
      "dry-run": {
        type: "boolean",
        description: "Print what would move and change nothing",
      },
      json: JSON_OPTION,
    },
    run(input, ctx) {
      const json = input.options.json;
      return guard("captain migrate", json, async () => {
        // Crew would move the Captain that directs them.
        await refuseCrew(deps, ctx, "migrate a Captain");
        const old = resolveOld(deps, input.options.captain);
        const claim = deps.store.migration(old.threadId);
        if (claim?.state === "done") {
          return render(
            [{ id: old.threadId, ok: true, state: "migrated", detail: `to ${claim.newId ?? "?"}` }],
            json,
          );
        }
        if (claim === null && old.ownProject) {
          throw new Refusal([
            {
              reason: `the ${old.name} Captain already lives in its own project`,
              fix: "nothing to migrate",
            },
          ]);
        }
        if (claim === null && old.archivedAt !== null) {
          throw new Refusal([
            { reason: `the ${old.name} Captain is archived`, fix: "migrate a live Captain" },
          ]);
        }
        const storageRoot = await ensureStorageRoot(deps);
        const { primaryHostId } = await deps.bb.sdk.system.config();
        if (storageRoot === null || primaryHostId === null) {
          throw new Refusal([
            { reason: "the bb server's machine has no thread storage yet", fix: "bb host list" },
          ]);
        }
        const context: Context = { old, storageRoot, hostId: primaryHostId, notes: [] };
        if (input.options["dry-run"] === true) {
          return render(await dryRun(deps, context, claim), json);
        }
        const items = await migrate(deps, context);
        return render(items, json, context.notes);
      });
    },
  });
}

type Context = {
  old: CaptainRow;
  storageRoot: string;
  hostId: string;
  /** Lines printed after the items: warnings and notes. */
  notes: string[];
};

/** The old Captain by thread id or name; the new Captain's id or name finds the one it replaces. */
function resolveOld(deps: CommandDeps, address: string): CaptainRow {
  const wanted = address.trim();
  const live = deps.registry.get(wanted) ?? deps.registry.byName(wanted);
  const id = live?.threadId ?? wanted;
  const making = deps.store.migrationTo(id);
  const row = deps.store.captain(making?.oldId ?? id);
  if (row === null) {
    throw new Refusal([
      { reason: `no Captain is ${JSON.stringify(wanted)}`, fix: "bb captain status --all" },
    ]);
  }
  return row;
}

/** Take the claim, or a stopped run's, then run or finish the migration. */
async function migrate(deps: CommandDeps, context: Context): Promise<Item[]> {
  const { old } = context;
  runSerial += 1;
  const token = `${BOOT}:${runSerial}`;
  RUNNING.add(token);
  try {
    const held = deps.store.migration(old.threadId);
    if (held !== null) {
      if (
        RUNNING.has(held.token) ||
        !deps.store.takeOverMigration(old.threadId, held.token, token)
      ) {
        throw busyRefusal(old);
      }
      if (held.state === "committed") return await handOff(deps, context, { ...held, token });
      // A run that stopped before its commit: undo what it left, then start clean.
      const undo = await rollback(deps, context, { ...held, token });
      if (!undo.complete) return undo.items;
      context.notes.push(
        ...undo.items.map((item) => `note: undone from an earlier run: ${item.detail ?? item.id}`),
      );
    }
    if (!deps.store.claimMigration(old.threadId, token, deps.now())) throw busyRefusal(old);
    return await fencedRun(deps, context, token);
  } finally {
    RUNNING.delete(token);
  }
}

const busyRefusal = (old: CaptainRow) =>
  new Refusal([
    {
      reason: `another bb captain migrate of the ${old.name} Captain is running`,
      fix: "wait for it to finish",
    },
  ]);

/** Steps 2 to 7 under the claim; any failure rolls back and leaves the old Captain as it was. */
async function fencedRun(deps: CommandDeps, context: Context, token: string): Promise<Item[]> {
  const { old } = context;
  let step = "preconditions";
  try {
    const snapshot = await preconditions(deps, old);
    step = "fence";
    await fence(deps, old);
    step = "build";
    const built = await build(deps, context);
    step = "drive";
    const copied = await copyDrive(deps, context, built.newId);
    step = "routines";
    await copyRoutines(deps, context, built.projectId);
    step = "recheck";
    await recheck(deps, context, snapshot, copied);
    step = "commit";
    commit(deps, context, token, built);
  } catch (error) {
    const after = deps.store.migration(old.threadId);
    if (after?.state === "committed") return handOff(deps, context, after);
    const undo = await rollback(deps, context, after);
    // A busy Captain is refused as such: nothing was made, so nothing is reported undone.
    if (error instanceof Refusal && step === "preconditions" && undo.complete) throw error;
    const reason = (error as Error).message;
    return [
      {
        id: old.threadId,
        ok: false,
        state: "rolled-back",
        detail: `stopped at ${step}: ${reason}`,
        blockers: [
          {
            reason: `${step}: ${reason}`,
            fix: undo.complete
              ? `fix the cause, then rerun bb captain migrate --captain ${old.threadId}`
              : "see the rollback lines below",
          },
        ],
      },
      ...undo.items,
    ];
  }
  const claim = deps.store.migration(old.threadId);
  if (claim === null) throw new Error(`the migration claim on ${old.threadId} is gone`);
  return handOff(deps, context, claim);
}

type ThreadState = { id: string; status?: string; statusChangedAt?: number | null };
type Snapshot = { statusChangedAt: number | null };

/** Step 2: the old Captain idle with no crew turn running. Returns what `recheck` compares. */
async function preconditions(deps: CommandDeps, old: CaptainRow): Promise<Snapshot> {
  const busy = await busyThreads(deps, old.threadId, await liveChildren(deps, old.threadId));
  if (busy.length > 0) {
    throw new Refusal([
      {
        reason: `a turn is running in ${busy.join(", ")}`,
        fix: "wait until the Captain and its crew are idle, then rerun from a terminal or another thread",
      },
    ]);
  }
  const thread = (await deps.bb.sdk.threads.get({ threadId: old.threadId })) as ThreadState;
  return { statusChangedAt: thread.statusChangedAt ?? null };
}

/**
 * Step 3: turn every old routine automation off, recording first whether it
 * was on, so nothing wakes the old Captain while its Drive is copied.
 */
async function fence(deps: CommandDeps, old: CaptainRow) {
  const automations = createAutomationsClient(deps.bb);
  for (const routine of deps.store.routinesOf(old.threadId)) {
    if (routine.automationId === null) continue;
    const target = { projectId: old.homeProjectId, automationId: routine.automationId };
    const status = await automations
      .get(target)
      .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
    // Gone: routine maintenance makes it again in the new project after the commit.
    if (status === null) continue;
    deps.store.fenceRoutine(old.threadId, {
      routineId: routine.id,
      oldAutomationId: routine.automationId,
      wasEnabled: status.enabled,
    });
    if (status.enabled && (await automations.pause(target)).enabled) {
      throw new Error(`routine ${routine.name} did not pause`);
    }
  }
}

/** Step 4: the project and the thread, each recorded on the claim as soon as it exists. */
async function build(
  deps: CommandDeps,
  { old, hostId, notes }: Context,
): Promise<{ projectId: string; newId: string }> {
  const made = await ensureCaptainProject(deps, {
    name: old.name,
    hostId,
    onPath: (projectPath) => deps.store.markMigration(old.threadId, { projectPath }),
  });
  deps.store.markMigration(old.threadId, { projectId: made.projectId });
  const prompt = deps.files.read("migrated", { name: old.name, oldId: old.threadId });
  const newId = await spawnCaptain(
    deps,
    { name: old.name, hostId, prompt },
    made.projectId,
    FIRST_MESSAGE_HOLD_MS,
  );
  deps.store.markMigration(old.threadId, { newId });
  const kept = await unscheduleFirstMessage(deps, old.threadId, newId);
  if (kept !== null) notes.push(`note: ${kept}`);
  return { projectId: made.projectId, newId };
}

/** The settings bb queued the first message with; a send to a thread that never ran needs its model. */
type FirstMessage = {
  model: string;
  reasoningLevel?: string;
  permissionMode?: string;
  serviceTier?: string;
};

/**
 * Drop the spawn's held first message, keeping its settings on the claim;
 * hand-off sends the prompt with them. Returns a note when bb keeps the row.
 */
async function unscheduleFirstMessage(
  deps: CommandDeps,
  oldId: string,
  threadId: string,
): Promise<string | null> {
  try {
    const rows = await deps.bb.sdk.threads.queuedMessages.list({ threadId });
    for (const row of rows.filter((entry) => entry.waitingOn?.kind === "time")) {
      const settings: FirstMessage = {
        model: row.model,
        reasoningLevel: row.reasoningLevel,
        permissionMode: row.permissionMode,
        serviceTier: row.serviceTier,
      };
      deps.store.markMigration(oldId, { firstMessage: JSON.stringify(settings) });
      await deps.bb.sdk.threads.queuedMessages.delete({ threadId, queuedMessageId: row.id });
    }
    return null;
  } catch (error) {
    return `the new Captain's first message stays held for a year until the hand-off sends it: ${(error as Error).message}`;
  }
}

/** Each Drive entry by relative path: a file as `size:mtime`, a link as `link:<target>`. */
type Manifest = Map<string, string>;

/** Run `work` on each item, at most `limit` at once. */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const item = items[next] as T;
      next += 1;
      await work(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * Walk a Drive with async I/O, so the server keeps answering; with `to`,
 * copy each entry there as it goes. At most `COPY_CONCURRENCY` folders, and
 * that many files in each, at once.
 */
async function walkDrive(from: string, to?: string): Promise<Manifest> {
  const manifest: Manifest = new Map();
  const isDir = await lstat(from).then(
    (stats) => stats.isDirectory(),
    () => false,
  );
  if (!isDir) return manifest;
  let level = [""];
  while (level.length > 0) {
    const next: string[] = [];
    await eachLimited(level, COPY_CONCURRENCY, async (dir) => {
      if (to !== undefined) await mkdir(join(to, dir), { recursive: true });
      const entries = await readdir(join(from, dir), { withFileTypes: true });
      await eachLimited(entries, COPY_CONCURRENCY, async (entry) => {
        const rel = join(dir, entry.name);
        if (entry.isDirectory()) {
          next.push(rel);
        } else if (entry.isSymbolicLink()) {
          const target = await readlink(join(from, rel));
          if (to !== undefined) await symlink(target, join(to, rel));
          manifest.set(rel, `link:${target}`);
        } else if (entry.isFile()) {
          const stats = await lstat(join(from, rel));
          if (to !== undefined) await copyFile(join(from, rel), join(to, rel));
          manifest.set(rel, `${stats.size}:${stats.mtimeMs}`);
        }
      });
    });
    level = next;
  }
  return manifest;
}

/** Step 5: copy the old Drive into the new thread's empty storage. Returns what was copied. */
async function copyDrive(
  deps: CommandDeps,
  { old, storageRoot, notes }: Context,
  newId: string,
): Promise<Manifest> {
  const newDrive = join(storageRoot, newId);
  const present = await readdir(newDrive).catch(() => []);
  if (present.length > 0) throw new Error(`the new thread's storage ${newDrive} is not empty`);
  const copied = await walkDrive(join(storageRoot, old.threadId), newDrive);
  notes.push(...createDriveFiles(deps, newDrive).map((warning) => `warning: ${warning}`));
  return copied;
}

/**
 * Step 6: copy each fenced routine into the new project, disabled, from its
 * definition as it is now. A spent one-shot keeps its routine with no trigger:
 * Automations refuses a trigger in the past.
 */
async function copyRoutines(deps: CommandDeps, { old, notes }: Context, projectId: string) {
  const automations = createAutomationsClient(deps.bb);
  for (const fenced of deps.store.migrationRoutines(old.threadId)) {
    const routine = deps.store.routine(fenced.routineId);
    if (routine === null) continue;
    if (scheduleSpent(routine.schedule, deps.now())) {
      notes.push(`note: routine ${routine.name} is a spent one-shot: kept with no trigger`);
      continue;
    }
    const made = await automations.create(projectId, old.name, routine, false);
    deps.store.setRoutineCopy(old.threadId, routine.id, made.id);
  }
}

/** Before the commit: nothing woke the old Captain or wrote its Drive while it was copied. */
async function recheck(deps: CommandDeps, context: Context, before: Snapshot, copied: Manifest) {
  const { old, storageRoot } = context;
  const after = await preconditions(deps, old);
  if (after.statusChangedAt !== before.statusChangedAt) {
    throw new Error(`${old.threadId} ran a turn during the copy`);
  }
  const now = await walkDrive(join(storageRoot, old.threadId));
  const changed =
    now.size !== copied.size || [...now].some(([path, stamp]) => copied.get(path) !== stamp);
  if (changed) throw new Error("the old Drive changed during the copy");
}

/** Step 7: every row in one transaction; the registry follows. */
function commit(
  deps: CommandDeps,
  { old }: Context,
  token: string,
  { projectId, newId }: { projectId: string; newId: string },
) {
  deps.store.commitMigration({
    oldId: old.threadId,
    token,
    newId,
    projectId,
    oldProjectId: old.homeProjectId,
    at: deps.now(),
  });
}

/** The in-memory registry after the commit: the old Captain archived, the new one live. Safe to repeat. */
async function syncRegistry(deps: CommandDeps, { old }: Context, newId: string) {
  if (deps.registry.get(old.threadId) !== null) deps.registry.archive(old.threadId, deps.now());
  deps.registry.setSuccessor(old.threadId, newId);
  const row = deps.store.captain(newId);
  if (row === null) throw new Error(`the commit left no Captain ${newId}`);
  const { archivedAt: _archived, migratedTo: _migrated, ...captain } = row;
  deps.registry.put(captain);
  // The new Captain was started with its name as its title.
  deps.store.markNoticeSent(NOTICE.titleSuffix(newId), deps.now());
  deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
}

type Report = {
  undone: (id: string, detail: string) => void;
  left: (id: string, detail: string, fix: string) => void;
};

/**
 * Undo a run that stopped before its commit: its routine copies, its project
 * with the thread in it, then the old automations that were on. Releases the
 * claim only once every one of those is confirmed on again; otherwise the
 * claim stays `rollback-failed` with its fence, so a rerun retries it.
 */
async function rollback(
  deps: CommandDeps,
  { old, storageRoot }: Context,
  claim: MigrationRow | null,
): Promise<{ complete: boolean; items: Item[] }> {
  if (claim === null) return { complete: true, items: [] };
  if (claim.state === "committed" || claim.state === "done") {
    // Every row already names the new Captain: undoing its project now would orphan them.
    return { complete: false, items: [] };
  }
  const items: Item[] = [];
  const report: Report = {
    undone: (id, detail) => items.push({ id, ok: true, state: "undone", detail }),
    left: (id, detail, fix) =>
      items.push({ id, ok: false, state: "left", detail, blockers: [{ reason: detail, fix }] }),
  };
  const fenced = deps.store.migrationRoutines(old.threadId);
  await deleteCopies(deps, claim, fenced, report);
  if ((await removeProject(deps, old, claim, report)) && claim.newId !== null) {
    // bb deleted the thread but leaves its storage: the Drive copy is this run's to remove.
    const copy = join(storageRoot, claim.newId);
    await rm(copy, { recursive: true, force: true }).then(
      () => report.undone(claim.newId as string, `removed the Drive copy ${copy}`),
      (error: unknown) =>
        report.left(
          claim.newId as string,
          `Drive copy ${copy} not removed: ${(error as Error).message}`,
          `rm -r ${copy}`,
        ),
    );
  }
  let complete = true;
  for (const routine of fenced.filter((each) => each.wasEnabled)) {
    if (cameDue(deps, routine)) {
      report.undone(routine.oldAutomationId, dueNote(deps, routine));
      continue;
    }
    try {
      await resumeChecked(deps, old.homeProjectId, routine.oldAutomationId);
      report.undone(routine.oldAutomationId, `turned routine ${routine.routineId} back on`);
    } catch (error) {
      complete = false;
      report.left(
        routine.oldAutomationId,
        `routine ${routine.routineId} is still off: ${(error as Error).message}`,
        `rerun bb captain migrate --captain ${old.threadId}`,
      );
    }
  }
  if (complete) deps.store.releaseMigration(old.threadId);
  else deps.store.markMigration(old.threadId, { state: "rollback-failed" });
  return { complete, items };
}

/** The routine copies the run made in its own project. */
async function deleteCopies(
  deps: CommandDeps,
  claim: MigrationRow,
  fenced: readonly MigrationRoutine[],
  report: Report,
) {
  const automations = createAutomationsClient(deps.bb);
  for (const routine of fenced) {
    if (routine.newAutomationId === null || claim.projectId === null) continue;
    const target = { projectId: claim.projectId, automationId: routine.newAutomationId };
    try {
      await automations.delete(target).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      report.undone(routine.newAutomationId, `deleted the copy of routine ${routine.routineId}`);
    } catch (error) {
      report.left(
        routine.newAutomationId,
        `routine copy not deleted: ${(error as Error).message}`,
        "bb automation list",
      );
    }
  }
}

/**
 * The run's own project goes, with its thread; one bb will not delete is
 * renamed as abandoned. True when bb deleted it.
 */
async function removeProject(
  deps: CommandDeps,
  old: CaptainRow,
  claim: MigrationRow,
  report: Report,
): Promise<boolean> {
  if (claim.projectId === null) {
    // Stopped between choosing the folder and recording the project: never guess which to delete.
    if (claim.projectPath !== null) {
      report.undone(
        claim.projectPath,
        `no project was recorded; if bb project list shows one at ${claim.projectPath}, delete it`,
      );
    }
    return false;
  }
  try {
    await deps.bb.sdk.projects.delete({ projectId: claim.projectId }).catch((error: unknown) => {
      if ((error as { status?: number }).status !== 404) throw error;
    });
    report.undone(
      claim.projectId,
      `removed project ${claim.projectId} and its thread ${claim.newId ?? "(none)"}`,
    );
    return true;
  } catch (error) {
    const reason = (error as Error).message;
    try {
      if (claim.newId !== null) await deps.bb.sdk.threads.archive({ threadId: claim.newId });
      await deps.bb.sdk.projects.update({
        projectId: claim.projectId,
        name: `${captainProjectName(old.name)} (abandoned migration)`,
      });
      report.undone(
        claim.projectId,
        `project ${claim.projectId} not removed (${reason}); archived its thread and named it abandoned`,
      );
    } catch (markError) {
      report.left(
        claim.projectId,
        `project ${claim.projectId} not removed (${reason}) or marked: ${(markError as Error).message}`,
        `bb project delete ${claim.projectId}`,
      );
    }
    return false;
  }
}

/** Resume an automation and confirm Automations reports it on. */
async function resumeChecked(deps: CommandDeps, projectId: string, automationId: string) {
  const automations = createAutomationsClient(deps.bb);
  const target = { projectId, automationId };
  await automations.resume(target);
  if (!(await automations.get(target)).enabled) throw new Error(`${automationId} is not on`);
}

async function retried(work: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await work();
      return;
    } catch (error) {
      if (attempt >= MIGRATE_RETRY.attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, MIGRATE_RETRY.delayMs));
    }
  }
}

/**
 * Step 8, after the commit. Each step is safe to repeat and is retried in the
 * run; one that still fails is recorded on the claim, and a rerun starts the
 * hand-off again from the top.
 */
async function handOff(deps: CommandDeps, context: Context, claim: MigrationRow): Promise<Item[]> {
  const { old } = context;
  const { newId, projectId } = claim;
  if (newId === null || projectId === null) {
    throw new Error(`the migration claim on ${old.threadId} names no successor`);
  }
  const routines = deps.store.migrationRoutines(old.threadId);
  const crew: Item[] = [];
  const steps: [string, () => Promise<void>][] = [
    ["registry", () => syncRegistry(deps, context, newId)],
    ["routines-on", () => routinesOn(deps, context, projectId, routines)],
    ["old-routines", () => deleteOldRoutines(deps, context, routines)],
    ["crew", () => reparentCrew(deps, old.threadId, newId, crew)],
    ["setup", () => setUp(deps, context, newId)],
    ["first-message", () => sendFirstMessage(deps, context, newId)],
    ["archive-old", () => archiveOld(deps, old.threadId)],
  ];
  for (const [step, work] of steps) {
    try {
      await retried(work);
    } catch (error) {
      const reason = (error as Error).message;
      deps.store.markMigration(old.threadId, { failedStep: step, lastError: reason });
      return [
        ...crew,
        {
          id: newId,
          ok: false,
          state: "hand-off-failed",
          detail: `committed; hand-off stopped at ${step}: ${reason}`,
          blockers: [
            {
              reason: `${step}: ${reason}`,
              fix: `rerun bb captain migrate --captain ${old.threadId} to repeat the hand-off`,
            },
          ],
        },
      ];
    }
  }
  deps.store.markMigration(old.threadId, {
    state: "done",
    finishedAt: deps.now(),
    failedStep: null,
    lastError: null,
  });
  return [
    ...crew,
    {
      id: newId,
      ok: true,
      state: "migrated",
      detail: `${old.name}  from ${old.threadId}  project ${projectId}`,
      data: { oldThreadId: old.threadId, projectId, routines: routines.length },
    },
  ];
}

/** The copies of the routines that were on, each confirmed on. */
async function routinesOn(
  deps: CommandDeps,
  { old, notes }: Context,
  projectId: string,
  routines: readonly MigrationRoutine[],
) {
  const automations = createAutomationsClient(deps.bb);
  for (const routine of routines) {
    if (!routine.wasEnabled || routine.newAutomationId === null) continue;
    if (cameDue(deps, routine)) {
      // Automations refuses to resume a one-shot whose time has passed: keep the routine, drop the copy.
      await automations
        .delete({ projectId, automationId: routine.newAutomationId })
        .catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
      deps.store.updateRoutine(routine.routineId, { automationId: null }, deps.now());
      deps.store.setRoutineCopy(old.threadId, routine.routineId, null);
      notes.push(`note: ${dueNote(deps, routine)}`);
      continue;
    }
    await resumeChecked(deps, projectId, routine.newAutomationId);
  }
}

/** A fenced one-shot whose time passed while it was off: it did not fire, and cannot be turned back on. */
function cameDue(deps: CommandDeps, routine: Pick<MigrationRoutine, "routineId">): boolean {
  const current = deps.store.routine(routine.routineId);
  return current !== null && scheduleSpent(current.schedule, deps.now());
}

const dueNote = (deps: CommandDeps, routine: Pick<MigrationRoutine, "routineId">) =>
  `routine ${deps.store.routine(routine.routineId)?.name ?? routine.routineId} came due during the migration and did not fire; it is kept with no trigger`;

/** Each old automation deleted, but only while it is still exactly Captain's. */
async function deleteOldRoutines(
  deps: CommandDeps,
  { old, notes }: Context,
  routines: readonly MigrationRoutine[],
) {
  const automations = createAutomationsClient(deps.bb);
  for (const routine of routines) {
    const target = { projectId: old.homeProjectId, automationId: routine.oldAutomationId };
    const owned = await automations
      .ownedBy(target, routine.routineId)
      .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
    if (owned === true) {
      await automations.delete(target).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
    } else if (owned === false) {
      const note = `note: automation ${routine.oldAutomationId} was changed outside Captain; left in place`;
      if (!notes.includes(note)) notes.push(note);
    }
    deps.store.removeCleanup(`delete:${routine.oldAutomationId}`);
  }
}

/** Folders, push level, GenUI mark and icon, as `new` sets them. Warnings only. */
async function setUp(deps: CommandDeps, context: Context, newId: string) {
  const { old, storageRoot, hostId, notes } = context;
  const captain = deps.registry.get(newId);
  if (captain === null) throw new Error(`${newId} is not a live Captain`);
  const driveDir = join(storageRoot, newId);
  const warnings = [
    ...createDriveFiles(deps, driveDir),
    ...(await syncCaptainFolders(deps, captain, { hostId, driveDir })),
  ];
  for (const warning of [
    await setPushLevel(deps.bb, newId),
    await markPersonFacing(deps.bb, newId),
  ]) {
    if (warning !== null) warnings.push(warning);
  }
  refreshIcon(deps, newId);
  refreshIcon(deps, old.threadId);
  for (const warning of warnings) {
    if (!notes.includes(`warning: ${warning}`)) notes.push(`warning: ${warning}`);
  }
}

/**
 * The new Captain's first turn, once: the held row when bb kept it, else the
 * prompt sent now. The claim records it, so a repeat sends nothing.
 */
async function sendFirstMessage(deps: CommandDeps, { old }: Context, newId: string) {
  if (deps.store.migration(old.threadId)?.firstMessageSentAt != null) return;
  // A send whose answer was lost: the thread left `pending`, so it has its first turn.
  const thread = (await deps.bb.sdk.threads.get({ threadId: newId })) as ThreadState;
  if (thread.status !== undefined && thread.status !== "pending") {
    deps.store.markMigration(old.threadId, { firstMessageSentAt: deps.now() });
    return;
  }
  const held = (await deps.bb.sdk.threads.queuedMessages.list({ threadId: newId })).filter(
    (row) => row.waitingOn?.kind === "time",
  );
  for (const row of held) {
    await deps.bb.sdk.threads.queuedMessages.send({
      threadId: newId,
      queuedMessageId: row.id,
      mode: "auto",
    });
  }
  if (held.length === 0) {
    const text = deps.files.read("migrated", { name: old.name, oldId: old.threadId });
    const saved = deps.store.migration(old.threadId)?.firstMessage ?? null;
    const settings = saved === null ? {} : (JSON.parse(saved) as FirstMessage);
    await deps.bb.sdk.threads.send({
      threadId: newId,
      input: [{ type: "text", text, mentions: [] }],
      mode: "auto",
      ...(settings as object),
    });
  }
  deps.store.markMigration(old.threadId, { firstMessageSentAt: deps.now() });
}

/** bb's archive takes live children with it, so crew are moved first. */
async function archiveOld(deps: CommandDeps, threadId: string) {
  const thread = await deps.bb.sdk.threads.get({ threadId });
  if (thread.archivedAt === null) await deps.bb.sdk.threads.archive({ threadId });
}

async function liveChildren(deps: CommandDeps, parentThreadId: string): Promise<ThreadState[]> {
  const found: ThreadState[] = [];
  for (let offset = 0; ; offset += CREW_PAGE) {
    const page = await deps.bb.sdk.threads.list({
      parentThreadId,
      archived: false,
      includeHidden: true,
      limit: CREW_PAGE,
      offset,
    });
    found.push(...(page as ThreadState[]));
    if (page.length < CREW_PAGE) return found;
  }
}

/** Point a crew thread's `pluginMetadata.crew` stamp at the new Captain; other threads are left alone. */
async function restamp(deps: CommandDeps, threadId: string, oldId: string, newId: string) {
  const meta = await deps.bb.sdk.threads.getPluginMetadata({ threadId });
  const crew = meta["crew"];
  if (typeof crew !== "object" || crew === null || Array.isArray(crew)) return;
  if ((crew as Record<string, unknown>)["captainId"] !== oldId) return;
  await deps.bb.sdk.threads.updatePluginMetadata({
    threadId,
    set: { crew: { ...(crew as Record<string, unknown>), captainId: newId } },
  });
}

/** Restamp and re-parent every live child of the old thread until none is left; throws naming any that would not move. */
async function reparentCrew(deps: CommandDeps, oldId: string, newId: string, moved: Item[]) {
  const failed = new Map<string, string>();
  const done = new Set<string>();
  for (;;) {
    const fresh = (await liveChildren(deps, oldId)).filter(
      (thread) => !failed.has(thread.id) && !done.has(thread.id),
    );
    if (fresh.length === 0) break;
    for (const thread of fresh) {
      try {
        await restamp(deps, thread.id, oldId, newId);
        await deps.bb.sdk.threads.update({ threadId: thread.id, parentThreadId: newId });
        done.add(thread.id);
        moved.push({ id: thread.id, ok: true, state: "reparented", detail: `to ${newId}` });
      } catch (error) {
        failed.set(thread.id, (error as Error).message);
      }
    }
  }
  if (failed.size > 0) {
    throw new Error(
      `crew not moved: ${[...failed].map(([id, reason]) => `${id} (${reason})`).join(", ")}`,
    );
  }
}

/** What a run would do, read only. */
async function dryRun(
  deps: CommandDeps,
  { old, storageRoot }: Context,
  claim: MigrationRow | null,
): Promise<Item[]> {
  const drive = await walkDrive(join(storageRoot, old.threadId));
  const bytes = driveBytes(drive);
  const counts = deps.store.captainRowCounts(old.threadId);
  const routines = await describeRoutines(deps, old);
  const crew = await liveChildren(deps, old.threadId);
  const busy = await busyThreads(deps, old.threadId, crew);
  const rows = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([table, n]) => `${table} ${n}`);
  const committed = claim?.state === "committed";
  const would = (state: string) => (committed ? "done" : `would-${state}`);
  return [
    {
      id: old.threadId,
      ok: busy.length === 0 || committed,
      state: committed
        ? "would-finish-hand-off"
        : claim === null
          ? "would-migrate"
          : "would-undo-and-migrate",
      detail:
        busy.length > 0 && !committed
          ? `${old.name} (turn running in ${busy.join(", ")}: wait until idle)`
          : old.name,
      data: { name: old.name, claim: claim?.state ?? null, busy },
    },
    {
      id: "project",
      ok: true,
      state: committed ? "exists" : "would-create",
      detail: `${captainProjectName(old.name)}  ${join(deps.captainsDir, captainSlug(old.name))} (or the next free -N)`,
    },
    {
      id: "drive",
      ok: true,
      state: would("copy"),
      detail: `${drive.size} files, ${bytes} bytes from ${join(storageRoot, old.threadId)}`,
      data: { files: drive.size, bytes },
    },
    {
      id: "rows",
      ok: true,
      state: would("move"),
      detail: rows.join(", ") || "none",
      data: counts,
    },
    { id: "routines", ok: true, state: would("move"), detail: routines.join("; ") || "none" },
    {
      id: "crew",
      ok: true,
      state: "would-reparent",
      detail: crew.map((each) => each.id).join(", ") || "none",
      data: { threadIds: crew.map((each) => each.id) },
    },
  ];
}

function driveBytes(drive: Manifest): number {
  let bytes = 0;
  for (const stamp of drive.values()) {
    if (!stamp.startsWith("link:")) bytes += Number(stamp.split(":")[0]);
  }
  return bytes;
}

/** The old Captain and its crew threads with a turn running. */
async function busyThreads(
  deps: CommandDeps,
  captainId: string,
  crew: readonly ThreadState[],
): Promise<string[]> {
  const thread = (await deps.bb.sdk.threads.get({ threadId: captainId })) as ThreadState;
  return [
    ...(thread.status === "active" ? [captainId] : []),
    ...crew.filter((each) => each.status === "active").map((each) => each.id),
  ];
}

async function describeRoutines(deps: CommandDeps, old: CaptainRow): Promise<string[]> {
  const automations = createAutomationsClient(deps.bb);
  return Promise.all(
    deps.store.routinesOf(old.threadId).map(async (routine) => {
      if (scheduleSpent(routine.schedule, deps.now())) {
        return `${routine.name} (spent one-shot: kept with no trigger)`;
      }
      if (routine.automationId === null) return `${routine.name} (no automation)`;
      const status = await automations
        .get({ projectId: old.homeProjectId, automationId: routine.automationId })
        .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
      if (status === null) return `${routine.name} (automation gone; made again)`;
      return `${routine.name} (${status.enabled ? "on" : "paused"})`;
    }),
  );
}
