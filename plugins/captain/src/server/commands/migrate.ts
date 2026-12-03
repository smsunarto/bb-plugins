import { cliCommand } from "@get-bb/plugin-sdk";
import { cpSync, existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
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
import { createDriveFiles, releaseFirstTurn, spawnCaptain } from "./new.ts";

/**
 * How long the new Captain's first message is held. Migrate releases it at
 * the end; a run that stops early leaves it held, so the new Captain never
 * starts on half-moved state, and a rerun releases it.
 */
const MIGRATE_HOLD_MS = 24 * 60 * 60_000;
const CREW_PAGE = 200;

/**
 * bb refuses to send a new thread's first message while it still prepares the
 * workspace (HTTP 409), so migrate retries before it gives up and leaves the
 * run for a rerun. Tests shorten the wait.
 */
export const MIGRATE_RELEASE = { attempts: 6, delayMs: 2_000 };

/**
 * `bb captain migrate`: recreate a Captain from the shared "Captains" project
 * as a new thread in its own project, with its Drive, rows, routines and live
 * crew, then archive the old thread. Every step is marked in
 * `captain_migrations`, so a rerun after a failure resumes where it stopped.
 */
export function migrateCommand(deps: CommandDeps) {
  return cliCommand({
    summary:
      "Recreate a Captain in its own bb project with its Drive, tasks, asks, routines and crew, then archive the old thread",
    options: {
      captain: {
        type: "string",
        required: true,
        placeholder: "thread-id-or-name",
        description: "The Captain to migrate; rerun with the same value to resume",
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
        const run = deps.store.migration(old.threadId);
        if (run?.finishedAt != null) {
          return render(
            [{ id: old.threadId, ok: true, state: "migrated", detail: `to ${run.newId ?? "?"}` }],
            json,
          );
        }
        if (old.ownProject && run === null) {
          throw new Refusal([
            {
              reason: `the ${old.name} Captain already lives in its own project`,
              fix: "nothing to migrate",
            },
          ]);
        }
        if (old.archivedAt !== null && run === null) {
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
        const context = { old, run, storageRoot, hostId: primaryHostId };
        if (input.options["dry-run"] === true) return render(await dryRun(deps, context), json);
        if (run?.rewrittenAt == null) await refuseBusy(deps, old.threadId, ctx.threadId);
        const { items, notes } = await migrate(deps, context);
        return render(items, json, notes);
      });
    },
  });
}

/** The old Captain by thread id or name: live, or archived by a migration still running. */
function resolveOld(deps: CommandDeps, address: string): CaptainRow {
  const wanted = address.trim();
  const live = deps.registry.get(wanted) ?? deps.registry.byName(wanted);
  const row =
    (live === null ? null : deps.store.captain(live.threadId)) ??
    deps.store.captain(wanted) ??
    deps.store
      .allCaptains()
      .find(
        (captain) =>
          captain.name.toLowerCase() === wanted.toLowerCase() &&
          deps.store.migration(captain.threadId) !== null &&
          deps.store.migration(captain.threadId)?.finishedAt === null,
      ) ??
    null;
  if (row === null) {
    throw new Refusal([
      { reason: `no Captain is ${JSON.stringify(wanted)}`, fix: "bb captain status --all" },
    ]);
  }
  // The new Captain's id or name, mid-run: resume the run that made it.
  const making = deps.store.migrationTo(row.threadId);
  if (making !== null && making.finishedAt === null) {
    return deps.store.captain(making.oldId) ?? row;
  }
  return row;
}

/** A turn running in the old thread would write to a Drive already copied. */
async function refuseBusy(deps: CommandDeps, threadId: string, caller: string | undefined) {
  if (caller === threadId) return;
  const thread = await deps.bb.sdk.threads.get({ threadId });
  if ((thread as { status?: string }).status === "active") {
    throw new Refusal([
      {
        reason: `${threadId} has a turn running`,
        fix: "wait until the Captain is idle, then rerun bb captain migrate",
      },
    ]);
  }
}

type Context = {
  old: CaptainRow;
  run: MigrationRow | null;
  storageRoot: string;
  hostId: string;
};

/** What a run would do, read only. */
async function dryRun(deps: CommandDeps, { old, run, storageRoot }: Context): Promise<Item[]> {
  const drive = driveStats(join(storageRoot, old.threadId));
  const counts = deps.store.captainRowCounts(old.threadId);
  const automations = createAutomationsClient(deps.bb);
  const routines = await Promise.all(
    deps.store.routinesOf(old.threadId).map(async (routine) => {
      if (routine.automationId === null) return `${routine.name} (no automation)`;
      const status = await automations
        .get({ projectId: old.homeProjectId, automationId: routine.automationId })
        .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
      if (status === null) return `${routine.name} (automation gone; made again)`;
      return `${routine.name} (${status.enabled ? "on" : "paused"})`;
    }),
  );
  const crew = await liveChildren(deps, old.threadId);
  const thread = await deps.bb.sdk.threads.get({ threadId: old.threadId });
  const slug = captainSlug(old.name);
  const rows = Object.entries(counts)
    .filter(([, n]) => n > 0)
    .map(([table, n]) => `${table} ${n}`);
  return [
    {
      id: old.threadId,
      ok: true,
      state: run === null ? "would-migrate" : "would-resume",
      detail: `${old.name}${(thread as { status?: string }).status === "active" ? " (turn running: wait until idle)" : ""}`,
      data: { name: old.name, resume: run !== null },
    },
    {
      id: "project",
      ok: true,
      state: run?.projectId == null ? "would-create" : "exists",
      detail: `${captainProjectName(old.name)}  ${join(deps.captainsDir, slug)}${run?.projectId == null ? "" : `  ${run.projectId}`}`,
    },
    {
      id: "drive",
      ok: true,
      state: run?.rewrittenAt == null ? "would-copy" : "copied",
      detail: `${drive.files} files, ${drive.bytes} bytes from ${join(storageRoot, old.threadId)}`,
      data: drive,
    },
    {
      id: "rows",
      ok: true,
      state: run?.rewrittenAt == null ? "would-move" : "moved",
      detail: rows.join(", ") || "none",
      data: counts,
    },
    {
      id: "routines",
      ok: true,
      state: run?.rewrittenAt == null ? "would-move" : "moved",
      detail: routines.join("; ") || "none",
    },
    {
      id: "crew",
      ok: true,
      state: "would-reparent",
      detail: crew.map((thread) => thread.id).join(", ") || "none",
      data: { threadIds: crew.map((thread) => thread.id) },
    },
  ];
}

function driveStats(dir: string): { files: number; bytes: number } {
  if (!existsSync(dir)) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const walk = (path: string) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        files += 1;
        bytes += statSync(full).size;
      }
    }
  };
  walk(dir);
  return { files, bytes };
}

async function liveChildren(deps: CommandDeps, parentThreadId: string) {
  const found: { id: string }[] = [];
  for (let offset = 0; ; offset += CREW_PAGE) {
    const page = await deps.bb.sdk.threads.list({
      parentThreadId,
      archived: false,
      includeHidden: true,
      limit: CREW_PAGE,
      offset,
    });
    found.push(...page);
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

async function unsavedSpawn(
  deps: CommandDeps,
  projectId: string,
  name: string,
): Promise<string | null> {
  const threads = await deps.bb.sdk.threads.list({ projectId, archived: false, limit: CREW_PAGE });
  const found = threads.find(
    (thread) =>
      thread.projectId === projectId &&
      thread.title === name &&
      (thread.parentThreadId ?? null) === null &&
      deps.store.captain(thread.id) === null,
  );
  return found?.id ?? null;
}

/** Run, or resume, every step; each is marked so a rerun skips it. */
async function migrate(
  deps: CommandDeps,
  context: Context,
): Promise<{ items: Item[]; notes: string[] }> {
  const { old, hostId } = context;
  const warnings: string[] = [];
  const run = deps.store.startMigration(old.threadId, deps.now());
  const { projectId, newId, newDrive } = await newThread(deps, context, run, warnings);
  if (run.rewrittenAt === null) await copyAutomations(deps, old, projectId);
  const moved = deps.store.migrationRoutines(old.threadId);
  if (run.rewrittenAt === null) rewrite(deps, old, { newId, projectId, moved });
  const row = deps.store.captain(newId);
  if (row === null) throw new Error(`the rewrite left no Captain ${newId}`);
  const { archivedAt: _archived, migratedTo: _migrated, ...captain } = row;
  deps.registry.put(captain);
  deps.bb.rpc.experimental_invalidate([CAPTAINS_TAG]);
  warnings.push(...(await settleAutomations(deps, old, projectId, moved)));
  const items = await reparentCrew(deps, old.threadId, newId);

  // Folders, push level, GenUI mark and icon, as `new` sets them.
  warnings.push(...(await syncCaptainFolders(deps, captain, { hostId, driveDir: newDrive })));
  for (const warning of [
    await setPushLevel(deps.bb, newId),
    await markPersonFacing(deps.bb, newId),
  ]) {
    if (warning !== null) warnings.push(warning);
  }
  refreshIcon(deps, newId);
  refreshIcon(deps, old.threadId);
  const notes = () => warnings.map((warning) => `warning: ${warning}`);

  // The old thread is archived only with no live crew left: bb's archive cascades to them.
  if (items.some((item) => !item.ok)) {
    items.push({
      id: old.threadId,
      ok: false,
      state: "refused",
      blockers: [
        { reason: "some crew were not moved", fix: `bb captain migrate --captain ${old.threadId}` },
      ],
    });
    return { items, notes: notes() };
  }
  // Held for a day: a run that cannot send it stops here, and a rerun sends it.
  const unsent = await releaseHeld(deps, newId);
  if (unsent !== null) {
    items.push({
      id: newId,
      ok: false,
      state: "held",
      blockers: [{ reason: unsent, fix: `bb captain migrate --captain ${old.threadId}` }],
    });
    return { items, notes: notes() };
  }
  const oldThread = await deps.bb.sdk.threads.get({ threadId: old.threadId });
  if (oldThread.archivedAt === null) await deps.bb.sdk.threads.archive({ threadId: old.threadId });
  deps.store.markMigration(old.threadId, { finishedAt: deps.now() });
  items.push({
    id: newId,
    ok: true,
    state: "migrated",
    detail: `${old.name}  from ${old.threadId}  project ${projectId}`,
    data: { oldThreadId: old.threadId, projectId, routines: moved.length },
  });
  return { items, notes: notes() };
}

/** Send the new Captain's held first message, retrying while bb prepares its workspace. */
async function releaseHeld(deps: CommandDeps, newId: string): Promise<string | null> {
  let warning: string | null = null;
  for (let attempt = 1; attempt <= MIGRATE_RELEASE.attempts; attempt += 1) {
    warning = await releaseFirstTurn(deps, newId);
    if (warning === null) return null;
    if (attempt < MIGRATE_RELEASE.attempts) {
      await new Promise((resolve) => setTimeout(resolve, MIGRATE_RELEASE.delayMs));
    }
  }
  return warning;
}

/**
 * Steps 1 to 3: the project, the new thread with its first message held until
 * the end, and the Drive copied before that first turn can write to it.
 */
async function newThread(
  deps: CommandDeps,
  { old, storageRoot, hostId }: Context,
  run: MigrationRow,
  warnings: string[],
): Promise<{ projectId: string; newId: string; newDrive: string }> {
  let projectId = run.projectId;
  if (projectId === null) {
    const made = await ensureCaptainProject(deps, {
      name: old.name,
      hostId,
      reuseFor: old.threadId,
    });
    projectId = made.projectId;
    deps.store.markMigration(old.threadId, { projectId });
  }
  // A spawn whose id was never saved left its thread in the new project: take that one.
  let newId = run.newId ?? (await unsavedSpawn(deps, projectId, old.name));
  if (newId === null) {
    const prompt = deps.files.read("migrated", { name: old.name, oldId: old.threadId });
    newId = await spawnCaptain(
      deps,
      { name: old.name, hostId, prompt },
      projectId,
      MIGRATE_HOLD_MS,
    );
  }
  if (run.newId === null) deps.store.markMigration(old.threadId, { newId });
  const newDrive = join(storageRoot, newId);
  // Again on each pass until the rewrite: the old Captain is live until then and
  // may have written its Drive since a failed pass. The new one's first message
  // is held, so nothing it wrote is overwritten.
  if (run.rewrittenAt === null) {
    const oldDrive = join(storageRoot, old.threadId);
    if (existsSync(oldDrive)) cpSync(oldDrive, newDrive, { recursive: true, force: true });
    deps.store.markMigration(old.threadId, { driveCopiedAt: deps.now() });
  }
  warnings.push(...createDriveFiles(deps, newDrive));
  return { projectId, newId, newDrive };
}

/**
 * Step 4: copy each routine's automation into the new project, disabled.
 * Until the rewrite the old one keeps firing to the old Captain, so nothing
 * fires twice. A rerun makes no second copy but reads each old one's on/off
 * state again, since the user may have paused or resumed it since.
 */
async function copyAutomations(deps: CommandDeps, old: CaptainRow, projectId: string) {
  const automations = createAutomationsClient(deps.bb);
  const done = new Map(
    deps.store.migrationRoutines(old.threadId).map((row) => [row.routineId, row]),
  );
  for (const routine of deps.store.routinesOf(old.threadId)) {
    if (routine.automationId === null) continue;
    const status = await automations
      .get({ projectId: old.homeProjectId, automationId: routine.automationId })
      .catch((error: unknown) => (isMissing(error) ? null : Promise.reject(error)));
    // Gone: routine maintenance makes it again in the new project after the rewrite.
    if (status === null) continue;
    const copied = done.get(routine.id);
    if (copied !== undefined) {
      deps.store.putMigrationRoutine(old.threadId, { ...copied, enabled: status.enabled });
      continue;
    }
    const made = await automations.create(projectId, old.name, routine, false);
    deps.store.putMigrationRoutine(old.threadId, {
      routineId: routine.id,
      oldAutomationId: routine.automationId,
      newAutomationId: made.id,
      enabled: status.enabled,
    });
  }
}

/** Step 5: every row in one transaction; the registry follows. */
function rewrite(
  deps: CommandDeps,
  old: CaptainRow,
  { newId, projectId, moved }: { newId: string; projectId: string; moved: MigrationRoutine[] },
) {
  deps.store.rewriteCaptain({
    oldId: old.threadId,
    newId,
    projectId,
    oldProjectId: old.homeProjectId,
    routines: moved,
    at: deps.now(),
  });
  deps.registry.archive(old.threadId, deps.now());
  deps.registry.setSuccessor(old.threadId, newId);
  // The new Captain was started with its name as its title.
  deps.store.markNoticeSent(NOTICE.titleSuffix(newId), deps.now());
}

/** Step 6: the new automations on as the old ones were, the old ones deleted. Returns warnings. */
async function settleAutomations(
  deps: CommandDeps,
  old: CaptainRow,
  projectId: string,
  moved: readonly MigrationRoutine[],
): Promise<string[]> {
  const automations = createAutomationsClient(deps.bb);
  const warnings: string[] = [];
  for (const routine of moved) {
    try {
      if (routine.enabled) {
        await automations.resume({ projectId, automationId: routine.newAutomationId });
      }
      await automations
        .delete({ projectId: old.homeProjectId, automationId: routine.oldAutomationId })
        .catch((error: unknown) => {
          if (!isMissing(error)) throw error;
        });
      deps.store.removeCleanup(`delete:${routine.oldAutomationId}`);
    } catch (error) {
      // The queued delete is retried by routine maintenance; a resume is retried by a rerun.
      warnings.push(`routine ${routine.routineId}: ${(error as Error).message}`);
    }
  }
  return warnings;
}

/** Step 7: restamp and re-parent every live child of the old thread, until none is left. */
async function reparentCrew(deps: CommandDeps, oldId: string, newId: string): Promise<Item[]> {
  const items: Item[] = [];
  const tried = new Set<string>();
  for (;;) {
    const fresh = (await liveChildren(deps, oldId)).filter((thread) => !tried.has(thread.id));
    if (fresh.length === 0) return items;
    for (const thread of fresh) {
      tried.add(thread.id);
      try {
        await restamp(deps, thread.id, oldId, newId);
        await deps.bb.sdk.threads.update({ threadId: thread.id, parentThreadId: newId });
        items.push({ id: thread.id, ok: true, state: "reparented", detail: `to ${newId}` });
      } catch (error) {
        items.push({ id: thread.id, ok: false, state: "failed", detail: (error as Error).message });
      }
    }
  }
}
