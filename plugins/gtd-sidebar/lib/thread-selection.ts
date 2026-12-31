import { createStore } from "zustand/vanilla";

const NONE: ReadonlySet<string> = new Set();

export interface SelectionKeys {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

/**
 * The threads selected in the list, by bb's own keys (its thread list's
 * `ThreadSelectionStore`): Shift-click takes the range from the last selected
 * row or the open thread, Cmd/Ctrl-Shift-click adds or removes one, any other
 * click clears. A project's or group's header stands for all its threads.
 *
 * One rule covers the rows, the menu and the ranges: a thread is selected
 * while it is picked and the list holds it. The selection keeps the picks, and
 * `store` has the answer. Rows select their own part of it, so a change draws
 * only the rows that joined or left.
 */
export class ThreadSelection {
  readonly store = createStore<{ ids: ReadonlySet<string> }>(() => ({ ids: NONE }));
  private picked = new Set<string>();
  /**
   * Picks an action has run on. They may leave the list and come back when it
   * fails, so they stay picked while they are off it.
   */
  private readonly acted = new Set<string>();
  /** What the next range starts from: one thread, or a header's threads. */
  private anchor: readonly string[] = [];
  /** Each thread's place in the list as drawn. */
  private places: ReadonlyMap<string, number> = new Map();
  private order: readonly string[] = [];
  private openThreadId: string | null = null;
  /** Counts the user's own changes, so an action that ends late leaves a newer selection alone. */
  private edits = 0;

  get ids(): ReadonlySet<string> {
    return this.store.getState().ids;
  }

  /** Takes the list as drawn: a thread no longer on it leaves the selection. */
  follow(order: readonly string[], openThreadId: string | null): void {
    this.openThreadId = openThreadId;
    if (order === this.order) return;
    this.order = order;
    this.places = new Map(order.map((id, place) => [id, place]));
    for (const id of this.picked) {
      if (!this.places.has(id) && !this.acted.has(id)) this.picked.delete(id);
    }
    this.publish();
  }

  /** Answers a click on a row or header; returns whether the click was a selection. */
  click(targets: readonly string[], keys: SelectionKeys): boolean {
    if (!keys.shiftKey) {
      this.clear();
      return false;
    }
    const open = this.openThreadId === null ? [] : [this.openThreadId];
    if (keys.metaKey || keys.ctrlKey) {
      const next = new Set(this.ids);
      if (next.size === 0) for (const id of open) if (this.places.has(id)) next.add(id);
      const remove = targets.every((id) => next.has(id));
      for (const id of targets) {
        if (remove) next.delete(id);
        else next.add(id);
      }
      this.anchor = targets;
      this.pick(this.order.filter((id) => next.has(id)));
      return true;
    }
    // An old place counts only while something is selected.
    if (this.ids.size === 0 || this.span(this.anchor) === null) this.anchor = open;
    if (this.span(this.anchor) === null) this.anchor = targets;
    const from = this.span(this.anchor);
    const to = this.span(targets);
    this.pick(
      from === null || to === null
        ? targets
        : this.order.slice(Math.min(from[0], to[0]), Math.max(from[1], to[1]) + 1),
    );
    return true;
  }

  clear(): void {
    this.anchor = [];
    this.pick([]);
  }

  /**
   * Runs `action` on `ids`. After it only the ones it returns stay picked:
   * those it did not change, selected again once their rows are back. A
   * selection the user has changed since then is theirs and stays.
   */
  async run(ids: readonly string[], action: () => Promise<readonly string[]>): Promise<void> {
    const { edits } = this;
    for (const id of ids) this.acted.add(id);
    const kept = new Set(await action());
    if (edits !== this.edits) return;
    for (const id of ids) {
      if (kept.has(id)) continue;
      this.picked.delete(id);
      this.acted.delete(id);
    }
    this.publish();
  }

  /** The user's own choice, in place of what was picked. */
  private pick(ids: readonly string[]): void {
    this.edits += 1;
    this.acted.clear();
    this.picked = new Set(ids);
    this.publish();
  }

  /** The first and last place of `targets` in the list, or null when none is on it. */
  private span(targets: readonly string[]): [number, number] | null {
    let span: [number, number] | null = null;
    for (const id of targets) {
      const place = this.places.get(id);
      if (place === undefined) continue;
      span = span === null ? [place, place] : [Math.min(span[0], place), Math.max(span[1], place)];
    }
    return span;
  }

  private publish(): void {
    const ids = new Set([...this.picked].filter((id) => this.places.has(id)));
    if (ids.size === this.ids.size && [...ids].every((id) => this.ids.has(id))) return;
    this.store.setState({ ids });
  }
}
