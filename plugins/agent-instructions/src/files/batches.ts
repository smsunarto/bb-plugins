import { throwIfAborted } from "../core/abort.ts";

/** How many files are read, hashed, written or deleted at once. */
export const FILES_AT_ONCE = 8;

/**
 * Runs `work` on `items`, `FILES_AT_ONCE` at a time, stopping between batches
 * on an abort. A failure is thrown only once the rest of its batch has ended,
 * so nothing still touches the disk when the caller hears of it. `each` gets a
 * batch's results in the items' order, and ends the run by returning false.
 */
export async function inBatches<T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
  { signal, each }: { signal?: AbortSignal | undefined; each?: (results: R[]) => boolean } = {},
): Promise<void> {
  for (let from = 0; from < items.length; from += FILES_AT_ONCE) {
    throwIfAborted(signal);
    const batch = items.slice(from, from + FILES_AT_ONCE);
    const settled = await Promise.allSettled(batch.map((item) => work(item)));
    const results = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    if (each?.(results) === false) return;
  }
}
