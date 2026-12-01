/**
 * The settles a user has made, owned outside any mounted list.
 *
 * A settle is accepted at the click and drawn from then on, so it must
 * outlive the list that took it: Settings replaces the sidebar, a phone's
 * drawer closes, and a second list (the drawer beside the sidebar) may draw
 * the same settles. One store per bb client holds the queue, the held
 * un-settles and the unarchives already sent; every mounted list and the
 * phone header read it, and whichever mounts a runner first starts the next
 * Archive. `start` claims a settle atomically, so two runners never start the
 * same one.
 *
 * The phase logic is lib/optimistic-settles; this module only keeps state and
 * tells subscribers when it changes.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import {
  addSettle,
  beginSettle,
  landedUndos,
  listThreads,
  nextRunnable,
  reconcileSettles,
  unsettlePending,
  type Listing,
  type PendingSettle,
} from "./optimistic-settles";

export interface SettleSnapshot {
  settles: readonly PendingSettle[];
  /** The clock the settles were last read against; phases are drawn on it. */
  at: number;
}

interface ConfigClient {
  system: { config(options?: { signal?: AbortSignal }): Promise<unknown> };
}

export class SettleStore {
  private snapshot: SettleSnapshot = { settles: [], at: 0 };
  private readonly listeners = new Set<() => void>();
  private readonly sentUndos = new Set<string>();
  private readonly expired: PendingSettle[] = [];
  private confirmsRequested = false;
  /**
   * bb's "confirm before archiving" setting, or null until it is read. bb
   * asks only about a cascade, and only with this on; while unknown, a
   * cascade's settle waits for bb as if it might ask.
   */
  confirms: boolean | null = null;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SettleSnapshot => this.snapshot;

  /** Reads bb's confirmation setting once for this client. */
  loadConfirms(client: ConfigClient): void {
    if (this.confirmsRequested) return;
    this.confirmsRequested = true;
    void client.system.config().then(
      (config) => {
        const value = (config as { generalSettings?: { confirmThreadArchive?: unknown } })
          .generalSettings?.confirmThreadArchive;
        if (typeof value === "boolean") this.confirms = value;
        return undefined;
      },
      () => undefined,
    );
  }

  /**
   * Publishes `settles` read at `at`. The clock steps only with a change, or
   * when `step` asks for it at a deadline, so reading the list never loops.
   */
  private commit(settles: readonly PendingSettle[], at: number, step = true): void {
    const current = this.snapshot;
    const clock = Math.max(current.at, at);
    if (settles === current.settles && (!step || clock === current.at)) return;
    this.snapshot = { settles, at: clock };
    for (const listener of this.listeners) listener();
  }

  /** Accepts a settle of `threadId` as `threads` list it. False when there is nothing to settle. */
  settle(threads: readonly PluginSidebarThread[], threadId: string, at: number): boolean {
    const entry = beginSettle(threads, threadId, at, this.confirms);
    if (entry === null) return false;
    this.sentUndos.delete(threadId);
    const listing = listThreads(threads);
    const { settles, expired } = reconcileSettles(this.snapshot.settles, listing, at);
    this.expired.push(...expired);
    this.commit(addSettle(settles, entry, listing, at), at);
    return true;
  }

  /**
   * Takes back a settle the store still draws. False when none draws the
   * thread, so the caller unarchives it itself.
   */
  unsettle(threadId: string, at: number): boolean {
    const next = unsettlePending(this.snapshot.settles, threadId);
    if (next === null) return false;
    this.sentUndos.delete(threadId);
    this.commit(next, at);
    return true;
  }

  /**
   * Claims `rootId`'s turn: true once, for the runner that should start its
   * Archive now. False when it is not the next settle, or another holds the
   * queue.
   */
  start(rootId: string, listing: Listing, at: number): boolean {
    const next = nextRunnable(this.snapshot.settles, listing, at);
    if (next === undefined || next.rootId !== rootId) return false;
    this.commit(
      this.snapshot.settles.map((entry) => (entry === next ? { ...entry, startedAt: at } : entry)),
      at,
    );
    return true;
  }

  /** Ends a settle bb's Archive cannot take, so its row draws as bb lists it. */
  drop(rootId: string, at: number): void {
    const settles = this.snapshot.settles;
    const next = settles.filter((entry) => entry.rootId !== rootId);
    if (next.length !== settles.length) this.commit(next, at);
  }

  /**
   * Reads the settles against `listing` at `at`. `step` moves the clock even
   * when nothing changed: a deadline passed.
   */
  reconcile(listing: Listing, at: number, step = false): void {
    const { settles, expired } = reconcileSettles(this.snapshot.settles, listing, at);
    this.expired.push(...expired);
    this.commit(settles, at, step);
  }

  /** Masked settles that ran out their plan deadline without bb's write, each returned once. */
  takeExpired(): PendingSettle[] {
    return this.expired.splice(0);
  }

  /** Held un-settles whose archive has landed, each returned once to unarchive. */
  takeLandedUndos(listing: Listing): string[] {
    const due: string[] = [];
    for (const threadId of landedUndos(this.snapshot.settles, listing)) {
      if (this.sentUndos.has(threadId)) continue;
      this.sentUndos.add(threadId);
      due.push(threadId);
    }
    return due;
  }
}

const stores = new WeakMap<object, SettleStore>();

/** The settle store for one bb client: the same for every list it mounts. */
export function settleStoreFor(client: object): SettleStore {
  let store = stores.get(client);
  if (store === undefined) {
    store = new SettleStore();
    stores.set(client, store);
  }
  return store;
}
