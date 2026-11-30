/** How long a snooze toast shows before Sonner closes it, unless hovered. */
export const SNOOZE_TOAST_MS = 4_000;

/**
 * How long a snooze's Undo stays on offer. Sonner holds a hovered or
 * backgrounded toast open past its duration, so the ledger closes the toast
 * once this passes: an Undo on screen always has its entry.
 */
export const UNDO_WINDOW_MS = SNOOZE_TOAST_MS + 10_000;

interface Entry {
  threadId: string;
  family: ReadonlySet<string>;
  wrote: Promise<boolean>;
  /** Whether its toast still offers Undo. */
  offered: boolean;
  /** Whether its toast is still its thread's newest snooze toast. */
  latest: boolean;
}

/** One snooze's place in the ledger, from its click until its window ends. */
export interface SnoozeUndo {
  /**
   * Takes the toast's Undo. Returns whether the wake should still be sent, to
   * run on the Undo's turn in the write queue; null when the Undo is no longer
   * on offer.
   */
  undo(): (() => Promise<boolean>) | null;
  /**
   * The snooze wrote nothing, so its Undo is withdrawn. Returns whether its
   * toast is still the thread's newest, the place to say why.
   */
  fail(): boolean;
}

/**
 * The snoozes a toast Undo is weighed against.
 *
 * An Undo wakes its family once its own snooze wrote, unless a later snooze
 * of an overlapping family, clicked before the Undo, also wrote. A snooze
 * clicked after the Undo queues behind it and parks the family again itself.
 *
 * Each snooze is kept for `UNDO_WINDOW_MS` from its click, whatever happens
 * to its toast. Every window has the same length, so a snooze clicked after
 * an open Undo's own snooze is still kept when that Undo is taken.
 */
export class SnoozeUndos {
  #entries: Entry[] = [];
  readonly #timers = new Set<ReturnType<typeof setTimeout>>();

  /**
   * Records a snooze on its click. `wrote` resolves once the write answers:
   * true when it parked the family, false when it was refused or failed. The
   * snooze replaces the same thread's toast, whose Undo is withdrawn. When
   * the window ends with the Undo still on offer, `onExpire` closes the toast.
   */
  add(
    threadId: string,
    family: Iterable<string>,
    wrote: Promise<boolean>,
    onExpire: () => void,
  ): SnoozeUndo {
    const replaced = this.#entries.find((entry) => entry.latest && entry.threadId === threadId);
    if (replaced) replaced.latest = replaced.offered = false;
    const entry: Entry = { threadId, family: new Set(family), wrote, offered: true, latest: true };
    this.#entries.push(entry);
    const timer = setTimeout(() => {
      this.#timers.delete(timer);
      this.#entries = this.#entries.filter((other) => other !== entry);
      if (!entry.offered) return;
      entry.offered = false;
      onExpire();
    }, UNDO_WINDOW_MS);
    this.#timers.add(timer);
    return {
      undo: () => this.#undo(entry),
      fail: () => {
        entry.offered = false;
        return entry.latest;
      },
    };
  }

  /** Forgets every snooze and stops their windows, when the sidebar unmounts. */
  dispose() {
    for (const timer of this.#timers) clearTimeout(timer);
    this.#timers.clear();
    this.#entries = [];
  }

  #undo(entry: Entry): (() => Promise<boolean>) | null {
    if (!entry.offered) return null;
    entry.offered = false;
    const later = this.#entries
      .slice(this.#entries.indexOf(entry) + 1)
      .filter((other) => [...other.family].some((id) => entry.family.has(id)));
    // The later snoozes sit ahead of the Undo in the queue, so they have
    // answered by the time this runs.
    return async () =>
      (await entry.wrote) && !(await Promise.all(later.map((other) => other.wrote))).includes(true);
  }
}
