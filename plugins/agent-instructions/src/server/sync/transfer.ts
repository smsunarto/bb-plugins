/** Moves files between the source folder and one machine's mirror, in calls bb's daemon accepts. */
import { Effect } from "effect";
import type { MirrorOps } from "../../contract/mirror.ts";
import type { FetchedHostFile, PushDeleteSpec, PushWriteSpec } from "../../core/pulls.ts";
import {
  MAX_SYNC_FILE_BYTES,
  MAX_SYNC_TOTAL_BYTES,
  sha256Bytes,
  WRITE_BATCH_BYTES,
  type SyncManifest,
} from "../../core/sync-paths.ts";
import { readSyncFile } from "../../files/sync-tree.ts";
import type { HostClient } from "../hosts.ts";
import { attempt, Refused, type CallFailed } from "../plugin-api.ts";

const HOST_CALL_TIMEOUT_MS = 30_000;
/** Files one call names. The contract caps them higher. */
const FILES_PER_CALL = 200;

/** The calls to one machine's mirror. */
export function mirrorOn(client: HostClient, hostId: string) {
  const options = (signal: AbortSignal) => ({ hostId, timeoutMs: HOST_CALL_TIMEOUT_MS, signal });
  return {
    hostId,
    info: attempt((signal) => client.call("mirrorInfo", null, options(signal))),
    /** What the mirror holds; with `watch`, it also starts reporting edits. */
    snapshot: (watch: boolean) =>
      attempt((signal) =>
        client.call(watch ? "mirrorEnsureWatch" : "mirrorSnapshot", null, options(signal)),
      ),
    readFiles: (paths: string[]) =>
      attempt((signal) => client.call("mirrorReadFiles", { paths }, options(signal))),
    applyOps: (ops: MirrorOps) =>
      attempt((signal) => client.call("mirrorApplyOps", ops, options(signal))),
    syncDevin: (input: { agentsMd: string | null; skills: string[] }) =>
      attempt((signal) => client.call("devinSync", input, options(signal))),
  };
}
export type Mirror = ReturnType<typeof mirrorOn>;

/** Why a file the machine sent is not used, or null. */
function unusable(
  file: { path: string; sha256: string },
  bytes: Buffer,
  expected: SyncManifest,
): string | null {
  if (bytes.length > MAX_SYNC_FILE_BYTES) return "exceeds MAX_SYNC_FILE_BYTES; skipping";
  if (sha256Bytes(bytes) !== file.sha256) return "does not match its sha256; skipping";
  const digest = Object.hasOwn(expected, file.path) ? expected[file.path] : undefined;
  return digest?.sha256 === file.sha256
    ? null
    : "changed since snapshot; skipping until next reconcile";
}

/**
 * Reads `paths` from the mirror. Each file must match `expected`, the manifest
 * its plan came from, and all of them together stay within the tree's size
 * limit, so a machine that misbehaves cannot fill the server's memory.
 */
export const fetchFiles = Effect.fnUntraced(function* (
  mirror: Mirror,
  paths: readonly string[],
  expected: SyncManifest,
) {
  const fetched = new Map<string, FetchedHostFile>();
  let remaining = [...paths];
  let total = 0;
  while (remaining.length > 0) {
    const asked = remaining.slice(0, FILES_PER_CALL);
    const { files, missing } = yield* mirror.readFiles(asked);
    // An answer only counts for a path this call asked for. Taking the machine's word that a later
    // one is missing would skip reading it, and so lose an edit that a push then overwrites.
    const wanted = new Set(asked);
    const answered = new Set(missing.filter((path) => wanted.has(path)));
    for (const file of files) {
      if (!wanted.has(file.path)) continue;
      answered.add(file.path);
      const bytes = Buffer.from(file.base64, "base64");
      const reason = unusable(file, bytes, expected);
      if (reason !== null) {
        yield* Effect.logWarning(`sync(${mirror.hostId}): ${file.path} ${reason}`);
        continue;
      }
      total += bytes.length;
      if (total > MAX_SYNC_TOTAL_BYTES)
        return yield* new Refused({
          message: `Mirror pull from ${mirror.hostId} exceeded ${MAX_SYNC_TOTAL_BYTES}-byte total sync budget`,
        });
      fetched.set(file.path, { bytes, executable: file.executable, sha256: file.sha256 });
    }
    const next = remaining.filter((path) => !answered.has(path));
    // An answer about none of these paths would come back the same forever.
    if (next.length === remaining.length) break;
    remaining = next;
  }
  return fetched;
});

type Pushed = {
  /** Files the machine changed meanwhile, which it kept. */
  conflicts: Set<string>;
  /** The mirror after the last call. */
  manifest: SyncManifest | null;
};

/**
 * Applies deletes, then writes, to the mirror. Deletes go first so a file can
 * become a folder and back. Writes are read from `sourceDir` a call at a time,
 * so the whole tree is never in memory.
 */
export const pushFiles = Effect.fnUntraced(function* (
  mirror: Mirror,
  sourceDir: string,
  { writes, deletes }: { writes: readonly PushWriteSpec[]; deletes: readonly PushDeleteSpec[] },
): Effect.fn.Return<Pushed, CallFailed> {
  const pushed: Pushed = { conflicts: new Set(), manifest: null };
  const send = Effect.fnUntraced(function* (ops: MirrorOps) {
    const { conflicts, manifest } = yield* mirror.applyOps(ops);
    for (const path of conflicts) pushed.conflicts.add(path);
    pushed.manifest = manifest ?? pushed.manifest;
  });

  for (let from = 0; from < deletes.length; from += FILES_PER_CALL) {
    const last = writes.length === 0 && from + FILES_PER_CALL >= deletes.length;
    yield* send({
      writes: [],
      deletes: deletes.slice(from, from + FILES_PER_CALL),
      // The walk behind the manifest is only worth its cost on the last call.
      includeManifest: last,
    });
  }
  if (writes.length === 0) return pushed;

  let batch: MirrorOps["writes"] = [];
  let batchBytes = 0;
  for (const spec of writes) {
    const file = yield* attempt(() => readSyncFile(sourceDir, spec.path));
    if (file === null) continue;
    const full = batchBytes + file.bytes.length > WRITE_BATCH_BYTES;
    if (batch.length > 0 && (full || batch.length >= FILES_PER_CALL)) {
      yield* send({ writes: batch, deletes: [], includeManifest: false });
      batch = [];
      batchBytes = 0;
    }
    batch.push({ ...spec, executable: file.executable, base64: file.bytes.toString("base64") });
    batchBytes += file.bytes.length;
  }
  yield* send({ writes: batch, deletes: [], includeManifest: true });
  return pushed;
});
