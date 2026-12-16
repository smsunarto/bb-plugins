// Bound work across panes. The SDK can't cancel a dispatched RPC, so skip
// superseded selections both during keyboard repeat and while queued.
export function limit(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(work: () => Promise<T>, signal?: AbortSignal) {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      signal?.throwIfAborted();
      return await work();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
