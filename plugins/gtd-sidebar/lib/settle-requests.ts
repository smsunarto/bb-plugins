/**
 * The archive and unarchive requests behind instant settles
 * (lib/optimistic-settles). It belongs to one mounted list, but holds no React
 * state: an answer that arrives after the list unmounts still sends the
 * request the user's last choice needs, and a toast's Undo still reaches bb.
 */
import { nextRequest, type PendingSettle, type SettleState } from "./optimistic-settles";

export interface SettleApi {
  /** bb's archive: the ids it archived, empty when the thread already was. */
  archive(threadId: string): Promise<readonly string[]>;
  unarchive(threadId: string): Promise<void>;
}

export interface SettleEvents {
  /** This window's archive changed the thread: Undo is this window's to offer. */
  archived(threadId: string): void;
  /** A request failed while it was still the user's last choice. */
  failed(threadId: string, request: "archive" | "unarchive", error: unknown): void;
  /** The pending settles changed. */
  changed(): void;
}

export class SettleRequests {
  private settles = new Map<string, PendingSettle>();

  constructor(
    private readonly api: SettleApi,
    private readonly events: SettleEvents,
  ) {}

  /** The pending settles; a new map after every change. */
  get current(): ReadonlyMap<string, PendingSettle> {
    return this.settles;
  }

  has(threadId: string): boolean {
    return this.settles.has(threadId);
  }

  /** Settles a thread bb lists as active. */
  settle(threadId: string, now: number): void {
    const settle = this.settles.get(threadId);
    this.write(
      settle === undefined
        ? { threadId, settledAt: now, intent: "archived", reported: "active", sending: false }
        : { ...settle, intent: "archived" },
    );
    this.pump(threadId);
  }

  /** Un-settles a pending settle. False when none is pending for the thread. */
  unsettle(threadId: string): boolean {
    const settle = this.settles.get(threadId);
    if (settle === undefined) return false;
    this.write({ ...settle, intent: "active" });
    this.pump(threadId);
    return true;
  }

  /** Undo of this window's archive, whether or not its settle is still pending. */
  undo(threadId: string, now: number): void {
    if (this.unsettle(threadId)) return;
    this.write({
      threadId,
      settledAt: now,
      intent: "active",
      reported: "archived",
      sending: false,
    });
    this.pump(threadId);
  }

  /** Ends the settles `isSettled` says bb's list has caught up with. */
  prune(isSettled: (settle: PendingSettle) => boolean): void {
    const ended = [...this.settles.values()].filter(isSettled);
    if (ended.length === 0) return;
    const next = new Map(this.settles);
    for (const settle of ended) next.delete(settle.threadId);
    this.settles = next;
    this.events.changed();
  }

  private write(settle: PendingSettle): void {
    this.settles = new Map(this.settles).set(settle.threadId, settle);
    this.events.changed();
  }

  private drop(threadId: string): void {
    const next = new Map(this.settles);
    next.delete(threadId);
    this.settles = next;
    this.events.changed();
  }

  private answered(threadId: string, reported: SettleState): PendingSettle | undefined {
    const settle = this.settles.get(threadId);
    if (settle === undefined) return undefined;
    const next = { ...settle, reported, sending: false };
    this.write(next);
    return next;
  }

  private pump(threadId: string): void {
    const settle = this.settles.get(threadId);
    if (settle === undefined) return;
    const request = nextRequest(settle);
    if (request === null) return;
    this.write({ ...settle, sending: true });
    void this.send(threadId, request);
  }

  private async send(threadId: string, request: "archive" | "unarchive"): Promise<void> {
    let archivedIds: readonly string[] = [];
    try {
      if (request === "archive") archivedIds = await this.api.archive(threadId);
      else await this.api.unarchive(threadId);
    } catch (error) {
      this.refused(threadId, request, error);
      return;
    }
    const next = this.answered(threadId, request === "archive" ? "archived" : "active");
    // Empty when another client archived it first: not this window's to undo.
    if (request === "archive" && archivedIds.includes(threadId) && next?.intent === "archived") {
      this.events.archived(threadId);
    }
    this.pump(threadId);
  }

  /**
   * A refused request leaves bb where it was. When the user still wants what
   * it asked for, the settle ends with a message and the row draws as bb
   * lists it; otherwise bb already matches the last choice.
   */
  private refused(threadId: string, request: "archive" | "unarchive", error: unknown): void {
    const settle = this.settles.get(threadId);
    if (settle === undefined) return;
    const wanted: SettleState = request === "archive" ? "archived" : "active";
    if (settle.intent === wanted) {
      this.drop(threadId);
      this.events.failed(threadId, request, error);
      return;
    }
    this.write({ ...settle, sending: false });
    this.pump(threadId);
  }
}
