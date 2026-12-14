// Handlers are registered once. A switch ends the current local lifetime,
// including suspended reads, and wakes services waiting for the next one.
export class LocalMode {
  private change = new AbortController();
  private starts = new Set<(signal: AbortSignal) => void>();
  constructor(public enabled = true) {}
  set(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.change.abort();
    this.change = new AbortController();
    if (enabled) for (const start of this.starts) start(this.change.signal);
  }
  onStart(start: (signal: AbortSignal) => void) {
    this.starts.add(start);
    if (this.enabled) start(this.change.signal);
  }
  service(run: (signal: AbortSignal) => Promise<void>) {
    return async (stop: AbortSignal) => {
      while (!stop.aborted) {
        const signal = AbortSignal.any([stop, this.change.signal]);
        if (this.enabled) await run(signal);
        else
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
      }
    };
  }
}
