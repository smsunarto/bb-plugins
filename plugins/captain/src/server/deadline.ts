/**
 * Run `work` with a signal that aborts after `ms` or when `outer` does, and
 * settle as soon as either happens, whether or not `work` honours the signal.
 */
export async function withDeadline<T>(
  work: (signal: AbortSignal) => Promise<T>,
  ms: number,
  outer?: AbortSignal,
): Promise<T> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`no answer in ${ms / 1000}s`)), ms);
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
