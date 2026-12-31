/** State the whole window shares, for `useSyncExternalStore`. Each change says so once. */
export class Store {
  readonly #listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    // One entry per call, so a listener registered twice is removed once.
    const entry = () => listener();
    this.#listeners.add(entry);
    return () => {
      this.#listeners.delete(entry);
    };
  };

  protected changed() {
    for (const listener of this.#listeners) listener();
  }
}

/**
 * Where a mounted overlay takes requests from the rest of the window, which bb renders in React
 * roots of its own. Empty while no overlay is mounted.
 */
export class HostSlot<Host> {
  #host: Host | null = null;

  get current(): Host | null {
    return this.#host;
  }

  /** Serves requests until the returned release; the overlay mounted last serves. */
  attach(host: Host): () => void {
    this.#host = host;
    return () => {
      if (this.#host === host) this.#host = null;
    };
  }
}
