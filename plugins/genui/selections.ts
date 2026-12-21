import { z } from "zod";
import { isModelState, type ModelState } from "./core/modelState";

export const selectionInput = z.object({
  threadId: z.string().min(1).max(128),
  block: z.string().min(1).max(512),
  client: z.string().min(1).max(80),
  revision: z.number().int().positive(),
  values: z.custom<ModelState>(isModelState),
});

export const selectionSnapshot = selectionInput.pick({ block: true, values: true }).extend({
  updatedAt: z.number(),
});

type Update = z.infer<typeof selectionInput>;
type Snapshot = { values: ModelState; updatedAt: number; revisions: Map<string, number> };

const TTL = 24 * 60 * 60 * 1000;
const MAX_THREADS = 256;
const MAX_BLOCKS = 4;
const MAX_CLIENTS_PER_BLOCK = 64;

function trimOldest<T>(items: Map<string, T>, limit: number) {
  if (items.size <= limit) return;
  const oldest = items.keys().next();
  if (!oldest.done) items.delete(oldest.value);
}

/** Recent selections are session context, never thread history or a new turn. */
export class Selections {
  private readonly threads = new Map<string, Map<string, Snapshot>>();

  clear(threadId?: string) {
    if (threadId === undefined) this.threads.clear();
    else this.threads.delete(threadId);
  }

  update({ threadId, block, client, revision, values }: Update): boolean {
    const recent = this.threads.get(threadId) ?? new Map<string, Snapshot>();
    const old = recent.get(block);
    const now = Date.now();
    const revisions = old && old.updatedAt >= now - TTL ? old.revisions : new Map<string, number>();
    if ((revisions.get(client) ?? 0) >= revision) return false;
    // Other windows can replace the visible value without resetting this
    // client's sequence. Bound the metadata as clients come and go.
    revisions.delete(client);
    revisions.set(client, revision);
    trimOldest(revisions, MAX_CLIENTS_PER_BLOCK);
    // Retain an empty snapshot as a tombstone against late updates.
    recent.delete(block);
    recent.set(block, { revisions, values, updatedAt: now });
    trimOldest(recent, MAX_BLOCKS);
    this.threads.delete(threadId);
    this.threads.set(threadId, recent);
    trimOldest(this.threads, MAX_THREADS);
    return true;
  }

  read(threadId: string) {
    const recent = this.threads.get(threadId);
    if (!recent) return [];
    const cutoff = Date.now() - TTL;
    const snapshots = [];
    for (const [block, { values, updatedAt }] of recent) {
      if (updatedAt < cutoff) recent.delete(block);
      else if (Object.keys(values).length) snapshots.push({ block, updatedAt, values });
    }
    return snapshots.reverse();
  }
}
