import { Store } from "../store";

const MAX_KEYS = 200;

export function promptSuggestionKey(threadId: string, turnKey: string): string {
  return `${threadId}\u0000${turnKey}`;
}

/**
 * Dismissed suggestions, keyed by thread and turn, shared by every mounted composer and kept
 * across remounts (adapted from T3 Code's usePromptSuggestion.ts).
 */
export class DismissedSuggestions extends Store {
  #keys: ReadonlySet<string> = new Set();

  readonly keys = (): ReadonlySet<string> => this.#keys;

  add(key: string): void {
    if (this.#keys.has(key)) return;
    // Sets keep insertion order, so the oldest go first.
    this.#keys = new Set([...this.#keys, key].slice(-MAX_KEYS));
    this.changed();
  }
}
