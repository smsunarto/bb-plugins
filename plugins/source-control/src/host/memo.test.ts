import { afterEach, expect, test, vi } from "vite-plus/test";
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

test.each(["same", "other", "overflow"])(
  "checks a late scope before sharing after a write (%s)",
  async (mode) => {
    forget();
    const prior = slowRead();
    let tag!: (repo: string) => void;
    const key = "late-" + mode;
    const first = share(key, new AbortController().signal, (signal, setScope) => {
      tag = setScope;
      return prior.load(signal);
    });
    forget(mode === "other" ? "/other" : "/repo");
    if (mode === "overflow") for (let n = 0; n < 2048; n++) forget("/other-" + n);
    const later = share(key, new AbortController().signal, async () => "fresh");
    tag("/repo");
    if (mode !== "other") expect(await later).toBe("fresh");
    prior.answer("old");
    expect(await first).toBe("old");
    if (mode === "other") expect(await later).toBe("old");
  },
);

test("an aborted scope check cannot start a replacement", async () => {
  const prior = slowRead();
  const key = "cancel-late";
  const first = share(key, new AbortController().signal, prior.load);
  forget("/repo");
  const caller = new AbortController();
  const load = vi.fn(async () => "new");
  const later = share(key, caller.signal, load);
  caller.abort(new Error("left"));
  await expect(later).rejects.toThrow("left");
  prior.answer("old");
  await first;
  expect(load).not.toHaveBeenCalled();
});

test("fresh read replacing a lingering read aborts the old one immediately", () => {
  vi.useFakeTimers();
  const old = slowRead();
  const caller = new AbortController();
  share("k-replace-linger", caller.signal, old.load).catch(() => undefined);
  caller.abort();
  expect(old.started[0]!.aborted).toBe(false);

  const fresh = slowRead();
  share("k-replace-linger", new AbortController().signal, fresh.load, "retry-2").catch(
    () => undefined,
  );
  expect(old.started[0]!.aborted).toBe(true);
  expect(fresh.started[0]!.aborted).toBe(false);
});
