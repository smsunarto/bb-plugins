/**
 * A read that keeps its own cost down. It runs again only after `everyMs`, and
 * no sooner than keeps its cost under `share` of one core. In between, `get`
 * gives the last value.
 */
export class Paced<T> {
  private value: T | undefined;
  private nextAt = -Infinity;
  /** When `value` was read, on the clock given to `get`. */
  readAt = -Infinity;

  private readonly read: () => T | Promise<T>;
  private readonly share: number;
  private readonly cost: () => number;

  /** `cost` is the CPU used so far, in milliseconds, by whatever `read` runs. */
  constructor(read: () => T | Promise<T>, share: number, cost: () => number) {
    this.read = read;
    this.share = share;
    this.cost = cost;
  }

  async get(now: number, everyMs: number): Promise<T> {
    if (this.value === undefined || now >= Math.max(this.nextAt, this.readAt + everyMs)) {
      const before = this.cost();
      const value = await this.read();
      this.value = value;
      this.readAt = now;
      this.nextAt = now + (this.cost() - before) / this.share;
    }
    return this.value!;
  }
}

/** CPU time of this process, for reads that run inside it. */
export function ownCpuMs(): number {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
