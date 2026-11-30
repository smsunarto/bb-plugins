interface Entry {
  threadId: string;
  family: ReadonlySet<string>;
  wrote: Promise<boolean>;
  /** Whether its toast still offers Undo. */
  open: boolean;
}

/** One snooze's place in the ledger, from its click until its Undo is gone. */
export interface SnoozeUndo {
  /** Its toast closed or lost its Undo. Safe to call again. */
  close(): void;
  /**
   * Takes the toast's Undo and closes it. Returns whether the wake should
   * still be sent, to run on the Undo's turn in the write queue; null when
   * the Undo was already gone.
   */
  undo(): (() => Promise<boolean>) | null;
}

/**
 * The snoozes a toast Undo is weighed against.
 *
 * An Undo wakes its family once its own snooze wrote, unless a later snooze
 * of an overlapping family, clicked before the Undo, also wrote. A snooze
 * clicked after the Undo queues behind it and parks the family again itself.
 *
 * A snooze is kept while its own Undo can be clicked or while an older
 * snooze's can, and dropped after that.
 */
export class SnoozeUndos {
  readonly #entries: Entry[] = [];

  /**
   * Records a snooze on its click. `wrote` resolves once the write answers:
   * true when it parked the family, false when it was refused or failed. The
   * snooze replaces the same thread's toast, so that toast's Undo closes.
   */
  add(threadId: string, family: Iterable<string>, wrote: Promise<boolean>): SnoozeUndo {
    const replaced = this.#entries.find((entry) => entry.open && entry.threadId === threadId);
    if (replaced) this.#close(replaced);
    const entry: Entry = { threadId, family: new Set(family), wrote, open: true };
    this.#entries.push(entry);
    return { close: () => this.#close(entry), undo: () => this.#undo(entry) };
  }

  /** How many snoozes are kept. */
  get size(): number {
    return this.#entries.length;
  }

  #undo(entry: Entry): (() => Promise<boolean>) | null {
    if (!entry.open) return null;
    // Every snooze after an open one is still kept.
    const later = this.#entries
      .slice(this.#entries.indexOf(entry) + 1)
      .filter((other) => [...other.family].some((id) => entry.family.has(id)));
    this.#close(entry);
    // The later snoozes sit ahead of the Undo in the queue, so they have
    // answered by the time this runs.
    return async () =>
      (await entry.wrote) && !(await Promise.all(later.map((other) => other.wrote))).includes(true);
  }

  #close(entry: Entry) {
    entry.open = false;
    while (this.#entries[0]?.open === false) this.#entries.shift();
  }
}
