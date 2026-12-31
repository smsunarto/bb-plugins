// What a reader last picked in a thread's UI, for the agent's ui_state tool.
// Held in memory only, and only while the shareSelections setting is on.
import { Context, Effect, Layer } from "effect";
import type { SelectionInput, SelectionSnapshot } from "../contract/selections";
import { selectionsTag } from "../contract/tags";
import type { ModelState } from "../core/reply/modelState";
import { Bb, type CallFailed } from "./bb";
import { Settings } from "./settings";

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

  update({ threadId, block, client, revision, values }: SelectionInput): boolean {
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

  read(threadId: string): SelectionSnapshot[] {
    const recent = this.threads.get(threadId);
    if (!recent) return [];
    const cutoff = Date.now() - TTL;
    const snapshots: SelectionSnapshot[] = [];
    for (const [block, { values, updatedAt }] of recent) {
      if (updatedAt < cutoff) recent.delete(block);
      else if (Object.keys(values).length) snapshots.push({ block, updatedAt, values });
    }
    return snapshots.reverse();
  }
}

export class SharedSelections extends Context.Service<
  SharedSelections,
  {
    /** The thread's selections, newest first; none while sharing is off. */
    readonly read: (
      threadId: string,
    ) => Effect.Effect<
      { readonly enabled: boolean; readonly selections: SelectionSnapshot[] },
      CallFailed
    >;
    /** Whether the update was taken: not while sharing is off, nor when a newer one arrived first. */
    readonly update: (input: SelectionInput) => Effect.Effect<boolean, CallFailed>;
    readonly clear: (threadId: string) => void;
  }
>()("genui/server/SharedSelections") {
  static readonly layer = Layer.effect(
    SharedSelections,
    Effect.gen(function* () {
      const settings = yield* Settings;
      const { rpc } = yield* Bb;
      const held = new Selections();
      /** The thread's open blocks say what is shared. */
      const changed = (threadId: string) => rpc.experimental_invalidate([selectionsTag(threadId)]);
      settings.onShareSelections((on) => {
        if (!on) held.clear();
      });
      return SharedSelections.of({
        read: (threadId) =>
          Effect.map(settings.shareSelections, (enabled) => ({
            enabled,
            selections: enabled ? held.read(threadId) : [],
          })),
        update: (input) =>
          Effect.map(settings.shareSelections, (enabled) => {
            const taken = enabled && held.update(input);
            if (taken) changed(input.threadId);
            return taken;
          }),
        clear: (threadId) => {
          held.clear(threadId);
          changed(threadId);
        },
      });
    }),
  );
}
