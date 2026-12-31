import { throwIfAborted } from "../core/abort.ts";

/** Default bounded concurrency for local filesystem stat/hash/write/delete work. */
export const DEFAULT_SYNC_IO_CONCURRENCY = 8;

/** Runs `worker` across `items` with at most `concurrency` in flight, stopping promptly on abort or error. */
export async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError: unknown;
  let hasError = false;
  const runners = Array.from({ length: limit }, async () => {
    while (!hasError) {
      if (signal?.aborted) {
        try {
          throwIfAborted(signal);
        } catch (err) {
          if (!hasError) {
            hasError = true;
            firstError = err;
          }
        }
        return;
      }
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!, idx);
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.all(runners);
  if (hasError) throw firstError;
}
