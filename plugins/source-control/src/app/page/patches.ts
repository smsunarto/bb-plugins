/**
 * File patches of one Change at one revision. A revision is immutable, so a
 * patch read once is kept for the page's life and never read again. Files
 * ask for their patch as they near the viewport; the asks of one task are
 * batched into `changePatches` calls of at most 40 paths.
 *
 * Each store belongs to one (ChangeKey, revision): a late answer for Change
 * A lands in A's store and can never draw in B's pane.
 */
import { useRpc } from "@get-bb/plugin-sdk/app";
import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { describeProblem, type FilePatch } from "../../core/change.ts";
import type { ChangeKey } from "../../core/ids.ts";
import type { ReviewRevision } from "../../core/review.ts";
import type { sourceControlContract } from "../../contract/rpc.ts";

export const PATCH_BATCH = 40;
/** Files larger than this fetch alone so they never starve sibling files of the 1.5 MB diff cap. */
export const LARGE_FILE_LINES = 1_500;
/** Maximum concurrent `changePatches` batches per store. */
export const MAX_CONCURRENT_BATCHES = 2;
/** Revisions kept at once; the least recently opened goes first. */
const KEPT = 24;
/** UTF-8 patch text budget across all cached stores, excluding object overhead. */
export const PATCH_BYTE_BUDGET = 16 * 1024 * 1024;

export type PatchEntry =
  | { state: "loading" }
  /** Null when the read had no patch for the path. */
  | { state: "ready"; file: FilePatch | null }
  | { state: "failed"; message: string };

type Read = (
  paths: string[],
) => Promise<
  | { ok: true; value: { files: FilePatch[] } }
  | { ok: false; problem: Parameters<typeof describeProblem>[0] }
>;

const encoder = new TextEncoder();
function entryBytes(entry: PatchEntry | undefined): number {
  return entry?.state === "ready" && entry.file ? encoder.encode(entry.file.patch).byteLength : 0;
}

export class PatchStore {
  private readonly entries = new Map<string, PatchEntry>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly queue = new Set<string>();
  private readonly largeQueue = new Set<string>();
  private readonly pendingBatches: string[][] = [];
  private scheduled = false;
  private inFlight = 0;
  private storedBytes = 0;
  private readonly onGrow?: (store: PatchStore) => void;
  read: Read;

  constructor(read: Read, onGrow?: (store: PatchStore) => void) {
    this.read = read;
    this.onGrow = onGrow;
  }

  setRead(read: Read): void {
    this.read = read;
  }

  get bytes(): number {
    return this.storedBytes;
  }

  get(path: string): PatchEntry | undefined {
    return this.entries.get(path);
  }

  subscribe(path: string, listener: () => void): () => void {
    let set = this.listeners.get(path);
    if (!set) this.listeners.set(path, (set = new Set()));
    // The same callback can mount again before an older cleanup runs.
    const subscription = () => listener();
    set.add(subscription);
    return () => {
      if (set.delete(subscription) && set.size === 0) this.listeners.delete(path);
    };
  }

  /**
   * Ask for a path's patch. Ready and loading paths are not asked again; a failed one is.
   * Large files (`large = true`) flush in a dedicated batch of 1 so they cannot trigger
   * `MAX_PATCH_CHARS` truncation on sibling files.
   */
  request(path: string, large = false): void {
    const entry = this.entries.get(path);
    if (entry && entry.state !== "failed") return;
    this.set(path, { state: "loading" });
    if (large) this.largeQueue.add(path);
    else this.queue.add(path);
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => this.flush());
  }

  /** Evicts oldest ready entries with no active subscribers until `bytes <= maxBytes`. */
  evictUnobserved(maxBytes: number): void {
    if (this.storedBytes <= maxBytes) return;
    for (const [path, entry] of this.entries) {
      if (this.storedBytes <= maxBytes) break;
      if (entry.state !== "ready") continue;
      if ((this.listeners.get(path)?.size ?? 0) > 0) continue;
      this.storedBytes -= entryBytes(entry);
      this.entries.delete(path);
    }
  }

  private set(path: string, entry: PatchEntry) {
    const prev = this.entries.get(path);
    this.storedBytes += entryBytes(entry) - entryBytes(prev);
    // Refresh insertion order for ready entries so oldest entries evict first.
    if (prev !== undefined) this.entries.delete(path);
    this.entries.set(path, entry);
    for (const listener of this.listeners.get(path) ?? []) listener();
  }

  private flush() {
    this.scheduled = false;
    const paths = [...this.queue];
    const largePaths = [...this.largeQueue];
    this.queue.clear();
    this.largeQueue.clear();
    for (let index = 0; index < paths.length; index += PATCH_BATCH) {
      this.pendingBatches.push(paths.slice(index, index + PATCH_BATCH));
    }
    for (const path of largePaths) {
      this.pendingBatches.push([path]);
    }
    this.drain();
  }

  private drain() {
    while (this.inFlight < MAX_CONCURRENT_BATCHES && this.pendingBatches.length > 0) {
      const batch = this.pendingBatches.shift()!;
      this.inFlight += 1;
      void this.load(batch).finally(() => {
        this.inFlight -= 1;
        this.drain();
      });
    }
  }

  private async load(batch: string[]) {
    try {
      const answer = await this.read(batch);
      if (!answer.ok) {
        const message = describeProblem(answer.problem);
        for (const path of batch) this.set(path, { state: "failed", message });
        return;
      }
      const byPath = new Map(answer.value.files.map((file) => [file.path, file]));
      for (const path of batch) this.set(path, { state: "ready", file: byPath.get(path) ?? null });
      this.onGrow?.(this);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The request failed.";
      for (const path of batch) this.set(path, { state: "failed", message });
    }
  }
}

const stores = new Map<string, PatchStore>();

function enforceBudget(active: PatchStore, budget = PATCH_BYTE_BUDGET): void {
  let total = 0;
  for (const store of stores.values()) total += store.bytes;
  if (total <= budget) return;
  for (const [id, store] of stores) {
    if (total <= budget || stores.size <= 1) break;
    if (store === active) continue;
    total -= store.bytes;
    stores.delete(id);
  }
  if (total > budget) {
    active.evictUnobserved(budget);
  }
}

/** The revision's identity: what makes two patch reads the same read. */
export function revisionId(key: ChangeKey, revision: ReviewRevision): string {
  return JSON.stringify([key, revision.head, revision.base, revision.source]);
}

/** Only for tests. */
export function resetPatchStores(): void {
  stores.clear();
}

/** Only for tests: inspects currently cached stores. */
export function cachedPatchStoreCount(): number {
  return stores.size;
}

export function usePatchStore(key: ChangeKey, revision: ReviewRevision): PatchStore {
  const rpc = useRpc<typeof sourceControlContract>();
  const id = revisionId(key, revision);
  const read = useCallback<Read>(
    (paths) => {
      const parsed = JSON.parse(id) as [ChangeKey, string, string, ReviewRevision["source"]];
      const at: ReviewRevision = { head: parsed[1], base: parsed[2], source: parsed[3] };
      return rpc.call("changePatches", { key: parsed[0], revision: at, paths });
    },
    [id, rpc],
  );
  const store = useMemo(() => {
    let found = stores.get(id);
    if (!found) {
      found = new PatchStore(read, (grown) => enforceBudget(grown));
      stores.set(id, found);
    }
    return found;
  }, [id, read]);
  // Refresh the reader and apply LRU/budget eviction outside render so render stays idempotent.
  useLayoutEffect(() => {
    store.setRead(read);
    if (stores.get(id) === store) {
      stores.delete(id);
      stores.set(id, store);
    } else {
      stores.set(id, store);
    }
    while (stores.size > KEPT) stores.delete(stores.keys().next().value!);
    enforceBudget(store);
  }, [id, store, read]);
  return store;
}

export function usePatch(store: PatchStore, path: string): PatchEntry | undefined {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(path, listener),
    [store, path],
  );
  const get = useCallback(() => store.get(path), [store, path]);
  return useSyncExternalStore(subscribe, get, get);
}
