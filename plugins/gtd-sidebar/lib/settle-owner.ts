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
  /** The threads under `thread` that bb archived with it, parents first. */
  archivedWith(thread: PluginSidebarThread): Promise<readonly string[]>;
  /** Whether bb has the thread archived now; null when unread. */
  isArchived(threadId: string): Promise<boolean | null>;
}

export interface SettleNotices {
  /** This window's archive changed bb: Undo restores exactly `archivedIds`. */
  archived(threadId: string, archivedIds: readonly string[], title: string): void;
  /** bb still has the thread active after its archive failed. */
  failed(title: string, error: unknown): void;
  /**
   * Some threads stayed archived after an un-settle or Undo: the thread
   * itself (`thread`) and/or `others` archived with it.
   */
  notRestored(title: string, stayed: { thread: boolean; others: number }, error: unknown): void;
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
    if (!candidate || thread.providerId === "devin-cloud") {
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

  /** Un-settles a thread bb has archived. Answers whether it came back. */
  async unsettle(thread: PluginSidebarThread): Promise<boolean> {
    if (this.isBusy(thread.id)) return false;
    this.sendRestore(thread.id);
    return this.restore(thread.id, thread.displayTitle, [thread.id]);
  }

  /**
   * Un-settles a family from Archived: the thread and those archived with it.
   * Answers whether the thread came back.
   */
  async unarchiveFamily(thread: PluginSidebarThread): Promise<boolean> {
    const { id, displayTitle: title } = thread;
    if (this.isBusy(id)) return false;
    this.sendRestore(id);
    let others: readonly string[];
    try {
      others = await this.bb.archivedWith(thread);
    } catch (error) {
      this.remove(id);
      this.notices.notRestored(title, { thread: true, others: 0 }, error);
      return false;
    }
    // `restore` goes last to first: a subthread comes back under its parent.
    return this.restore(id, title, [id, ...others].reverse());
  }

  /** Undo of this window's archive: restores every thread it archived. */
  undo(threadId: string, archivedIds: readonly string[], title: string): void {
    if (this.isBusy(threadId)) return;
    this.sendRestore(threadId);
    void this.restore(threadId, title, archivedIds);
  }

  /**
   * Ends the settles bb's list now agrees with. A newer entry that still
   * disagrees with bb's answer may be news (another client's restore) or a
   * change that landed before the archive (a rename): bb's archived state
   * for the thread decides, and the row draws it.
   */
  prune(listed: (threadId: string) => PluginSidebarThread | undefined): void {
    const next = new Map(this.entries);
    const recheck: SettleEntry[] = [];
    for (const entry of this.entries.values()) {
      if (entry.phase !== "answered" || entry.rechecking === true) continue;
      const current = listed(entry.threadId);
      if (current === entry.baseline) continue;
      if (current === undefined || current.isArchived === (entry.draw === "archived")) {
        next.delete(entry.threadId);
      } else {
        const pending = { ...entry, baseline: current, rechecking: true };
        next.set(entry.threadId, pending);
        recheck.push(pending);
      }
    }
    if (next.size === this.entries.size && recheck.length === 0) return;
    this.publish(next);
    for (const pending of recheck) void this.recheck(pending);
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
    await this.send(thread.id, thread.displayTitle);
  }

  private runNative(thread: PluginSidebarThread): void {
    const view = this.views.at(-1);
    if (view === undefined) this.notices.notStarted(thread.displayTitle);
    else view.native(thread);
  }

  private async recheck(entry: SettleEntry): Promise<void> {
    const { threadId } = entry;
    const archived = await this.bb.isArchived(threadId);
    // Undo can start a second check for the same thread before the first returns.
    if (this.entries.get(threadId) !== entry) return;
    // Unreadable, or bb agrees with its list: the row draws from the list.
    if (archived === null || archived === entry.baseline?.isArchived) {
      this.remove(threadId);
      return;
    }
    this.write({ ...entry, draw: archived ? "archived" : "active", rechecking: false });
  }

  private async send(threadId: string, title: string): Promise<void> {
    this.write({
      threadId,
      phase: "sending",
      draw: "archived",
      settledAt: this.entries.get(threadId)?.settledAt ?? this.now(),
      baseline: this.listed(threadId),
    });
    let archivedIds: readonly string[];
    try {
      archivedIds = await this.bb.archive(threadId);
    } catch (error) {
      await this.reread(threadId, title, error);
      return;
    }
    this.answer(threadId, "archived");
    // Empty when another client archived it first: not this window's to undo.
    if (archivedIds.includes(threadId)) this.notices.archived(threadId, archivedIds, title);
  }

  private sendRestore(threadId: string): void {
    this.write({
      threadId,
      phase: "sending",
      draw: "active",
      settledAt: this.entries.get(threadId)?.settledAt ?? this.now(),
      baseline: this.listed(threadId),
    });
  }

  /**
   * Unarchives `threadIds` in bb's own Undo order, children before their
   * parent, trying each even after one fails. Each failure is checked
   * against bb, and one message names what stayed archived. Answers whether
   * `threadId` itself came back.
   */
  private async restore(
    threadId: string,
    title: string,
    threadIds: readonly string[],
  ): Promise<boolean> {
    const failed: string[] = [];
    let firstError: unknown;
    for (const id of [...threadIds].reverse()) {
      try {
        await this.bb.unarchive(id);
      } catch (error) {
        failed.push(id);
        firstError ??= error;
      }
    }
    if (failed.length === 0) {
      this.answer(threadId, "active");
      return true;
    }
    const states = await Promise.all(failed.map((id) => this.bb.isArchived(id)));
    // Unreadable counts as still archived: the message must not claim more.
    const stayed = failed.filter((_, index) => states[index] !== false);
    const root = states[failed.indexOf(threadId)];
    if (root === null) this.remove(threadId);
    else if (root === true) this.drawReported(threadId, true);
    else this.answer(threadId, "active");
    if (stayed.length > 0) {
      const thread = stayed.includes(threadId);
      this.notices.notRestored(
        title,
        { thread, others: stayed.length - (thread ? 1 : 0) },
        firstError,
      );
    }
    return !stayed.includes(threadId);
  }

  /** A failed or lost answer: draw what bb reports now, and say so when it is unchanged. */
  private async reread(threadId: string, title: string, error: unknown): Promise<void> {
    const archived = await this.bb.isArchived(threadId);
    if (archived === null) {
      this.remove(threadId);
      this.notices.failed(title, error);
      return;
    }
    this.drawReported(threadId, archived);
    if (!archived) this.notices.failed(title, error);
  }

  private answer(threadId: string, draw: SettleState): void {
    const entry = this.entries.get(threadId);
    if (entry !== undefined) this.write({ ...entry, phase: "answered", draw });
  }

  /** Draws what bb reported for the thread, held against bb's list as it is now. */
  private drawReported(threadId: string, archived: boolean): void {
    const entry = this.entries.get(threadId);
    if (entry === undefined) return;
    this.write({
      ...entry,
      phase: "answered",
      draw: archived ? "archived" : "active",
      baseline: this.listed(threadId),
    });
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
