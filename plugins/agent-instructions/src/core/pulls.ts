import {
  isExcludedSyncPath,
  type PushWrite,
  type SyncConflict,
  type SyncPlan,
} from "./reconcile.ts";
import {
  MAX_SYNC_FILES,
  MAX_SYNC_TOTAL_BYTES,
  sameDigest,
  type SyncManifest,
} from "./sync-paths.ts";

export type FetchedHostFile = {
  bytes: Buffer;
  executable: boolean;
  sha256: string;
};

export type ClassifiedPulls = {
  deletes: { path: string; inCurrentServer: boolean }[];
  writes: { path: string; file: FetchedHostFile; replacesExisting: boolean }[];
  raceConflicts: { path: string; file: FetchedHostFile }[];
  planConflicts: { conflict: SyncConflict; file: FetchedHostFile }[];
};

export type PushWriteSpec = {
  path: string;
  expectedSha256: string | null;
  expectedExecutable: boolean | null;
};

export type PushDeleteSpec = {
  path: string;
  expectedSha256: string;
  expectedExecutable: boolean;
};

/**
 * Classifies planned pull mutations once against the locked `currentServer` manifest so
 * budget projection and disk application share the exact same race/conflict decisions.
 */
export function classifyServerPulls(
  currentServer: SyncManifest,
  serverBefore: SyncManifest,
  plan: SyncPlan,
  fetched: ReadonlyMap<string, FetchedHostFile>,
): ClassifiedPulls {
  const deletes: ClassifiedPulls["deletes"] = [];
  const deletedSet = new Set<string>();
  for (const path of plan.pullDeletes) {
    if (!sameDigest(currentServer[path], serverBefore[path])) continue;
    const inCurrentServer = Object.hasOwn(currentServer, path);
    if (inCurrentServer) deletedSet.add(path);
    deletes.push({ path, inCurrentServer });
  }

  const writes: ClassifiedPulls["writes"] = [];
  const raceConflicts: ClassifiedPulls["raceConflicts"] = [];
  for (const path of plan.pullWrites) {
    const file = fetched.get(path);
    if (!file) continue;
    if (!sameDigest(currentServer[path], serverBefore[path])) {
      raceConflicts.push({ path, file });
      continue;
    }
    const replacesExisting = Object.hasOwn(currentServer, path) && !deletedSet.has(path);
    writes.push({ path, file, replacesExisting });
  }

  const planConflicts: ClassifiedPulls["planConflicts"] = [];
  for (const conflict of plan.conflicts) {
    const file = fetched.get(conflict.path);
    if (!file) continue;
    planConflicts.push({ conflict, file });
  }

  return { deletes, writes, raceConflicts, planConflicts };
}

/**
 * Projects post-pull file count and total bytes BEFORE mutating `sourceDir` so merging
 * server + mirror can never push server `source/` past `MAX_SYNC_FILES` or `MAX_SYNC_TOTAL_BYTES`.
 */
export function projectPullBudget(
  currentServer: SyncManifest,
  classified: ClassifiedPulls,
): { projectedCount: number; projectedBytes: number } {
  let projectedCount = 0;
  let projectedBytes = 0;
  for (const key of Object.keys(currentServer)) {
    projectedCount++;
    projectedBytes += currentServer[key]!.size;
  }
  for (const del of classified.deletes) {
    if (!del.inCurrentServer) continue;
    projectedCount--;
    projectedBytes -= currentServer[del.path]!.size;
  }
  for (const write of classified.writes) {
    if (write.replacesExisting) {
      projectedBytes += write.file.bytes.length - currentServer[write.path]!.size;
    } else {
      projectedCount++;
      projectedBytes += write.file.bytes.length;
    }
  }
  for (const conflict of classified.raceConflicts) {
    projectedCount++;
    projectedBytes += conflict.file.bytes.length;
  }
  for (const conflict of classified.planConflicts) {
    projectedCount++;
    projectedBytes += conflict.file.bytes.length;
  }
  return { projectedCount, projectedBytes };
}

export function assertPullBudget(
  hostId: string,
  budget: { projectedCount: number; projectedBytes: number },
): void {
  if (budget.projectedCount > MAX_SYNC_FILES || budget.projectedBytes > MAX_SYNC_TOTAL_BYTES) {
    throw new Error(
      `Pull from ${hostId} would exceed server sync budget (${budget.projectedCount}/${MAX_SYNC_FILES} files, ${budget.projectedBytes}/${MAX_SYNC_TOTAL_BYTES} bytes); aborting without modifying server source/`,
    );
  }
}

export function buildPushWriteSpecs(
  pushWrites: readonly PushWrite[],
  extraConflictPushes: readonly string[],
  snapshotManifest: SyncManifest,
): PushWriteSpec[] {
  const specs: PushWriteSpec[] = [];
  const seen = new Set<string>();
  for (const op of pushWrites) {
    seen.add(op.path);
    specs.push({
      path: op.path,
      expectedSha256: op.expectedHostSha256,
      expectedExecutable: snapshotManifest[op.path]?.executable ?? null,
    });
  }
  for (const conflictPath of extraConflictPushes) {
    if (seen.has(conflictPath)) continue;
    seen.add(conflictPath);
    specs.push({
      path: conflictPath,
      expectedSha256: snapshotManifest[conflictPath]?.sha256 ?? null,
      expectedExecutable: snapshotManifest[conflictPath]?.executable ?? null,
    });
  }
  return specs;
}

/**
 * Computes the new base manifest: only advances paths that actually converged,
 * and never drops excluded (symlink/oversized) or conflicted entries from base.
 */
export function computeNextBase(args: {
  serverAfterPull: SyncManifest;
  hostFinal: SyncManifest;
  base: SyncManifest;
  pushConflicts: ReadonlySet<string>;
  excludedHostPaths: readonly string[];
  excludedServerPaths: readonly string[];
}): SyncManifest {
  const {
    serverAfterPull,
    hostFinal,
    base,
    pushConflicts,
    excludedHostPaths,
    excludedServerPaths,
  } = args;
  const nextBase: SyncManifest = Object.create(null) as SyncManifest;
  const allKeys = new Set<string>([
    ...Object.keys(serverAfterPull),
    ...Object.keys(hostFinal),
    ...Object.keys(base),
  ]);
  for (const key of allKeys) {
    const keepOldBase =
      pushConflicts.has(key) ||
      isExcludedSyncPath(key, excludedHostPaths) ||
      isExcludedSyncPath(key, excludedServerPaths);
    if (keepOldBase) {
      if (Object.hasOwn(base, key)) nextBase[key] = base[key]!;
      continue;
    }
    const s = Object.hasOwn(serverAfterPull, key) ? serverAfterPull[key] : undefined;
    const h = Object.hasOwn(hostFinal, key) ? hostFinal[key] : undefined;
    if (sameDigest(s, h)) {
      if (s) nextBase[key] = s;
    } else if (Object.hasOwn(base, key)) {
      nextBase[key] = base[key]!;
    }
  }
  return nextBase;
}
