/**
 * One read shared by every caller that asks while it runs, ported from
 * `plugins/gitbutler/src/shared/memo.ts` without its time-to-live: nothing
 * is handed out once its read has answered. A caller that gives up stops
 * waiting, and the read itself stops `LINGER_MS` after nobody waits for it. `forget`
 * forgets reads still running, so a caller after a write starts a new one, and
 * so does a caller naming a `fresh` read the running one was not started for.
 */
type Entry = {
  promise: Promise<unknown>;
  controller: AbortController;
  waiting: number;
  /** Set while the read outlives its last caller, waiting for one to come back. */
  linger: ReturnType<typeof setTimeout> | null;
  /** The fresh read this one was started for, which a resend of it joins. */
  fresh: string | undefined;
};

/**
 * How long a read keeps running after its last caller leaves. The SDK
 * resends a slow read halfway through its timeout and drops the first
 * request, so without this the resend restarts the read from nothing: a 6.5 s
 * `but status` on a large checkout became 13.7 s, and one past half the
 * deadline never finished.
 */
export const LINGER_MS = 2_000;

const entries = new Map<string, Entry>();

function start(
  key: string,
  load: (signal: AbortSignal) => Promise<unknown>,
  fresh: string | undefined,
): Entry {
  const controller = new AbortController();
  const entry: Entry = { controller, waiting: 0, promise: Promise.resolve(), linger: null, fresh };
  const done = () => {
    if (entry.linger) clearTimeout(entry.linger);
    if (entries.get(key) === entry) entries.delete(key);
  };
  entry.promise = load(controller.signal).finally(done);
  // Every caller may have left before it fails.
  entry.promise.catch(() => undefined);
  entries.set(key, entry);
  return entry;
}

function wait(key: string, entry: Entry, signal: AbortSignal): Promise<unknown> {
  entry.waiting += 1;
  if (entry.linger) {
    clearTimeout(entry.linger);
    entry.linger = null;
  }
  let leave = () => {};
  const left = new Promise<never>((_resolve, reject) => {
    leave = () => {
      entry.waiting -= 1;
      if (entry.waiting === 0) {
        // Kept for a resend of the same request; stopped if none comes.
        entry.linger = setTimeout(() => {
          entry.linger = null;
          if (entry.waiting > 0) return;
          if (entries.get(key) === entry) entries.delete(key);
          entry.controller.abort(signal.reason);
        }, LINGER_MS);
      }
      reject(signal.reason ?? new Error("aborted"));
    };
    signal.addEventListener("abort", leave, { once: true });
  });
  return Promise.race([entry.promise, left]).finally(() =>
    signal.removeEventListener("abort", leave),
  );
}

/**
 * A read that callers asking while it runs share, and nobody after. A caller
 * naming `fresh` joins only a read started for that name, as its own resend
 * is; any other running read goes on for the callers already waiting on it,
 * and later callers join the fresh one.
 */
export function share<T>(
  key: string,
  signal: AbortSignal,
  load: (signal: AbortSignal) => Promise<T>,
  fresh?: string,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  const running = entries.get(key);
  const entry =
    running && (fresh === undefined || running.fresh === fresh) ? running : start(key, load, fresh);
  return wait(key, entry, signal) as Promise<T>;
}

/**
 * Something changed the repositories: no read started before now is handed
 * out again, and one nobody waits for any more stops now rather than running
 * beside the write.
 */
export function forget(): void {
  for (const entry of entries.values()) {
    if (entry.waiting > 0) continue;
    if (entry.linger) clearTimeout(entry.linger);
    entry.linger = null;
    entry.controller.abort(new Error("The repository changed."));
  }
  entries.clear();
}
