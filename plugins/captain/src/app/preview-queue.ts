/**
 * Loads report files three at a time, each once however many grids show it.
 *
 * A slot is held for one try and for at most SLOT_MS of it, and files that were never
 * tried go before retries. So the last of twelve files starts within nine seconds,
 * whatever the other eleven do.
 */
import { ImageFailure } from "./load-image.ts";

const SLOTS = 3;
const SLOT_MS = 3000;
/** How long a try may go without data. The first ends with its slot; a retry can wait. */
const STALL_MS = [SLOT_MS, 15_000, 15_000];
/** Before the second and the third try. */
const WAITS_MS = [1000, 4000];

type Timer = ReturnType<typeof setTimeout>;
export type Try = {
  signal: AbortSignal;
  /** Restarts the wait for data. */
  onData: () => void;
  /** From here on, aborting the signal ends the try's work. An RPC cannot be aborted. */
  onDownload: () => void;
};
type Subscriber<T> = {
  load: (attempt: Try) => Promise<T>;
  /** The file is slow or between tries. It may still arrive. */
  waiting: () => void;
  receive: (result: T | ImageFailure) => void;
};
type Attempt = { controller: AbortController; downloading: boolean; slot: Timer; stall: Timer };
type Job<T> = {
  tries: number;
  waiting: boolean;
  /** Null while it is queued, a timer between tries. */
  step: Attempt | { timer: Timer } | null;
  subscribers: Set<Subscriber<T>>;
};

export function createQueue<T>() {
  // Map insertion order is the queue among files tried equally often.
  const jobs = new Map<string, Job<T>>();
  const slots = new Set<Attempt>();

  function free(attempt: Attempt) {
    clearTimeout(attempt.slot);
    if (slots.delete(attempt)) pump();
  }
  function pump() {
    while (slots.size < SLOTS) {
      const [next] = [...jobs]
        .filter(([, job]) => job.step === null)
        .sort(([, a], [, b]) => a.tries - b.tries);
      if (!next) return;
      start(...next);
    }
  }
  function wait(job: Job<T>) {
    job.waiting = true;
    for (const subscriber of job.subscribers) subscriber.waiting();
  }
  /** Stops the job's current step, so nothing that is still under way can settle it. */
  function stop(job: Job<T>) {
    const { step } = job;
    job.step = null;
    if (!step) return;
    if ("timer" in step) return clearTimeout(step.timer);
    clearTimeout(step.stall);
    step.controller.abort();
    // An abandoned RPC keeps its slot until it settles or the slot runs out.
    if (step.downloading) free(step);
  }
  function start(key: string, job: Job<T>) {
    const controller = new AbortController();
    const stallMs = STALL_MS[job.tries]!;
    const settle = (result: T | ImageFailure) => {
      if (job.step === attempt) {
        clearTimeout(attempt.stall);
        controller.abort();
        const pause = WAITS_MS[job.tries];
        if (result instanceof ImageFailure && result.transient && pause !== undefined) {
          job.tries++;
          const timer = setTimeout(() => {
            job.step = null;
            pump();
          }, pause);
          job.step = { timer };
          wait(job);
        } else {
          jobs.delete(key);
          for (const subscriber of job.subscribers) subscriber.receive(result);
          job.subscribers.clear();
        }
      }
      free(attempt);
    };
    const stalled = () => settle(new ImageFailure(attempt.downloading ? "timeout" : null, true));
    const attempt: Attempt = {
      controller,
      downloading: false,
      stall: setTimeout(stalled, stallMs),
      slot: setTimeout(() => {
        if (job.step === attempt) wait(job);
        free(attempt);
      }, SLOT_MS),
    };
    job.step = attempt;
    slots.add(attempt);
    const onData = () => {
      if (job.step !== attempt) return;
      clearTimeout(attempt.stall);
      attempt.stall = setTimeout(stalled, stallMs);
    };
    const onDownload = () => {
      attempt.downloading = true;
      onData();
    };
    const { load } = job.subscribers.values().next().value!;
    load({ signal: controller.signal, onData, onDownload }).then(settle, (error: unknown) =>
      settle(error instanceof ImageFailure ? error : new ImageFailure(null)),
    );
  }

  return {
    subscribe(key: string, subscriber: Subscriber<T>) {
      const job = jobs.get(key) ?? {
        tries: 0,
        waiting: false,
        step: null,
        subscribers: new Set<Subscriber<T>>(),
      };
      jobs.set(key, job);
      job.subscribers.add(subscriber);
      if (job.waiting) subscriber.waiting();
      // Batch sibling grids and let StrictMode dispose its trial mount before starting RPCs.
      queueMicrotask(pump);
      return () => {
        if (!job.subscribers.delete(subscriber) || job.subscribers.size) return;
        jobs.delete(key);
        stop(job);
        // Let the rest of this unmount drop queued files before filling the slot.
        queueMicrotask(pump);
      };
    },
    /** Starts a file that is still loading over. False when it is not loading. */
    restart(key: string) {
      const job = jobs.get(key);
      if (!job) return false;
      job.tries = 0;
      stop(job);
      pump();
      return true;
    },
    clear() {
      const dropped = [...jobs.values()];
      jobs.clear();
      for (const job of dropped) stop(job);
      for (const attempt of slots) clearTimeout(attempt.slot);
      slots.clear();
    },
  };
}
