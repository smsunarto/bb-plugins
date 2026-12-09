/**
 * Small bounded-concurrency primitives for host work: worker pools and an
 * abort-aware semaphore. Host modules stay Effect-free.
 */

function abortedError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/** Runs `work` over `items` with at most `limit` in flight at once. */
export async function runLimited<T>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const width = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await work(items[index]!, index);
    }
  };
  await Promise.all(Array.from({ length: width }, worker));
}

/** Maps `items` with at most `limit` in flight at once, preserving order. */
export async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  await runLimited(items, limit, async (item, index) => {
    results[index] = await work(item, index);
  });
  return results;
}

type Waiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  cleanup: () => void;
};

/** Bounded concurrency gate whose waiters leave immediately on abort. */
export class Semaphore {
  private active = 0;
  private readonly queue: Waiter[] = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = Math.max(1, limit);
  }

  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw abortedError(signal);
    if (this.active < this.limit) {
      this.active += 1;
      return this.releaser();
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.queue.indexOf(waiter);
        if (index !== -1) this.queue.splice(index, 1);
        reject(abortedError(signal));
      };
      const waiter: Waiter = {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      };
      this.queue.push(waiter);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return this.releaser();
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.cleanup();
        next.resolve();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}
