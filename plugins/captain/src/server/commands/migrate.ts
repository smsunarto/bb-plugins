import { cliCommand } from "@get-bb/plugin-sdk";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
} from "node:fs/promises";
import { dirname, join } from "node:path";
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
import { RUNNING, releaseHeldTurns, rowText, type HandOffStep } from "../fence.ts";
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
 * The claim raises the write fence (fence.ts): turns to the old Captain are
 * refused, turns to its crew and to the new thread wait, and Captain refuses
 * Drive, routine and repo writes for it. Before the commit any failure rolls
 * back what this run made, by recorded id, so a rerun starts clean. The commit
 * rewrites every row in one transaction. After it each hand-off step is
 * checkpointed on the claim; one that fails leaves the claim `committed`
 * naming it, and a rerun resumes there.
 */

const BOOT = randomUUID().slice(0, 8);
let runSerial = 0;

const CREW_PAGE = 200;
const COPY_CONCURRENCY = 16;
/** Pre-commit passes over the old Drive before a run gives up on it settling. */
const SETTLE_PASSES = 3;
/**
 * bb's spawn always carries a first message. Migrate deletes it from the
 * queue at once, confirmed, and sends the prompt itself at hand-off; until
 * then the fence holds every turn to the new thread, so no clock releases it.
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
    // Whatever this run held, it lifts now or the claim keeps it: bb re-asks.
    releaseHeldTurns(deps.bb);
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
    await fence(deps, context);
    step = "build";
    const built = await build(deps, context);
    step = "drive";
    const copied = await copyDrive(deps, context, built.newId);
    step = "routines";
    await copyRoutines(deps, context, built.projectId);
    step = "recheck";
    await recheck(deps, context, snapshot, { newId: built.newId, copied });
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

type ThreadState = {
  id: string;
  status?: string;
  statusChangedAt?: number | null;
  archivedAt?: number | null;
};
/** When the old Captain and each crew thread last changed state, by thread id. */
type Snapshot = Map<string, number | null>;

/**
 * Step 2: the old Captain idle with no crew turn running. The claim already
 * holds new turns to them; a user's Send-now skips that hold, so `recheck`
 * compares this snapshot.
 */
async function preconditions(deps: CommandDeps, old: CaptainRow): Promise<Snapshot> {
  const crew = await liveChildren(deps, old.threadId);
  const busy = await busyThreads(deps, old.threadId, crew);
  if (busy.length > 0) {
    throw new Refusal([
      {
        reason: `a turn is running in ${busy.join(", ")}`,
        fix: "wait until the Captain and its crew are idle, then rerun from a terminal or another thread",
      },
    ]);
  }
  const thread = (await deps.bb.sdk.threads.get({ threadId: old.threadId })) as ThreadState;
  const snapshot: Snapshot = new Map([[old.threadId, thread.statusChangedAt ?? null]]);
  for (const each of crew) snapshot.set(each.id, each.statusChangedAt ?? null);
  return snapshot;
}

/**
 * Step 3: turn every old routine automation that is still exactly Captain's
 * off, recording first whether it was on, so nothing wakes the old Captain
 * while its Drive is copied. One changed outside Captain is left as it is.
 * Records the routines as they are now, which the commit compares.
 */
async function fence(deps: CommandDeps, { old, notes }: Context) {
  const automations = createAutomationsClient(deps.bb);
  for (const routine of deps.store.routinesOf(old.threadId)) {
    if (routine.automationId === null) continue;
    const target = { projectId: old.homeProjectId, automationId: routine.automationId };
    const status = await automations
      .get(target)
      .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
    // Gone: routine maintenance makes it again in the new project after the commit.
    if (status === null) continue;
    const owned = await automations
      .ownedBy(target, routine.id)
      .catch((error: unknown) => (isMissing(error) ? false : Promise.reject(error)));
    if (!owned) {
      notes.push(
        `note: automation ${routine.automationId} was changed outside Captain; left as it is, and routine ${routine.name} gets a new one`,
      );
      continue;
    }
    deps.store.fenceRoutine(old.threadId, {
      routineId: routine.id,
      oldAutomationId: routine.automationId,
      wasEnabled: status.enabled,
    });
    if (status.enabled && (await automations.pause(target)).enabled) {
      throw new Error(`routine ${routine.name} did not pause`);
    }
  }
  deps.store.markMigration(old.threadId, {
    routinesStamp: deps.store.routinesStamp(old.threadId),
  });
}

/** Step 4: the project and the thread, each recorded on the claim as soon as it exists. */
async function build(
  deps: CommandDeps,
  { old, hostId }: Context,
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
  await unscheduleFirstMessage(deps, old.threadId, newId, prompt);
  return { projectId: made.projectId, newId };
}

/**
 * The new Captain's first message: the settings bb queued it with (a send to
 * a thread that never ran needs its model), its text, and the hand-off's
 * send: when it was attempted and, if bb queued it, the queued row.
 */
type FirstMessage = {
  model?: string;
  reasoningLevel?: string;
  permissionMode?: string;
  serviceTier?: string;
  text?: string;
  attemptedAt?: number;
  queuedId?: string;
};

const firstMessageOf = (claim: MigrationRow | null): FirstMessage =>
  claim?.firstMessage == null ? {} : (JSON.parse(claim.firstMessage) as FirstMessage);

/**
 * Delete the spawn's held first message, keeping its settings and text on the
 * claim, and confirm bb no longer lists it; anything less throws, so the run
 * rolls back and deletes the thread with whatever bb kept.
 */
async function unscheduleFirstMessage(
  deps: CommandDeps,
  oldId: string,
  threadId: string,
  text: string,
) {
  const queue = deps.bb.sdk.threads.queuedMessages;
  const held = (await queue.list({ threadId })).filter((row) => row.waitingOn?.kind === "time");
  const [row] = held;
  if (row === undefined || held.length > 1) {
    throw new Error(`bb queued ${held.length} first messages for ${threadId}, not one`);
  }
  const saved: FirstMessage = {
    model: row.model,
    reasoningLevel: row.reasoningLevel,
    permissionMode: row.permissionMode,
    serviceTier: row.serviceTier,
    text,
  };
  deps.store.markMigration(oldId, { firstMessage: JSON.stringify(saved) });
  await queue.delete({ threadId, queuedMessageId: row.id });
  if ((await queue.list({ threadId })).some((each) => each.id === row.id)) {
    throw new Error(`bb kept the new thread's first message ${row.id} queued`);
  }
}

/** Each Drive entry by relative path: a file as `size:mtime` in whole ms, a link as `link:<target>`. */
type Manifest = Map<string, string>;

/** One walk's shared stop: the first failure ends new work in every lane. */
type Walk = { error?: Error };

/**
 * Run `work` on each item, at most `limit` at once. After a failure no lane
 * takes new work, every lane is awaited, then the first error is thrown, so
 * nothing this started is still writing when the caller cleans up.
 */
async function eachLimited<T>(
  items: readonly T[],
  limit: number,
  walk: Walk,
  work: (item: T) => Promise<void>,
) {
  let next = 0;
  const lane = async () => {
    while (next < items.length && walk.error === undefined) {
      const item = items[next] as T;
      next += 1;
      try {
        await work(item);
      } catch (error) {
        walk.error ??= error instanceof Error ? error : new Error(String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (walk.error !== undefined) throw walk.error;
}

const stampOf = (stats: { size: number; mtimeMs: number }) =>
  `${stats.size}:${Math.floor(stats.mtimeMs)}`;

/**
 * Give a copy its source's mtime as `stampOf` reads it: utimes takes seconds
 * as a double, which can land a hair past a millisecond boundary, so the copy
 * is set to the middle of the source's millisecond.
 */
async function keepMtime(target: string, stats: { atimeMs: number; mtimeMs: number }) {
  const middle = (ms: number) => (Math.floor(ms) + 0.5) / 1000;
  await utimes(target, middle(stats.atimeMs), middle(stats.mtimeMs));
}

/**
 * The folder a Drive path names, links resolved; null only when nothing is
 * there. A Drive that is there but cannot be read throws: it is never empty.
 */
async function driveRoot(path: string): Promise<string | null> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw new Error(`the Drive ${path} cannot be read: ${(error as Error).message}`, {
      cause: error,
    });
  }
  try {
    const real = await realpath(path);
    if (!(await stat(real)).isDirectory()) throw new Error("it is not a folder");
    return real;
  } catch (error) {
    throw new Error(`the Drive ${path} cannot be read: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/** Copy one entry the walk stamped, keeping a file's mtime, so its stamp matches the source's. */
async function copyEntry(from: string, to: string, rel: string, stamp: string) {
  const target = join(to, rel);
  await mkdir(dirname(target), { recursive: true });
  if (stamp.startsWith("link:")) {
    await rm(target, { force: true });
    await symlink(stamp.slice("link:".length), target);
    return;
  }
  const source = join(from, rel);
  const stats = await lstat(source);
  await copyFile(source, target);
  await keepMtime(target, stats);
}

/**
 * Walk a Drive with async I/O, so the server keeps answering; with `to`,
 * copy each entry there as it goes. At most `COPY_CONCURRENCY` folders, and
 * that many files in each, at once. The Drive root's links are followed.
 */
async function walkDrive(path: string, to?: string): Promise<Manifest> {
  const manifest: Manifest = new Map();
  const from = await driveRoot(path);
  if (from === null) return manifest;
  const walk: Walk = {};
  let level = [""];
  while (level.length > 0) {
    const next: string[] = [];
    await eachLimited(level, COPY_CONCURRENCY, walk, async (dir) => {
      if (to !== undefined) await mkdir(join(to, dir), { recursive: true });
      const entries = await readdir(join(from, dir), { withFileTypes: true });
      await eachLimited(entries, COPY_CONCURRENCY, walk, async (entry) => {
        const rel = join(dir, entry.name);
        if (entry.isDirectory()) {
          next.push(rel);
        } else if (entry.isSymbolicLink()) {
          const target = await readlink(join(from, rel));
          if (to !== undefined) await symlink(target, join(to, rel));
          manifest.set(rel, `link:${target}`);
        } else if (entry.isFile()) {
          const stats = await lstat(join(from, rel));
          if (to !== undefined) {
            await copyFile(join(from, rel), join(to, rel));
            await keepMtime(join(to, rel), stats);
          }
          manifest.set(rel, stampOf(stats));
        }
      });
    });
    level = next;
  }
  return manifest;
}

/**
 * Copy into `to` every entry of the Drive at `from` whose stamp differs from
 * `baseline`, and with `deletions` remove what `from` no longer has; the
 * baseline follows. Returns how many entries changed.
 */
async function copyChanges(
  from: string,
  to: string,
  baseline: Manifest,
  deletions: boolean,
): Promise<number> {
  const now = await walkDrive(from);
  const root = (await driveRoot(from)) ?? from;
  const changed = [...now].filter(([rel, stamp]) => baseline.get(rel) !== stamp);
  const removed = deletions ? [...baseline.keys()].filter((rel) => !now.has(rel)) : [];
  await eachLimited(changed, COPY_CONCURRENCY, {}, async ([rel, stamp]) => {
    await copyEntry(root, to, rel, stamp);
    baseline.set(rel, stamp);
  });
  await eachLimited(removed, COPY_CONCURRENCY, {}, async (rel) => {
    await rm(join(to, rel), { force: true });
    baseline.delete(rel);
  });
  return changed.length + removed.length;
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

/**
 * Before the commit: no turn ran in the old Captain or its crew, and the copy
 * matches the old Drive, re-copying what changed until a pass finds nothing.
 * A write that lands after this pass is caught by the hand-off's `drive` step.
 */
async function recheck(
  deps: CommandDeps,
  context: Context,
  before: Snapshot,
  { newId, copied }: { newId: string; copied: Manifest },
) {
  const { old, storageRoot } = context;
  const after = await preconditions(deps, old);
  for (const [threadId, changedAt] of after) {
    if (before.has(threadId) && before.get(threadId) !== changedAt) {
      throw new Error(`${threadId} ran a turn during the copy`);
    }
    if (!before.has(threadId)) throw new Error(`crew ${threadId} joined during the copy`);
  }
  const from = join(storageRoot, old.threadId);
  for (let pass = 1; pass <= SETTLE_PASSES; pass += 1) {
    if ((await copyChanges(from, join(storageRoot, newId), copied, true)) === 0) return;
  }
  throw new Error("the old Drive kept changing during the copy");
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

/**
 * Hand-off `drive`: copy into the new Drive whatever the old one changed
 * between the pre-commit pass and the commit. Nothing writes the new Drive
 * before this step (the fence refuses it), so an entry that differs is the
 * old Drive's later write. A file deleted in that window is not carried.
 */
async function catchUpDrive(
  deps: CommandDeps,
  { old, storageRoot, notes }: Context,
  newId: string,
) {
  const newDrive = join(storageRoot, newId);
  const changed = await copyChanges(
    join(storageRoot, old.threadId),
    newDrive,
    await walkDrive(newDrive),
    false,
  );
  if (changed > 0) {
    notes.push(
      `note: carried ${changed} Drive entries the old Captain's Drive changed just before the commit`,
    );
  }
}

type Report = {
  undone: (id: string, detail: string) => void;
  left: (id: string, detail: string, fix: string) => void;
};

/**
 * Undo a run that stopped before its commit, touching only what it recorded
 * making: its routine copies, its thread, its Drive copy, its project when
 * nothing else lives there, then the old automations that were on. Releases
 * the claim only once every one is confirmed; otherwise the claim stays
 * `rollback-failed`, still naming them, so a rerun retries.
 */
async function rollback(
  deps: CommandDeps,
  context: Context,
  claim: MigrationRow | null,
): Promise<{ complete: boolean; items: Item[] }> {
  if (claim === null) return { complete: true, items: [] };
  if (claim.state === "committed" || claim.state === "done") {
    // Every row already names the new Captain: undoing its project now would orphan them.
    return { complete: false, items: [] };
  }
  const { old } = context;
  const items: Item[] = [];
  const report: Report = {
    undone: (id, detail) => items.push({ id, ok: true, state: "undone", detail }),
    left: (id, detail, fix) =>
      items.push({ id, ok: false, state: "left", detail, blockers: [{ reason: detail, fix }] }),
  };
  const fenced = deps.store.migrationRoutines(old.threadId);
  let complete = await deleteCopies(deps, claim, fenced, report);
  complete = (await removeSuccessor(deps, context, claim, report)) && complete;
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
  releaseHeldTurns(deps.bb);
  return { complete, items };
}

/** The routine copies the run made in its own project; false when one is not confirmed gone. */
async function deleteCopies(
  deps: CommandDeps,
  claim: MigrationRow,
  fenced: readonly MigrationRoutine[],
  report: Report,
): Promise<boolean> {
  const automations = createAutomationsClient(deps.bb);
  let complete = true;
  for (const routine of fenced) {
    if (routine.newAutomationId === null || claim.projectId === null) continue;
    const target = { projectId: claim.projectId, automationId: routine.newAutomationId };
    try {
      await automations.delete(target).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      deps.store.setRoutineCopy(claim.oldId, routine.routineId, null);
      report.undone(routine.newAutomationId, `deleted the copy of routine ${routine.routineId}`);
    } catch (error) {
      complete = false;
      report.left(
        routine.newAutomationId,
        `routine copy not deleted: ${(error as Error).message}`,
        `rerun bb captain migrate --captain ${claim.oldId}`,
      );
    }
  }
  return complete;
}

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;

/**
 * The run's project, thread and Drive copy. The project is deleted only when
 * no other thread lives in it (bb deletes a project with every thread in it);
 * otherwise only the run's thread is deleted, by id, and the project is
 * renamed as abandoned. False when anything is not confirmed gone.
 */
async function removeSuccessor(
  deps: CommandDeps,
  { old, storageRoot }: Context,
  claim: MigrationRow,
  report: Report,
): Promise<boolean> {
  let complete = true;
  if (claim.projectId !== null) {
    complete = await removeProject(deps, old, claim, report);
  } else if (claim.projectPath !== null) {
    // Stopped between choosing the folder and recording the project: never guess which to delete.
    report.undone(
      claim.projectPath,
      `no project was recorded; if bb project list shows one at ${claim.projectPath}, delete it`,
    );
  }
  if (claim.newId === null) return complete;
  complete = (await deleteThread(deps, claim, report)) && complete;
  // bb leaves a deleted thread's storage: the Drive copy is this run's to remove.
  const copy = join(storageRoot, claim.newId);
  try {
    await rm(copy, { recursive: true, force: true });
    report.undone(claim.newId, `removed the Drive copy ${copy}`);
  } catch (error) {
    complete = false;
    report.left(
      claim.newId,
      `Drive copy ${copy} not removed: ${(error as Error).message}`,
      `rm -r ${copy}`,
    );
  }
  return complete;
}

/** Delete the run's thread by id; one bb will not delete is archived so it never runs. */
async function deleteThread(
  deps: CommandDeps,
  claim: MigrationRow,
  report: Report,
): Promise<boolean> {
  const threadId = claim.newId as string;
  try {
    await deps.bb.sdk.threads
      .delete({ threadId, childThreadsConfirmed: false })
      .catch((error: unknown) => {
        if (statusOf(error) !== 404) throw error;
      });
    report.undone(threadId, `deleted thread ${threadId}`);
    return true;
  } catch (error) {
    const reason = (error as Error).message;
    const archived = await deps.bb.sdk.threads.archive({ threadId }).then(
      () => "; archived it",
      () => "",
    );
    report.left(
      threadId,
      `thread ${threadId} not deleted (${reason})${archived}`,
      `rerun bb captain migrate --captain ${claim.oldId}`,
    );
    return false;
  }
}

/** Threads in a project other than the run's own, archived and hidden ones included. */
async function otherThreads(
  deps: CommandDeps,
  projectId: string,
  own: string | null,
): Promise<string[]> {
  const found: string[] = [];
  for (const archived of [false, true]) {
    const page = (await deps.bb.sdk.threads.list({
      projectId,
      archived,
      includeHidden: true,
      limit: 5,
    })) as ThreadState[];
    found.push(...page.map((thread) => thread.id).filter((id) => id !== own));
  }
  return found;
}

async function removeProject(
  deps: CommandDeps,
  old: CaptainRow,
  claim: MigrationRow,
  report: Report,
): Promise<boolean> {
  const projectId = claim.projectId as string;
  try {
    const others = await otherThreads(deps, projectId, claim.newId).catch((error: unknown) => {
      if (statusOf(error) === 404) return null;
      throw error;
    });
    if (others === null) {
      report.undone(projectId, `project ${projectId} is already gone`);
    } else if (others.length === 0) {
      await deps.bb.sdk.projects.delete({ projectId }).catch((error: unknown) => {
        if (statusOf(error) !== 404) throw error;
      });
      report.undone(projectId, `removed project ${projectId}`);
    } else {
      await deps.bb.sdk.projects.update({
        projectId,
        name: `${captainProjectName(old.name)} (abandoned migration)`,
      });
      report.undone(
        projectId,
        `kept project ${projectId}: other threads live in it (${others.join(", ")}); named it abandoned`,
      );
    }
    return true;
  } catch (error) {
    report.left(
      projectId,
      `project ${projectId} not removed: ${(error as Error).message}`,
      `rerun bb captain migrate --captain ${old.threadId}`,
    );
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
 * Step 8, after the commit. Each step is retried in the run and checkpointed
 * on the claim when it succeeds; one that still fails is recorded, and a rerun
 * resumes at it, so a later change (a routine paused) is never undone by a
 * repeat. `registry` is in memory and always runs. The order holds the new
 * Captain's routines until its first message, which gives it a model.
 */
async function handOff(deps: CommandDeps, context: Context, claim: MigrationRow): Promise<Item[]> {
  const { old } = context;
  const { newId, projectId } = claim;
  if (newId === null || projectId === null) {
    throw new Error(`the migration claim on ${old.threadId} names no successor`);
  }
  const routines = deps.store.migrationRoutines(old.threadId);
  const crew: Item[] = [];
  const steps: [HandOffStep, () => Promise<void>][] = [
    ["registry", () => syncRegistry(deps, context, newId)],
    ["drive", () => catchUpDrive(deps, context, newId)],
    ["setup", () => setUp(deps, context, newId)],
    ["crew", () => reparentCrew(deps, old.threadId, newId, crew)],
    ["first-message", () => sendFirstMessage(deps, context, newId)],
    ["routines-on", () => routinesOn(deps, context, { projectId, newId }, routines)],
    ["old-routines", () => deleteOldRoutines(deps, context, routines)],
    ["archive-old", () => archiveOld(deps, old.threadId)],
  ];
  for (const [step, work] of steps) {
    const done = deps.store.migration(old.threadId)?.stepsDone ?? [];
    if (step !== "registry" && done.includes(step)) continue;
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
              fix: `rerun bb captain migrate --captain ${old.threadId} to resume the hand-off at ${step}`,
            },
          ],
        },
      ];
    }
    deps.store.markMigrationStep(old.threadId, step);
    // Crew turns wait for `crew`, the new Captain's for `first-message`: ask bb again now.
    if (step === "crew" || step === "first-message") releaseHeldTurns(deps.bb);
  }
  deps.store.markMigration(old.threadId, {
    state: "done",
    finishedAt: deps.now(),
    failedStep: null,
    lastError: null,
  });
  releaseHeldTurns(deps.bb);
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

/**
 * The copies of the routines that were on, each confirmed on and checkpointed
 * on its own. Waits until the first message has left bb's queue: a wake to a
 * thread that never ran a turn has no model.
 */
async function routinesOn(
  deps: CommandDeps,
  { old, notes }: Context,
  { projectId, newId }: { projectId: string; newId: string },
  routines: readonly MigrationRoutine[],
) {
  const { queuedId } = firstMessageOf(deps.store.migration(old.threadId));
  if (queuedId !== undefined) {
    const rows = await deps.bb.sdk.threads.queuedMessages.list({ threadId: newId });
    const waiting = rows.find((row) => row.id === queuedId);
    if (waiting !== undefined) {
      throw new Error(
        `the first message ${queuedId} is still queued (${waiting.waitingOn?.kind ?? "waiting"})`,
      );
    }
  }
  const automations = createAutomationsClient(deps.bb);
  for (const routine of routines) {
    if (!routine.wasEnabled || routine.newAutomationId === null) continue;
    const checkpoint = `routines-on:${routine.routineId}`;
    if (deps.store.migration(old.threadId)?.stepsDone.includes(checkpoint) === true) continue;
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
    } else {
      await resumeChecked(deps, projectId, routine.newAutomationId);
    }
    deps.store.markMigrationStep(old.threadId, checkpoint);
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

/**
 * Folders, push level, GenUI mark and icon, as `new` sets them. A bb call
 * that fails throws, so the step is retried before the first message; a
 * lasting condition (no folder API, the folder limit, a repo with no checkout
 * here) and the cosmetic steps are warnings.
 */
async function setUp(deps: CommandDeps, context: Context, newId: string) {
  const { old, storageRoot, hostId, notes } = context;
  const captain = deps.registry.get(newId);
  if (captain === null) throw new Error(`${newId} is not a live Captain`);
  const driveDir = join(storageRoot, newId);
  const warnings = [
    ...createDriveFiles(deps, driveDir),
    ...(await syncCaptainFolders(deps, captain, { hostId, driveDir, strict: true })),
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
 * The new Captain's first turn: the migrated prompt, sent with the settings
 * its spawn queued. The attempt is recorded first; a rerun after an answer
 * that was lost takes this plugin's own queued row with that text as the send,
 * else sends again: a repeated prompt is harmless, a missing one is not. The
 * fence holds every other turn to the new thread until this step is done.
 */
async function sendFirstMessage(deps: CommandDeps, { old }: Context, newId: string) {
  const saved = firstMessageOf(deps.store.migration(old.threadId));
  const text = saved.text ?? deps.files.read("migrated", { name: old.name, oldId: old.threadId });
  const save = (next: FirstMessage) =>
    deps.store.markMigration(old.threadId, { firstMessage: JSON.stringify(next) });
  if (saved.attemptedAt !== undefined) {
    const rows = await deps.bb.sdk.threads.queuedMessages.list({ threadId: newId });
    const ours = rows.find(
      (row) => row.originPluginId === deps.bb.pluginId && rowText(row).trim() === text.trim(),
    );
    if (ours !== undefined) {
      save({ ...saved, queuedId: ours.id });
      deps.store.markMigration(old.threadId, { firstMessageSentAt: deps.now() });
      return;
    }
  }
  const attempt: FirstMessage = { ...saved, text, attemptedAt: deps.now() };
  save(attempt);
  const { model, reasoningLevel, permissionMode, serviceTier } = saved;
  const response = await deps.bb.sdk.threads.send({
    threadId: newId,
    input: [{ type: "text", text, mentions: [] }],
    mode: "auto",
    ...(JSON.parse(
      JSON.stringify({ model, reasoningLevel, permissionMode, serviceTier }),
    ) as object),
  });
  if (response.delivery === "queued") save({ ...attempt, queuedId: response.queuedMessage.id });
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
