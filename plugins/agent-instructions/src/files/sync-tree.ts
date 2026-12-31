import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { throwIfAborted } from "../core/abort.ts";
import {
  SYNC_ROOTS,
  type SyncRoot,
  INIT_SYNC_ROOTS,
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_FILES,
  MAX_SYNC_TOTAL_BYTES,
  MAX_SYNC_PATH_BYTES,
  type FileDigest,
  type SyncManifest,
  type WalkResult,
  sha256Bytes,
  isIgnoredEntryName,
  isSafeSyncPath,
} from "../core/sync-paths.ts";
import { DEFAULT_SYNC_IO_CONCURRENCY, runWithConcurrency } from "./batches.ts";
import { errorCode, isMissing, isMissingOrNotDir, isSymlinkLoop } from "./errno.ts";

export type WalkStatCacheEntry = {
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  mode: number;
  digest: FileDigest;
};

export type WalkStatCache = Map<string, WalkStatCacheEntry>;

export class SymlinkRefusedError extends Error {
  constructor(path: string) {
    super(`Refusing to follow symlink at ${path}`);
    this.name = "SymlinkRefusedError";
  }
}

export class FileTooLargeError extends Error {
  constructor(path: string) {
    super(`${path} exceeds the ${MAX_SYNC_FILE_BYTES}-byte sync limit`);
    this.name = "FileTooLargeError";
  }
}
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * Ensures `root` exists and verifies that no existing segment along `relPath`
 * is a symlink. Returns the resolved absolute target path confined inside `root`.
 */
export async function resolveSafeSyncPath(
  root: string,
  relPath: string,
  options: { createRoot?: boolean } = {},
): Promise<string> {
  if (!isSafeSyncPath(relPath)) throw new Error(`Invalid sync path: ${JSON.stringify(relPath)}`);
  if (options.createRoot) await mkdir(root, { recursive: true });
  const realRoot = await realpath(root);
  const segments = relPath.split("/");
  let current = realRoot;
  for (const segment of segments) {
    current = join(current, segment);
    try {
      const st = await lstat(current);
      if (st.isSymbolicLink()) throw new SymlinkRefusedError(relPath);
    } catch (error) {
      if (isMissing(error)) break;
      throw error;
    }
  }
  const resolved = join(realRoot, ...segments);
  if (!resolved.startsWith(realRoot + sep))
    throw new Error(`Sync path escapes root: ${JSON.stringify(relPath)}`);
  return resolved;
}

/**
 * Opens `absPath` with `O_NOFOLLOW | O_NONBLOCK`, validates it is a regular file,
 * and reads at most `MAX_SYNC_FILE_BYTES` bytes without a TOCTOU symlink or size race.
 */
async function readRegularFileNoFollow(
  absPath: string,
  relPath: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; executable: boolean; sha256: string } | null> {
  throwIfAborted(signal);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(absPath, flags);
  } catch (error) {
    if (isSymlinkLoop(error)) throw new SymlinkRefusedError(relPath);
    if (isMissingOrNotDir(error)) return null;
    if (errorCode(error) === "EISDIR") return null;
    throw error;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    if (st.size > MAX_SYNC_FILE_BYTES) throw new FileTooLargeError(relPath);

    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(Math.max(st.size, 4096), READ_CHUNK_BYTES));
    while (true) {
      throwIfAborted(signal);
      const { bytesRead } = await handle.read(scratch, 0, scratch.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_SYNC_FILE_BYTES) throw new FileTooLargeError(relPath);
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
    }
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    return {
      bytes,
      executable: (st.mode & 0o111) !== 0,
      sha256: sha256Bytes(bytes),
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

type FileProbe =
  | { kind: "skip" }
  | { kind: "symlink"; rel: string }
  | { kind: "tooLarge"; rel: string }
  | { kind: "ok"; rel: string; digest: FileDigest; cacheEntry?: WalkStatCacheEntry };

type WalkState = {
  manifest: SyncManifest;
  symlinks: string[];
  tooLarge: string[];
  statCache: WalkStatCache | undefined;
  seenCacheKeys: Set<string> | null;
  signal: AbortSignal | undefined;
  concurrency: number;
  count: number;
  totalBytes: number;
  truncated: boolean;
};

async function probeSyncFile(
  abs: string,
  rel: string,
  statCache: WalkStatCache | undefined,
  signal: AbortSignal | undefined,
): Promise<FileProbe> {
  throwIfAborted(signal);
  let st;
  try {
    st = await lstat(abs);
  } catch (error) {
    if (isMissingOrNotDir(error)) return { kind: "skip" };
    throw error;
  }
  if (st.isSymbolicLink()) return { kind: "symlink", rel };
  if (!st.isFile()) return { kind: "skip" };
  if (st.size > MAX_SYNC_FILE_BYTES) return { kind: "tooLarge", rel };

  const cached = statCache?.get(rel);
  if (
    cached &&
    cached.ino === st.ino &&
    cached.size === st.size &&
    cached.mtimeMs === st.mtimeMs &&
    cached.ctimeMs === st.ctimeMs &&
    cached.mode === st.mode
  ) {
    return { kind: "ok", rel, digest: cached.digest };
  }

  let read;
  try {
    read = await readRegularFileNoFollow(abs, rel, signal);
  } catch (error) {
    if (error instanceof SymlinkRefusedError) return { kind: "symlink", rel };
    if (error instanceof FileTooLargeError) return { kind: "tooLarge", rel };
    throw error;
  }
  if (read === null) return { kind: "skip" };
  const digest: FileDigest = {
    sha256: read.sha256,
    executable: read.executable,
    size: read.bytes.length,
  };
  return {
    kind: "ok",
    rel,
    digest,
    ...(statCache
      ? {
          cacheEntry: {
            ino: st.ino,
            size: st.size,
            mtimeMs: st.mtimeMs,
            ctimeMs: st.ctimeMs,
            mode: st.mode,
            digest,
          },
        }
      : {}),
  };
}

function partitionWalkEntries(
  absDir: string,
  relPrefix: string,
  entries: readonly {
    name: string;
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  }[],
  symlinks: string[],
): {
  subDirs: Array<{ abs: string; rel: string }>;
  fileEntries: Array<{ abs: string; rel: string }>;
} {
  const subDirs: Array<{ abs: string; rel: string }> = [];
  const fileEntries: Array<{ abs: string; rel: string }> = [];
  for (const entry of entries) {
    if (isIgnoredEntryName(entry.name)) continue;
    const rel = `${relPrefix}/${entry.name}`;
    const abs = join(absDir, entry.name);
    if (entry.isSymbolicLink()) {
      symlinks.push(rel);
      continue;
    }
    if (entry.isDirectory()) {
      if (Buffer.byteLength(rel, "utf8") < MAX_SYNC_PATH_BYTES) {
        subDirs.push({ abs, rel });
      }
      continue;
    }
    if (entry.isFile() && isSafeSyncPath(rel)) {
      fileEntries.push({ abs, rel });
    }
  }
  return { subDirs, fileEntries };
}

function recordProbedOutcomes(
  state: WalkState,
  probed: readonly (FileProbe | undefined)[],
): boolean {
  for (const outcome of probed) {
    if (!outcome || outcome.kind === "skip") continue;
    if (outcome.kind === "symlink") {
      state.symlinks.push(outcome.rel);
      continue;
    }
    if (outcome.kind === "tooLarge") {
      state.tooLarge.push(outcome.rel);
      continue;
    }
    if (
      state.count >= MAX_SYNC_FILES ||
      state.totalBytes + outcome.digest.size > MAX_SYNC_TOTAL_BYTES
    ) {
      state.truncated = true;
      return false;
    }
    state.manifest[outcome.rel] = outcome.digest;
    if (state.statCache) {
      if (outcome.cacheEntry) state.statCache.set(outcome.rel, outcome.cacheEntry);
      state.seenCacheKeys?.add(outcome.rel);
    }
    state.count++;
    state.totalBytes += outcome.digest.size;
  }
  return true;
}

async function walkSyncDirectory(
  state: WalkState,
  absDir: string,
  relPrefix: string,
): Promise<void> {
  throwIfAborted(state.signal);
  if (state.truncated) return;
  if (Buffer.byteLength(relPrefix, "utf8") >= MAX_SYNC_PATH_BYTES) return;
  let entries;
  try {
    entries = await readdir(absDir, { withFileTypes: true });
  } catch (error) {
    if (isMissingOrNotDir(error)) return;
    throw error;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const { subDirs, fileEntries } = partitionWalkEntries(absDir, relPrefix, entries, state.symlinks);
  const chunkSize = state.concurrency * 4;
  for (let offset = 0; offset < fileEntries.length; offset += chunkSize) {
    throwIfAborted(state.signal);
    if (state.truncated) return;
    const chunk = fileEntries.slice(offset, offset + chunkSize);
    const probed = Array.from<FileProbe | undefined>({ length: chunk.length });
    await runWithConcurrency(
      chunk,
      state.concurrency,
      async (item, idx) => {
        probed[idx] = await probeSyncFile(item.abs, item.rel, state.statCache, state.signal);
      },
      state.signal,
    );
    if (!recordProbedOutcomes(state, probed)) return;
  }

  for (const subDir of subDirs) {
    throwIfAborted(state.signal);
    if (state.truncated) return;
    await walkSyncDirectory(state, subDir.abs, subDir.rel);
  }
}

async function walkTopRoot(state: WalkState, realRoot: string, top: SyncRoot): Promise<void> {
  const absTop = join(realRoot, top);
  let st;
  try {
    st = await lstat(absTop);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  if (st.isSymbolicLink()) {
    state.symlinks.push(top);
    return;
  }
  if (st.isDirectory()) await walkSyncDirectory(state, absTop, top);
}

function pruneWalkStatCache(
  statCache: WalkStatCache | undefined,
  seenCacheKeys: ReadonlySet<string> | null,
  truncated: boolean,
): void {
  if (!statCache || !seenCacheKeys || truncated) return;
  for (const key of statCache.keys()) {
    if (!seenCacheKeys.has(key)) statCache.delete(key);
  }
}

/**
 * Walks `root` across the synced folders without following symlinks.
 * Supports an optional per-path stat cache to avoid re-hashing unchanged files,
 * bounded-parallel stat/hash I/O, abort cancellation, and enforces file count
 * (`MAX_SYNC_FILES`) and total byte (`MAX_SYNC_TOTAL_BYTES`) budgets.
 */
export async function walkSyncTree(
  root: string,
  options: { statCache?: WalkStatCache; signal?: AbortSignal; concurrency?: number } = {},
): Promise<WalkResult> {
  const { statCache, signal } = options;
  const concurrency = Math.max(1, options.concurrency ?? DEFAULT_SYNC_IO_CONCURRENCY);
  throwIfAborted(signal);

  const state: WalkState = {
    manifest: Object.create(null) as SyncManifest,
    symlinks: [],
    tooLarge: [],
    statCache,
    seenCacheKeys: statCache ? new Set<string>() : null,
    signal,
    concurrency,
    count: 0,
    totalBytes: 0,
    truncated: false,
  };

  let realRoot: string;
  try {
    realRoot = await realpath(root);
  } catch (error) {
    if (isMissing(error)) {
      statCache?.clear();
      return {
        manifest: state.manifest,
        symlinks: state.symlinks,
        tooLarge: state.tooLarge,
        truncated: false,
      };
    }
    throw error;
  }

  for (const top of SYNC_ROOTS) {
    throwIfAborted(signal);
    if (state.truncated) break;
    await walkTopRoot(state, realRoot, top);
  }

  pruneWalkStatCache(statCache, state.seenCacheKeys, state.truncated);

  return {
    manifest: state.manifest,
    symlinks: state.symlinks,
    tooLarge: state.tooLarge,
    truncated: state.truncated,
  };
}

/** Reads one synced file safely without following symlinks. Returns null when missing. */
export async function readSyncFile(
  root: string,
  relPath: string,
): Promise<{ bytes: Buffer; executable: boolean; sha256: string } | null> {
  let abs: string;
  try {
    abs = await resolveSafeSyncPath(root, relPath);
  } catch (error) {
    if (isMissingOrNotDir(error)) return null;
    throw error;
  }
  return readRegularFileNoFollow(abs, relPath);
}

/** Writes one synced file atomically via `tmpDir` + `rename`, refusing symlinks. */
export async function writeSyncFileAtomic(
  root: string,
  tmpDir: string,
  relPath: string,
  bytes: Uint8Array,
  executable: boolean,
): Promise<{ sha256: string; size: number }> {
  if (bytes.length > MAX_SYNC_FILE_BYTES) throw new FileTooLargeError(relPath);
  const abs = await resolveSafeSyncPath(root, relPath, { createRoot: true });
  const parent = dirname(abs);
  await mkdir(parent, { recursive: true });
  const realRoot = await realpath(root);
  const realParent = await realpath(parent);
  if (realParent !== realRoot && !realParent.startsWith(realRoot + sep))
    throw new Error(`Sync parent escapes root: ${JSON.stringify(relPath)}`);

  // Re-verify the target path itself is not a symlink right before rename.
  try {
    const existing = await lstat(abs);
    if (existing.isSymbolicLink()) throw new SymlinkRefusedError(relPath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }

  await mkdir(tmpDir, { recursive: true });
  const staged = join(tmpDir, `.sync-tmp-${randomBytes(6).toString("hex")}`);
  await writeFile(staged, bytes);
  try {
    await chmod(staged, executable ? 0o755 : 0o644);
    await rename(staged, abs);
  } catch (error) {
    await unlink(staged).catch(() => undefined);
    throw error;
  }
  return { sha256: sha256Bytes(bytes), size: bytes.length };
}

/** Deletes one synced file and prunes empty subdirectories below its top-level root. */
export async function deleteSyncFileAndPrune(root: string, relPath: string): Promise<boolean> {
  let abs: string;
  try {
    abs = await resolveSafeSyncPath(root, relPath);
  } catch (error) {
    if (isMissingOrNotDir(error)) return false;
    throw error;
  }
  let deleted = false;
  try {
    const st = await lstat(abs);
    if (st.isSymbolicLink()) throw new SymlinkRefusedError(relPath);
    if (st.isFile()) {
      await unlink(abs);
      deleted = true;
    }
  } catch (error) {
    if (!isMissingOrNotDir(error)) throw error;
  }
  // Prune empty directories below the top-level root (`instructions/`, `rules/`, `skills/`, `conflicts/`).
  const realRoot = await realpath(root).catch(() => null);
  if (realRoot) {
    const topDir = join(realRoot, relPath.split("/")[0]!);
    let dir = dirname(abs);
    while (dir !== topDir && dir.startsWith(topDir + sep)) {
      try {
        await rmdir(dir);
      } catch {
        break;
      }
      dir = dirname(dir);
    }
  }
  return deleted;
}

/** Ensures the standard empty top-level folders exist in `root`. */
export async function ensureSourceFolders(root: string): Promise<void> {
  await mkdir(root, { recursive: true });
  for (const name of INIT_SYNC_ROOTS) await mkdir(join(root, name), { recursive: true });
}
