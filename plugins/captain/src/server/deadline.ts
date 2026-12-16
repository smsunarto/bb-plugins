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
    aborted.catch(() => undefined);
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
): <T>(key: string, work: (waited: boolean) => Promise<T>) => Promise<T> {
  return async <T>(key: string, work: (waited: boolean) => Promise<T>): Promise<T> => {
    const previous = locks.get(key);
    const waited = previous !== undefined;
    const run = (previous ?? Promise.resolve()).then(
      () => work(waited),
      () => work(waited),
    );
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

/** Resolves after `ms`, or immediately when `signal` aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

/** Run at most one async pass per key; calls arriving mid-pass coalesce into one trailing pass. */
export function createKeyedPass(
  run: (key: string) => Promise<void>,
  options: { signal?: AbortSignal; onError?: (key: string, error: unknown) => void } = {},
): (key: string) => Promise<void> {
  const passes = new Map<string, { again: boolean; promise: Promise<void> }>();
  return (key: string): Promise<void> => {
    if (options.signal?.aborted) return Promise.resolve();
    const running = passes.get(key);
    if (running !== undefined) {
      running.again = true;
      return running.promise;
    }
    const pass = { again: false, promise: Promise.resolve() };
    pass.promise = (async () => {
      try {
        do {
          pass.again = false;
          try {
            await run(key);
          } catch (error) {
            if (options.onError) options.onError(key, error);
            else throw error;
          }
        } while (pass.again && !options.signal?.aborted);
      } finally {
        if (passes.get(key) === pass) passes.delete(key);
      }
    })();
    passes.set(key, pass);
    return pass.promise;
  };
}

/**
 * Poll `read` every `ms` until `signal` aborts, calling `onChange` whenever the
 * non-null signature differs from the previous one (the first non-null read
 * establishes the baseline without firing `onChange`).
 */
export async function pollSignature(
  ms: number,
  signal: AbortSignal,
  read: () => Promise<string | null>,
  onChange: (signature: string) => void,
): Promise<void> {
  let last: string | null = null;
  while (!signal.aborted) {
    const next = await read();
    if (signal.aborted) return;
    if (next !== null) {
      if (last !== null && next !== last) onChange(next);
      last = next;
    }
    await sleep(ms, signal);
  }
}
