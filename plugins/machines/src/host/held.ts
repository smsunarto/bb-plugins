/**
 * A costly read whose result is held for a while, a failure like a value, so
 * a tool that hangs or fails is not started again at every turn.
 */
export class Held<T> {
  private last: { at: number; value: T } | { at: number; cause: unknown } | null = null;
  private readonly read: () => T | Promise<T>;

  constructor(read: () => T | Promise<T>) {
    this.read = read;
  }

  /** The last result if it is younger than `everyMs`, else a new one. With 0 it always reads. */
  async get(now: number, everyMs: number): Promise<{ at: number; value: T }> {
    if (!this.last || now - this.last.at >= everyMs) {
      try {
        this.last = { at: now, value: await this.read() };
      } catch (cause) {
        this.last = { at: now, cause };
      }
    }
    if ("cause" in this.last) throw this.last.cause;
    return this.last;
  }
}
