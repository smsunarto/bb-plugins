/** Runs `read` until it succeeds, waiting longer after each failure. Returns the stop. */
export function readUntilAnswered<T>(
  read: (signal: AbortSignal) => Promise<T>,
  onAnswer?: (answer: T) => void,
  onFailure?: () => void,
): () => void {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = async (delay: number) => {
    try {
      const answer = await read(signal);
      if (!signal.aborted) onAnswer?.(answer);
    } catch {
      if (!signal.aborted) {
        onFailure?.();
        timer = setTimeout(() => void attempt(Math.min(delay * 2, 30_000)), delay);
      }
    }
  };
  void attempt(1_000);
  return () => {
    controller.abort();
    clearTimeout(timer);
  };
}
