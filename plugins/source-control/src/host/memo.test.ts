import { afterEach, expect, test, vi } from "vitest";
import { forget, LINGER_MS, share } from "./memo.ts";

afterEach(() => {
  vi.useRealTimers();
});

/** A read that answers only when told, and says whether it was stopped. */
function slowRead() {
  let answer: (value: string) => void = () => {};
  const started: AbortSignal[] = [];
  const load = (signal: AbortSignal) => {
    started.push(signal);
    return new Promise<string>((resolve) => {
      answer = resolve;
    });
  };
  return { load, started, answer: (value: string) => answer(value) };
}

test("a resend arriving just after its first request left joins the running read", async () => {
  vi.useFakeTimers();
  const read = slowRead();
  const first = new AbortController();
  const dropped = share("k-resend", first.signal, read.load);
  dropped.catch(() => undefined);
  // The SDK drops the first request as it resends it.
  first.abort();
  await vi.advanceTimersByTimeAsync(20);
  const resend = share("k-resend", new AbortController().signal, read.load);
  read.answer("workspace");
  await expect(resend).resolves.toBe("workspace");
  expect(read.started).toHaveLength(1);
  expect(read.started[0]!.aborted).toBe(false);
});

test("a read nobody comes back for stops once it has lingered", async () => {
  vi.useFakeTimers();
  const read = slowRead();
  const only = new AbortController();
  share("k-gone", only.signal, read.load).catch(() => undefined);
  only.abort();
  await vi.advanceTimersByTimeAsync(LINGER_MS - 1);
  expect(read.started[0]!.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(read.started[0]!.aborted).toBe(true);
  // The next caller starts a new read.
  share("k-gone", new AbortController().signal, read.load).catch(() => undefined);
  expect(read.started).toHaveLength(2);
});

test("a write stops a lingering read at once, and leaves one still waited for running", async () => {
  vi.useFakeTimers();
  const lingering = slowRead();
  const left = new AbortController();
  share("k-linger", left.signal, lingering.load).catch(() => undefined);
  left.abort();
  const waited = slowRead();
  share("k-waited", new AbortController().signal, waited.load).catch(() => undefined);
  forget();
  expect(lingering.started[0]!.aborted).toBe(true);
  expect(waited.started[0]!.aborted).toBe(false);
});
