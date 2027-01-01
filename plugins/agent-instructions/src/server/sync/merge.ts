import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  assertPullBudget,
  classifyServerPulls,
  projectPullBudget,
  type FetchedHostFile,
} from "../../core/pulls.ts";
import type { PushDelete, PushWrite, SyncPlan } from "../../core/reconcile.ts";
import { conflictPathFor, conflictTimestamp, type SyncManifest } from "../../core/sync-paths.ts";
import { deleteSyncFileAndPrune, writeSyncFileAtomic } from "../../files/sync-tree.ts";

export type Merged = {
  /** Whether the source folder changed. */
  wrote: boolean;
  /** Copies of the machine's version of conflicting files, which it needs too. */
  conflictCopies: string[];
  /** Pushes on top of the plan's, for files someone edited here after it was made. */
  pushWrites: PushWrite[];
  pushDeletes: PushDelete[];
};

/**
 * Writes what `plan` pulls from a machine into the source folder. `current` is
 * the folder as it is now, under the store's lock; a file edited since
 * `planned` keeps the edit, and the machine's version becomes a conflict copy.
 * Throws before it writes anything when the result would be too large to sync.
 */
export async function mergePulls(args: {
  source: { sourceDir: string; tmpDir: string };
  machine: { hostId: string; slug: string; manifest: SyncManifest };
  plan: SyncPlan;
  fetched: ReadonlyMap<string, FetchedHostFile>;
  planned: SyncManifest;
  current: SyncManifest;
  log: Pick<BbPluginApi["log"], "warn">;
}): Promise<Merged> {
  const { source, machine, plan, fetched, planned, current, log } = args;
  const pulls = classifyServerPulls(current, planned, plan, fetched);
  assertPullBudget(machine.hostId, projectPullBudget(current, pulls));

  const merged: Merged = { wrote: false, conflictCopies: [], pushWrites: [], pushDeletes: [] };
  const write = async (path: string, file: FetchedHostFile) => {
    await writeSyncFileAtomic(source.sourceDir, source.tmpDir, path, file.bytes, file.executable);
    merged.wrote = true;
  };

  // Deletes go first, so a file can become a folder and back.
  for (const { path } of pulls.deletes)
    if (await deleteSyncFileAndPrune(source.sourceDir, path)) merged.wrote = true;
  for (const { path, file } of pulls.writes) await write(path, file);

  for (const { path, file } of pulls.raceConflicts) {
    const copy = conflictPathFor(path, machine.slug, conflictTimestamp());
    await write(copy, file);
    merged.conflictCopies.push(copy);
    const theirs = machine.manifest[path];
    if (current[path]) merged.pushWrites.push({ path, expectedHostSha256: theirs?.sha256 ?? null });
    else if (theirs) merged.pushDeletes.push({ path, expectedHostSha256: theirs.sha256 });
    log.warn(`sync(${machine.hostId}): conflict on ${path}; saved host copy to ${copy}`);
  }
  for (const { conflict, file } of pulls.planConflicts) {
    await write(conflict.conflictPath, file);
    merged.conflictCopies.push(conflict.conflictPath);
    log.warn(
      `sync(${machine.hostId}): conflict (${conflict.kind}) on ${conflict.path}; saved host copy to ${conflict.conflictPath}`,
    );
  }
  return merged;
}
