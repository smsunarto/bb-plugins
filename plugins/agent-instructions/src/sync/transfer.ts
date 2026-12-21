import type { ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type { hostContract, hostSignals } from "../host-contract.ts";
import {
  conflictPathFor,
  conflictTimestamp,
  deleteSyncFileAndPrune,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_FILES,
  MAX_SYNC_TOTAL_BYTES,
  readSyncFile,
  sameDigest,
  sha256Bytes,
  throwIfAborted,
  WRITE_BATCH_BYTES,
  writeSyncFileAtomic,
  type SyncManifest,
} from "./paths.ts";
import {
  isExcludedSyncPath,
  type PushDelete,
  type PushWrite,
  type SyncConflict,
  type SyncPlan,
} from "./reconcile.ts";

export type HostClient = ExperimentalHostClient<typeof hostContract, typeof hostSignals>;

export type SyncLogger = {
  warn(message: string): void;
};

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

export type PushBatchResult = {
  applied: Set<string>;
  conflicts: Set<string>;
  manifest: SyncManifest | null;
};

export const HOST_CALL_TIMEOUT_MS = 30_000;
const MAX_DELETE_BATCH = 200;
const MAX_WRITE_BATCH = 200;

export function hostCallOptions(hostId: string, signal?: AbortSignal) {
  return {
    hostId,
    timeoutMs: HOST_CALL_TIMEOUT_MS,
    ...(signal ? { signal } : {}),
  };
}

/** Bounded semaphore across distinct hosts to keep peak memory and I/O bounded. */
export class HostSlotSemaphore {
  private readonly maxConcurrent: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(maxConcurrent: number) {
    this.maxConcurrent = maxConcurrent;
  }

  async run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    throwIfAborted(signal);
    if (this.active >= this.maxConcurrent) {
      await this.acquire(signal);
    } else {
      this.active++;
    }
    try {
      throwIfAborted(signal);
      return await task();
    } finally {
      // Transfer the permit before the waiter resumes in a later microtask.
      const next = this.waiters.shift();
      if (next) next();
      else this.active--;
    }
  }

  private acquire(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = this.waiters.indexOf(wake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        try {
          throwIfAborted(signal);
        } catch (error) {
          reject(error);
        }
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(wake);
    });
  }
}

function validateFetchedFile(
  hostId: string,
  file: { path: string; base64: string; executable: boolean; sha256: string },
  expectedDigests: SyncManifest,
  log: SyncLogger,
): FetchedHostFile | null {
  const bytes = Buffer.from(file.base64, "base64");
  if (bytes.length > MAX_SYNC_FILE_BYTES) {
    log.warn(`sync(${hostId}): ${file.path} exceeds MAX_SYNC_FILE_BYTES; skipping`);
    return null;
  }
  if (sha256Bytes(bytes) !== file.sha256) {
    log.warn(`sync(${hostId}): sha256 mismatch on ${file.path}; skipping`);
    return null;
  }
  const expected = Object.hasOwn(expectedDigests, file.path)
    ? expectedDigests[file.path]
    : undefined;
  if (!expected || expected.sha256 !== file.sha256) {
    log.warn(`sync(${hostId}): ${file.path} changed since snapshot; skipping until next reconcile`);
    return null;
  }
  return { bytes, executable: file.executable, sha256: file.sha256 };
}

/**
 * Reads `paths` from `hostId` in bounded batches below the 8 MiB RPC output limit.
 * Enforces per-file `MAX_SYNC_FILE_BYTES`, cumulative `MAX_SYNC_TOTAL_BYTES`, and
 * verifies each file's sha256 against the snapshot manifest so a racing/malicious host
 * cannot exhaust server RAM.
 */
export async function fetchHostFiles(args: {
  host: HostClient;
  hostId: string;
  paths: readonly string[];
  expectedDigests: SyncManifest;
  log: SyncLogger;
  signal?: AbortSignal;
}): Promise<Map<string, FetchedHostFile>> {
  const { host, hostId, paths, expectedDigests, log, signal } = args;
  const result = new Map<string, FetchedHostFile>();
  let remaining = [...paths];
  let totalFetchedBytes = 0;

  while (remaining.length > 0) {
    throwIfAborted(signal);
    const batch = remaining.slice(0, MAX_WRITE_BATCH);
    const batchSet = new Set(batch);
    const response = await host.call(
      "mirrorReadFiles",
      { paths: batch },
      hostCallOptions(hostId, signal),
    );
    const handled = new Set<string>();
    for (const missingPath of response.missing) {
      if (batchSet.has(missingPath)) handled.add(missingPath);
    }
    for (const file of response.files) {
      if (!batchSet.has(file.path)) continue;
      handled.add(file.path);
      const valid = validateFetchedFile(hostId, file, expectedDigests, log);
      if (!valid) continue;
      totalFetchedBytes += valid.bytes.length;
      if (totalFetchedBytes > MAX_SYNC_TOTAL_BYTES) {
        throw new Error(
          `Mirror pull from ${hostId} exceeded ${MAX_SYNC_TOTAL_BYTES}-byte total sync budget`,
        );
      }
      result.set(file.path, valid);
    }
    const nextRemaining = remaining.filter((p) => !handled.has(p));
    if (nextRemaining.length >= remaining.length) break;
    remaining = nextRemaining;
  }
  return result;
}

function chunkArray<T>(items: readonly T[], maxSize: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += maxSize) {
    chunks.push(items.slice(i, i + maxSize));
  }
  return chunks;
}

function mergeApplyOutcome(
  target: PushBatchResult,
  res: { applied: readonly string[]; conflicts: readonly string[]; manifest?: SyncManifest | null },
): void {
  for (const p of res.applied) target.applied.add(p);
  for (const p of res.conflicts) target.conflicts.add(p);
  if (res.manifest) target.manifest = res.manifest;
}

async function sendWriteBatches(args: {
  host: HostClient;
  hostId: string;
  sourceDir: string;
  writeSpecs: readonly PushWriteSpec[];
  outcome: PushBatchResult;
  signal?: AbortSignal;
}): Promise<void> {
  const { host, hostId, sourceDir, writeSpecs, outcome, signal } = args;
  let current: (PushWriteSpec & {
    executable: boolean;
    base64: string;
  })[] = [];
  let currentBytes = 0;

  const flushWrites = async (includeManifest: boolean) => {
    if (current.length === 0 && !includeManifest) return;
    throwIfAborted(signal);
    const res = await host.call(
      "mirrorApplyOps",
      { writes: current, deletes: [], includeManifest },
      hostCallOptions(hostId, signal),
    );
    mergeApplyOutcome(outcome, res);
    current = [];
    currentBytes = 0;
  };

  for (const spec of writeSpecs) {
    throwIfAborted(signal);
    const read = await readSyncFile(sourceDir, spec.path);
    if (!read) continue;
    const wouldOverflow =
      currentBytes + read.bytes.length > WRITE_BATCH_BYTES || current.length >= MAX_WRITE_BATCH;
    if (current.length > 0 && wouldOverflow) {
      await flushWrites(false);
    }
    current.push({
      ...spec,
      executable: read.executable,
      base64: read.bytes.toString("base64"),
    });
    currentBytes += read.bytes.length;
  }
  if (current.length > 0 || outcome.manifest === null) {
    await flushWrites(true);
  }
}

/**
 * Sends push deletes (chunked <= 200) BEFORE push writes (streamed per batch <= WRITE_BATCH_BYTES)
 * with per-file CAS, requesting a final mirror manifest walk only on the last batch.
 */
export async function pushToHost(args: {
  host: HostClient;
  hostId: string;
  sourceDir: string;
  writeSpecs: readonly PushWriteSpec[];
  deletes: readonly PushDeleteSpec[];
  signal?: AbortSignal;
}): Promise<PushBatchResult> {
  const { host, hostId, sourceDir, writeSpecs, deletes, signal } = args;
  const outcome: PushBatchResult = {
    applied: new Set(),
    conflicts: new Set(),
    manifest: null,
  };

  // 1. Send delete batches BEFORE writes so file<->dir swaps never hit ENOTDIR/EISDIR.
  const deleteBatches = chunkArray(deletes, MAX_DELETE_BATCH);
  const hasWrites = writeSpecs.length > 0;
  for (let i = 0; i < deleteBatches.length; i++) {
    throwIfAborted(signal);
    const isLast = !hasWrites && i === deleteBatches.length - 1;
    const res = await host.call(
      "mirrorApplyOps",
      { writes: [], deletes: deleteBatches[i]!, includeManifest: isLast },
      hostCallOptions(hostId, signal),
    );
    mergeApplyOutcome(outcome, res);
  }

  // 2. Read write payloads lazily in bounded batches so we never pin an entire tree in RAM.
  if (hasWrites) {
    await sendWriteBatches({ host, hostId, sourceDir, writeSpecs, outcome, signal });
  }
  return outcome;
}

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

/** Applies classified deletes, writes, and conflict copies into `sourceDir` inside the store lock. */
export async function applyServerPulls(args: {
  sourceDir: string;
  tmpDir: string;
  hostId: string;
  hostSlug: string;
  currentServer: SyncManifest;
  snapshotManifest: SyncManifest;
  classified: ClassifiedPulls;
  log: SyncLogger;
}): Promise<{
  serverMutated: boolean;
  extraConflictPushes: string[];
  racePushWrites: PushWrite[];
  racePushDeletes: PushDelete[];
}> {
  const { sourceDir, tmpDir, hostId, hostSlug, currentServer, snapshotManifest, classified, log } =
    args;
  let serverMutated = false;
  const extraConflictPushes: string[] = [];
  const racePushWrites: PushWrite[] = [];
  const racePushDeletes: PushDelete[] = [];

  // Execute pullDeletes BEFORE pullWrites so file<->directory replacements succeed cleanly.
  for (const del of classified.deletes) {
    if (await deleteSyncFileAndPrune(sourceDir, del.path)) serverMutated = true;
  }
  for (const write of classified.writes) {
    await writeSyncFileAtomic(
      sourceDir,
      tmpDir,
      write.path,
      write.file.bytes,
      write.file.executable,
    );
    serverMutated = true;
  }
  for (const race of classified.raceConflicts) {
    const dest = conflictPathFor(race.path, hostSlug, conflictTimestamp());
    await writeSyncFileAtomic(sourceDir, tmpDir, dest, race.file.bytes, race.file.executable);
    extraConflictPushes.push(dest);
    if (currentServer[race.path]) {
      racePushWrites.push({
        path: race.path,
        expectedHostSha256: snapshotManifest[race.path]?.sha256 ?? null,
      });
    } else if (snapshotManifest[race.path]) {
      racePushDeletes.push({
        path: race.path,
        expectedHostSha256: snapshotManifest[race.path]!.sha256,
      });
    }
    serverMutated = true;
    log.warn(`sync(${hostId}): conflict on ${race.path}; saved host copy to ${dest}`);
  }
  for (const item of classified.planConflicts) {
    await writeSyncFileAtomic(
      sourceDir,
      tmpDir,
      item.conflict.conflictPath,
      item.file.bytes,
      item.file.executable,
    );
    extraConflictPushes.push(item.conflict.conflictPath);
    serverMutated = true;
    log.warn(
      `sync(${hostId}): conflict (${item.conflict.kind}) on ${item.conflict.path}; saved host copy to ${item.conflict.conflictPath}`,
    );
  }
  return { serverMutated, extraConflictPushes, racePushWrites, racePushDeletes };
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
