// What Changes and Commits first showed in a reply, kept in plugin storage so
// an old reply keeps meaning what it meant. Keyed by the thread, the reply's
// block (the runtime's `blockKey`) and the request, so a block that streamed
// through `Changes()` before settling on `Changes("uncommitted")` never shows
// one as the other.
import { createHash } from "node:crypto";
import type {
  ChangesView,
  CommitsView,
  FilePatch,
  ProjectFailure,
  ProjectRequest,
} from "../../core/components/project/project";

/** BB's kv rows hold at most 256 KB; leave room for the envelope. */
export const SNAPSHOT_BYTES = 240_000;

/** One file's patch larger than this is not kept: it would crowd out every other file's. */
export const PATCH_BYTES = 96_000;

const VERSION = 1;

/** The part of plugin storage snapshots use (`bb.storage.kv`). */
export interface SnapshotStorage {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

interface Envelope<K extends string, V> {
  readonly v: number;
  readonly kind: K;
  readonly threadId: string;
  readonly view: V;
}

export function snapshotKey(threadId: string, blockKey: string, request: ProjectRequest): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([blockKey, request]))
    .digest("base64url")
    .slice(0, 32);
  return `snapshot:${threadId}:${digest}`;
}

/** What a value takes in storage, as counted against SNAPSHOT_BYTES. */
export function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value));
}

/**
 * `view` cut to what fits in one storage row: every file's row if they fit
 * (else the first ones, marked truncated), then whole patches in file order
 * while they fit. A file whose patch isn't kept says so when opened.
 */
export function fitChanges(
  view: ChangesView,
  patches: readonly FilePatch[],
  maxBytes = SNAPSHOT_BYTES,
): ChangesView {
  let used = bytes({ ...view, files: [], patches: [] });
  let files = view.files;
  let listTruncated = view.listTruncated;
  let fileBytes = 0;
  for (let index = 0; index < view.files.length; index++) {
    const size = bytes(view.files[index]) + 1;
    if (used + fileBytes + size > maxBytes) {
      files = view.files.slice(0, index);
      listTruncated = true;
      break;
    }
    fileBytes += size;
  }
  used += fileBytes;
  const byPath = new Map(patches.map((patch) => [patch.path, patch]));
  const kept: FilePatch[] = [];
  for (const file of files) {
    const patch = byPath.get(file.path);
    if (patch === undefined) continue;
    const size = bytes(patch) + 1;
    if (size > PATCH_BYTES || used + size > maxBytes) continue;
    kept.push(patch);
    used += size;
  }
  return { ...view, files, listTruncated, patches: kept, livePatches: false, stored: true };
}

/** Share cold reads. A refresh takes ownership immediately, even when a
 * checkout read is slow. Only writes already handed to storage have to finish
 * before a replacement can be saved, and only for this exact block. */
function reader<V extends ChangesView | CommitsView>(
  storage: SnapshotStorage,
  kind: "changes" | "commits",
) {
  const reads = new Map<string, Promise<V | ProjectFailure>>();
  const writes = new Map<string, Promise<void>>();
  return function snapshot(
    key: string,
    threadId: string,
    refresh: boolean,
    live: () => Promise<V | ProjectFailure>,
  ) {
    const pending = reads.get(key);
    if (pending && !refresh) return pending;
    const run = async () => {
      if (!refresh) {
        await writes.get(key)?.catch(() => undefined);
        const saved = await storage.get<Envelope<typeof kind, V>>(key).catch(() => undefined);
        if (saved?.v === VERSION && saved.kind === kind && saved.threadId === threadId)
          return saved.view;
      }
      const view = await live();
      if (!view.ok) return view;
      await writes.get(key)?.catch(() => undefined);
      if (reads.get(key) !== job) return { ...view, stored: false };
      const write = storage.set(key, { v: VERSION, kind, threadId, view });
      writes.set(key, write);
      try {
        await write;
      } finally {
        writes.delete(key);
      }
      return view;
    };
    const job: Promise<V | ProjectFailure> = run().finally(() => {
      if (reads.get(key) === job) reads.delete(key);
    });
    reads.set(key, job);
    return job;
  };
}

export function createSnapshots(storage: SnapshotStorage) {
  return {
    changes: reader<ChangesView>(storage, "changes"),
    commits: reader<CommitsView>(storage, "commits"),
  };
}
