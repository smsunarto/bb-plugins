import type { ExperimentalHostClient } from "@get-bb/plugin-sdk";
import type { hostContract, hostSignals } from "../../contract/host.ts";
import { throwIfAborted } from "../../core/abort.ts";
import type {
  FetchedHostFile,
  ClassifiedPulls,
  PushWriteSpec,
  PushDeleteSpec,
} from "../../core/pulls.ts";
import type { PushDelete, PushWrite } from "../../core/reconcile.ts";
import {
  conflictPathFor,
  conflictTimestamp,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  sha256Bytes,
  WRITE_BATCH_BYTES,
  type SyncManifest,
} from "../../core/sync-paths.ts";
import {
  deleteSyncFileAndPrune,
  readSyncFile,
  writeSyncFileAtomic,
} from "../../files/sync-tree.ts";

export type HostClient = ExperimentalHostClient<typeof hostContract, typeof hostSignals>;

export type SyncLogger = {
  warn(message: string): void;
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
