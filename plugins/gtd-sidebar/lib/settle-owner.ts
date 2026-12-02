/**
 * The owner of instant settles (lib/optimistic-settles) for one bb client.
 * It lives outside React, one per window, so a settle survives the list
 * unmounting and a second mount sees the same requests.
 *
 * A thread has at most one request at a time. While one is under way, its
 * Settle and Un-settle wait (`isBusy`), so there is no queue of choices to
 * reconcile: each row draws bb's answer. A failed or lost answer is checked
 * against bb, and the row draws what bb then reports.
 */
import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { SettleEntry, SettleState } from "./optimistic-settles";

export interface SettleBb {
  /** bb's "confirm before archiving" setting as the server has it now; null when unread. */
  archiveConfirms(): Promise<boolean | null>;
  /** Whether bb's own data says the thread's archive touches it alone; false when unread. */
  isPlain(threadId: string): Promise<boolean>;
  /** bb's archive: the ids it archived, empty when the thread already was. */
  archive(threadId: string): Promise<readonly string[]>;
  unarchive(threadId: string): Promise<void>;
  /** Whether bb has the thread archived now; null when unread. */
  isArchived(threadId: string): Promise<boolean | null>;
}

export interface SettleNotices {
  /** This window's archive changed bb: Undo restores exactly `archivedIds`. */
  archived(threadId: string, archivedIds: readonly string[], title: string): void;
  /** bb still has the thread where it was before the request. */
  failed(request: "archive" | "unarchive", title: string, error: unknown): void;
  /** The settle went to bb's Archive after every list unmounted, so it never started. */
  notStarted(title: string): void;
}

/** A mounted list: bb's list entries as it sees them, and bb's own Archive. */
export interface SettleView {
  listed(threadId: string): PluginSidebarThread | undefined;
  native(thread: PluginSidebarThread): void;
}

export class SettleOwner {
  private entries: ReadonlyMap<string, SettleEntry> = new Map();
  private readonly listeners = new Set<() => void>();
  private readonly views: SettleView[] = [];

  constructor(
    private readonly bb: SettleBb,
    private readonly notices: SettleNotices,
    private readonly now: () => number = Date.now,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** The settles; a new map after every change. */
  readonly snapshot = (): ReadonlyMap<string, SettleEntry> => this.entries;

  /** Registers a mounted list; returns its unmount. */
  attach(view: SettleView): () => void {
    this.views.push(view);
    return () => {
      const index = this.views.indexOf(view);
      if (index >= 0) this.views.splice(index, 1);
    };
  }

  /** A request for the thread is under way, so its Settle and Un-settle wait. */
  isBusy(threadId: string): boolean {
    const entry = this.entries.get(threadId);
    return entry !== undefined && entry.phase !== "answered";
  }

  /** The thread is leaving the list here: its settle is being checked or drawn. */
  isSettling(threadId: string): boolean {
    const entry = this.entries.get(threadId);
    return entry !== undefined && (entry.phase === "checking" || entry.draw === "archived");
  }

  /**
   * Settles `thread`. A `candidate` (a plain thread by the list, not open)
   * reads bb's setting and data first, and only a plain thread with
   * confirmation off is archived here; everything else runs bb's Archive.
   */
  settle(thread: PluginSidebarThread, candidate: boolean): void {
    if (this.isBusy(thread.id)) return;
    if (!candidate) {
      this.runNative(thread);
      return;
    }
    this.write({
      threadId: thread.id,
      phase: "checking",
      draw: "archived",
      settledAt: this.now(),
      baseline: undefined,
    });
    void this.check(thread);
  }

  /** Un-settles a thread bb has archived. */
  unsettle(thread: PluginSidebarThread): void {
    if (this.isBusy(thread.id)) return;
    void this.send(thread.id, "unarchive", thread.displayTitle, [thread.id]);
  }

  /** Undo of this window's archive: restores every thread it archived. */
  undo(threadId: string, archivedIds: readonly string[], title: string): void {
    if (this.isBusy(threadId)) return;
    void this.send(threadId, "unarchive", title, archivedIds);
  }

  /** Ends the settles bb's list has sent a newer entry for. */
  prune(listed: (threadId: string) => PluginSidebarThread | undefined): void {
    const ended = [...this.entries.values()].filter(
      (entry) => entry.phase === "answered" && listed(entry.threadId) !== entry.baseline,
    );
    if (ended.length === 0) return;
    const next = new Map(this.entries);
    for (const entry of ended) next.delete(entry.threadId);
    this.publish(next);
  }

  private async check(thread: PluginSidebarThread): Promise<void> {
    const [confirms, plain] = await Promise.all([
      this.bb.archiveConfirms(),
      this.bb.isPlain(thread.id),
    ]);
    if (confirms !== false || !plain) {
      this.remove(thread.id);
      this.runNative(thread);
      return;
    }
    await this.send(thread.id, "archive", thread.displayTitle, [thread.id]);
  }

  private runNative(thread: PluginSidebarThread): void {
    const view = this.views.at(-1);
    if (view === undefined) this.notices.notStarted(thread.displayTitle);
    else view.native(thread);
  }

  private async send(
    threadId: string,
    request: "archive" | "unarchive",
    title: string,
    threadIds: readonly string[],
  ): Promise<void> {
    const draw: SettleState = request === "archive" ? "archived" : "active";
    this.write({
      threadId,
      phase: "sending",
      draw,
      settledAt: this.entries.get(threadId)?.settledAt ?? this.now(),
      baseline: this.listed(threadId),
    });
    let archivedIds: readonly string[] = [];
    try {
      if (request === "archive") archivedIds = await this.bb.archive(threadId);
      // bb's own Undo restores in reverse, children before their parent.
      else for (const id of [...threadIds].reverse()) await this.bb.unarchive(id);
    } catch (error) {
      await this.reread(threadId, request, title, error);
      return;
    }
    this.answer(threadId, draw);
    // Empty when another client archived it first: not this window's to undo.
    if (archivedIds.includes(threadId)) this.notices.archived(threadId, archivedIds, title);
  }

  /** A failed or lost answer: draw what bb reports now, and say so when it is unchanged. */
  private async reread(
    threadId: string,
    request: "archive" | "unarchive",
    title: string,
    error: unknown,
  ): Promise<void> {
    const archived = await this.bb.isArchived(threadId);
    if (archived === null) {
      this.remove(threadId);
      this.notices.failed(request, title, error);
      return;
    }
    const entry = this.entries.get(threadId);
    if (entry !== undefined) {
      this.write({
        ...entry,
        phase: "answered",
        draw: archived ? "archived" : "active",
        baseline: this.listed(threadId),
      });
    }
    if (archived !== (request === "archive")) this.notices.failed(request, title, error);
  }

  private answer(threadId: string, draw: SettleState): void {
    const entry = this.entries.get(threadId);
    if (entry !== undefined) this.write({ ...entry, phase: "answered", draw });
  }

  private listed(threadId: string): PluginSidebarThread | undefined {
    return this.views.at(-1)?.listed(threadId);
  }

  private write(entry: SettleEntry): void {
    this.publish(new Map(this.entries).set(entry.threadId, entry));
  }

  private remove(threadId: string): void {
    const next = new Map(this.entries);
    next.delete(threadId);
    this.publish(next);
  }

  private publish(entries: ReadonlyMap<string, SettleEntry>): void {
    this.entries = entries;
    for (const listener of this.listeners) listener();
  }
}
