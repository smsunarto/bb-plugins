import { Store } from "../store";

/** One read: the last good value stays on screen through a refresh or a failed one. */
export interface Resource<T> {
  value: T | undefined;
  loading: boolean;
  error: string | null;
}
interface Entry extends Resource<unknown> {
  /** The key's epoch when the read behind the last good value started; see `invalidate`. */
  epoch?: number;
}

const DEADLINE_MS = 10_000;
const EMPTY: Entry = { value: undefined, loading: false, error: null };

function failure(reason: unknown) {
  if (reason instanceof DOMException && reason.name === "TimeoutError") {
    return "BB took too long to answer.";
  }
  return reason instanceof Error ? reason.message : String(reason);
}

/** What this window has read from BB, by key, for every component that shows it. */
export class ResourceCache extends Store {
  readonly #entries = new Map<string, Entry>();
  /** Keys asked for again while their read ran; each gets one more read once it settles. */
  readonly #again = new Map<string, (signal: AbortSignal) => Promise<unknown>>();
  /** Per key, how many times BB has said it may have changed; see `invalidate`. */
  readonly #epochs = new Map<string, number>();
  #version = 0;

  /** Changes with every entry. */
  readonly version = (): number => this.#version;

  get<T>(key: string): Resource<T> {
    return (this.#entries.get(key) ?? EMPTY) as Resource<T>;
  }

  /**
   * Whether the last read of `key` succeeded and nothing has said since that it changed. A
   * refresh under way leaves it current.
   */
  isCurrent(key: string): boolean {
    const entry = this.#entries.get(key);
    return entry !== undefined && entry.error === null && entry.epoch === this.#epochOf(key);
  }

  /**
   * Marks `key`'s value as possibly out of date: it stays on show, but only a read that starts
   * after this and succeeds makes it current again.
   */
  invalidate(key: string): void {
    this.#epochs.set(key, this.#epochOf(key) + 1);
  }

  /**
   * Re-reads `key`, keeping its last value meanwhile. A call while a read runs is not lost: one
   * more read follows it, so a change announced mid-read is seen, and at most two are ever queued.
   */
  refresh<T>(key: string, read: (signal: AbortSignal) => Promise<T>): void {
    const current = this.#entries.get(key) ?? EMPTY;
    if (current.loading) {
      this.#again.set(key, read);
      return;
    }
    this.#set(key, { ...current, loading: true });
    const epoch = this.#epochOf(key);
    // A read that throws before it returns a promise fails like one that rejects.
    void Promise.resolve()
      .then(() => read(AbortSignal.timeout(DEADLINE_MS)))
      .then(
        (value) => this.#set(key, { value, loading: false, error: null, epoch }),
        (reason: unknown) =>
          this.#set(key, { value: current.value, loading: false, error: failure(reason) }),
      )
      .then(() => {
        const next = this.#again.get(key);
        this.#again.delete(key);
        if (next) this.refresh(key, next);
        return undefined;
      });
  }

  #epochOf(key: string) {
    return this.#epochs.get(key) ?? 0;
  }

  #set(key: string, entry: Entry) {
    this.#entries.set(key, entry);
    this.#version += 1;
    this.changed();
  }
}
