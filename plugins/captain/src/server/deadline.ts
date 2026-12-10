/**
 * Run `work` with a signal that aborts after `ms` or when `outer` does, and
 * settle as soon as either happens, whether or not `work` honours the signal.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  outer?: AbortSignal,
  timeoutMessage?: string,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error(timeoutMessage ?? `no answer in ${ms / 1000}s`)),
    ms,
  );
  const signal = outer === undefined ? deadline.signal : AbortSignal.any([outer, deadline.signal]);
  let onAbort = () => {};
  try {
    signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason as Error);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const pending = work(signal);
    // Avoid an unhandled rejection if `pending` rejects after `aborted` wins the race.
    pending.catch(() => undefined);
    return await Promise.race([pending, aborted]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Map with at most `limit` calls in flight, results in input order. Stops starting new items once `signal` aborts. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      if (signal?.aborted === true) break;
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** Run async work one call at a time per key, releasing the key once its tail settles. */
export function createKeyedLock(
  locks = new Map<string, Promise<unknown>>(),
): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  return async <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const before = locks.get(key) ?? Promise.resolve();
    const run = before.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, tail);
    try {
      return await run;
    } finally {
      if (locks.get(key) === tail) locks.delete(key);
    }
  };
}

const sharedLocks = globalThis as typeof globalThis & {
  captainWriteLocks?: Map<string, Promise<unknown>>;
};

/** Serialize Captain repo writes across plugin reloads. */
export const withCaptainLock = createKeyedLock(
  (sharedLocks.captainWriteLocks ??= new Map<string, Promise<unknown>>()),
);

/** Extract an HTTP status code from an SDK or fetch error, or null. */
export function httpStatus(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  if ("status" in error && typeof error.status === "number") return error.status;
  if (error instanceof Error) {
    const match = /^HTTP (\d{3})\b/u.exec(error.message);
    if (match?.[1] !== undefined) return Number(match[1]);
  }
  return null;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
