import { useEffect } from "react";
import {
  useRealtimeConnectionState,
  useSdk,
  type PluginBrowserBbSdk,
} from "@get-bb/plugin-sdk/app";
import { useCommittedEvent } from "../hooks/use-committed-event";

/** How long a connected read may go unanswered before it counts as failed. */
export const READ_DEADLINE_MS = 5_000;

/** `read`, or a rejection once it is late or `stop` aborts. bb's client can hang on a dead connection. */
export function untilDeadline<T>(read: Promise<T>, stop = new AbortController()): Promise<T> {
  const timer = setTimeout(() => stop.abort(), READ_DEADLINE_MS);
  return new Promise<T>((resolve, reject) => {
    stop.signal.addEventListener("abort", reject);
    read.then(resolve, reject);
  }).finally(() => clearTimeout(timer));
}

/**
 * Runs `read` until it succeeds, waiting longer after each failure, and again
 * on a new `key` or when bb reconnects. Null reads nothing. `onMissing` hears
 * of each failure, and of an answer still out at the deadline; it is still taken.
 */
export function useConnectedRead<T>(
  key: string | null,
  read: (sdk: PluginBrowserBbSdk, signal: AbortSignal) => Promise<T>,
  onAnswer: (answer: T) => void,
  onMissing: () => void = () => {},
): void {
  const sdk = useSdk();
  const connected = useRealtimeConnectionState() === "connected";
  const run = useCommittedEvent(read);
  const answered = useCommittedEvent(onAnswer);
  const missing = useCommittedEvent(onMissing);
  useEffect(() => {
    if (key === null || !connected) return;
    const controller = new AbortController();
    const { signal } = controller;
    const deadline = setTimeout(missing, READ_DEADLINE_MS);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const attempt = async (delay: number) => {
      try {
        const answer = await run(sdk, signal);
        if (signal.aborted) return;
        clearTimeout(deadline);
        answered(answer as T);
      } catch {
        if (signal.aborted) return;
        missing();
        timer = setTimeout(() => void attempt(Math.min(delay * 2, 30_000)), delay);
      }
    };
    void attempt(1_000);
    return () => {
      controller.abort();
      clearTimeout(deadline);
      clearTimeout(timer);
    };
  }, [sdk, key, connected, run, answered, missing]);
}
