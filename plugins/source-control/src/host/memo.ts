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
  /** The repository commonDir this read belongs to, so unrelated repo changes do not evict it. */
  scope: string | undefined;
  /** Monotonic forget generation when the read started, to catch forgets during scope resolution. */
  startedGen: number;
};

/**
 * How long a read keeps running after its last caller leaves. The SDK
 * resends a slow read halfway through its timeout and drops the first
 * request, so without this the resend restarts the read from nothing: a 6.5 s
 * `but status` on a large checkout became 13.7 s, and one past half the
 * deadline never finished.
 */
export const LINGER_MS = 2_000;

const MAX_FORGOT_SCOPES = 2_048;

const entries = new Map<string, Entry>();
let forgetGen = 0;
let lastGlobalForgetGen = 0;
const lastForgot = new Map<string, number>();

function abortEntry(entry: Entry, reason: unknown): void {
  if (entry.linger) {
    clearTimeout(entry.linger);
    entry.linger = null;
  }
  entry.controller.abort(reason);
}

function evict(key: string, entry: Entry, reason: unknown): void {
  if (entries.get(key) === entry) entries.delete(key);
  if (entry.waiting === 0) abortEntry(entry, reason);
}

function start(
  key: string,
  load: (signal: AbortSignal, setScope: (commonDir: string) => void) => Promise<unknown>,
  fresh: string | undefined,
  initialScope: string | undefined,
): Entry {
  const previous = entries.get(key);
  if (previous && previous.waiting === 0) {
    abortEntry(previous, new Error("Superseded by a fresh read."));
  }
  const controller = new AbortController();
  const entry: Entry = {
    controller,
    waiting: 0,
    promise: Promise.resolve(),
    linger: null,
    fresh,
    scope: initialScope,
    startedGen: forgetGen,
  };
  const setScope = (commonDir: string) => {
    entry.scope = commonDir;
    const forgotAt = lastForgot.get(commonDir) ?? 0;
    if (forgotAt > entry.startedGen || lastGlobalForgetGen > entry.startedGen) {
      evict(key, entry, new Error("The repository changed."));
    }
  };
  const done = () => {
    if (entry.linger) {
      clearTimeout(entry.linger);
      entry.linger = null;
    }
    if (entries.get(key) === entry) entries.delete(key);
  };
  entries.set(key, entry);
  entry.promise = load(controller.signal, setScope).finally(done);
  // Every caller may have left before it fails.
  entry.promise.catch(() => undefined);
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
        if (entries.get(key) !== entry) {
          // Already evicted or superseded: nobody can ever join it, so stop immediately.
          abortEntry(entry, signal.reason);
        } else {
          // Kept for a resend of the same request; stopped if none comes.
          entry.linger = setTimeout(() => {
            entry.linger = null;
            if (entry.waiting > 0) return;
            if (entries.get(key) === entry) entries.delete(key);
            entry.controller.abort(signal.reason);
          }, LINGER_MS);
          entry.linger.unref?.();
        }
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
  load: (signal: AbortSignal, setScope: (commonDir: string) => void) => Promise<T>,
  fresh?: string,
  scope?: string,
): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  const running = entries.get(key);
  const entry =
    running && (fresh === undefined || running.fresh === fresh)
      ? running
      : start(key, load, fresh, scope);
  return wait(key, entry, signal) as Promise<T>;
}

/**
 * Something changed a repository (or all repositories when `commonDir` is
 * omitted): no matching read started before now is handed out again, and any
 * lingering read nobody waits for stops immediately.
 */
export function forget(commonDir?: string): void {
  forgetGen += 1;
  const reason = new Error("The repository changed.");
  if (commonDir === undefined) {
    lastGlobalForgetGen = forgetGen;
    lastForgot.clear();
    for (const [key, entry] of entries) evict(key, entry, reason);
    return;
  }
  if (lastForgot.size >= MAX_FORGOT_SCOPES) lastForgot.clear();
  lastForgot.set(commonDir, forgetGen);
  for (const [key, entry] of entries) {
    if (entry.scope === commonDir) evict(key, entry, reason);
  }
}
