import { createStore } from "zustand/vanilla";

const NONE: ReadonlySet<string> = new Set();

export interface SelectionKeys {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

/**
 * The threads selected in the list, by bb's own keys (its thread list's
 * `ThreadSelectionStore`): Shift-click takes the range from the last clicked
 * row or the open thread, Cmd/Ctrl-Shift-click adds or removes one, any other
 * click clears. A project's or group's header stands for all its threads.
 *
 * Rows select their own answer out of `store`, so a change draws only the
 * rows that joined or left.
 */
export class ThreadSelection {
  readonly store = createStore<{ ids: ReadonlySet<string> }>(() => ({ ids: NONE }));
  /** What the next range starts from: one thread, or a header's threads. */
  private anchor: readonly string[] | null = null;
  private order: readonly string[] = [];
  private openThreadId: string | null = null;
  /** Threads an action runs on. They may leave the list and come back if it fails. */
  private readonly held = new Set<string>();

  get ids(): ReadonlySet<string> {
    return this.store.getState().ids;
  }

  /** Takes the list as drawn: a thread no longer on it leaves the selection. */
  follow(order: readonly string[], openThreadId: string | null): void {
    this.openThreadId = openThreadId;
    if (order === this.order) return;
    this.order = order;
    if (this.ids.size === 0) return;
    const listed = new Set(order);
    this.keep((id) => listed.has(id) || this.held.has(id));
  }

  /** Answers a click on a row or header; returns whether the click was a selection. */
  click(targets: readonly string[], keys: SelectionKeys): boolean {
    if (!keys.shiftKey) {
      this.anchor = targets;
      this.replace(NONE);
      return false;
    }
    const open = this.openThreadId === null ? null : [this.openThreadId];
    if (keys.metaKey || keys.ctrlKey) {
      const next = new Set(this.ids);
      if (next.size === 0 && open !== null && this.order.includes(open[0]!)) next.add(open[0]!);
      const remove = targets.every((id) => next.has(id));
      for (const id of targets) {
        if (remove) next.delete(id);
        else next.add(id);
      }
      this.anchor = targets;
      this.replace(new Set(this.order.filter((id) => next.has(id))));
      return true;
    }
    const from = this.span(this.anchor ?? open ?? targets);
    const to = this.span(targets);
    if (from === null || to === null) {
      this.anchor = targets;
      this.replace(new Set(targets));
      return true;
    }
    this.anchor ??= open ?? targets;
    this.replace(new Set(this.order.slice(Math.min(from[0], to[0]), Math.max(from[1], to[1]) + 1)));
    return true;
  }

  clear(): void {
    this.anchor = null;
    this.replace(NONE);
  }

  /**
   * Runs `action` on `ids`. They stay selected while it moves them on and off
   * the list, and after it only the ones it returns do: those it did not change.
   */
  async run(ids: readonly string[], action: () => Promise<readonly string[]>): Promise<void> {
    for (const id of ids) this.held.add(id);
    const kept = await action();
    for (const id of ids) this.held.delete(id);
    const done = new Set(ids);
    for (const id of kept) done.delete(id);
    this.keep((id) => !done.has(id));
  }

  /** The first and last place of `targets` in the list, or null when none is on it. */
  private span(targets: readonly string[]): [number, number] | null {
    const places = targets.map((id) => this.order.indexOf(id)).filter((place) => place !== -1);
    return places.length === 0 ? null : [Math.min(...places), Math.max(...places)];
  }

  private keep(test: (id: string) => boolean): void {
    if (this.anchor !== null) {
      const anchor = this.anchor.filter(test);
      this.anchor = anchor.length === 0 ? null : anchor;
    }
    this.replace(new Set([...this.ids].filter(test)));
  }

  private replace(ids: ReadonlySet<string>): void {
    if (ids.size === this.ids.size && [...ids].every((id) => this.ids.has(id))) return;
    this.store.setState({ ids });
  }
}
