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

test("a fresh read starts its own beside a running one, which a resend of it and later callers join", async () => {
  const stale = slowRead();
  const old = share("k-fresh", new AbortController().signal, stale.load);
  const fresh = slowRead();
  const retry = share("k-fresh", new AbortController().signal, fresh.load, "retry-1");
  // The same fresh read resent, and a plain read after it, join it.
  const resend = share("k-fresh", new AbortController().signal, fresh.load, "retry-1");
  const later = share("k-fresh", new AbortController().signal, stale.load);
  expect(stale.started).toHaveLength(1);
  expect(fresh.started).toHaveLength(1);
  fresh.answer("now");
  await expect(Promise.all([retry, resend, later])).resolves.toEqual(["now", "now", "now"]);
  // The running read still answers the caller that was waiting on it.
  stale.answer("before");
  await expect(old).resolves.toBe("before");
  expect(stale.started[0]!.aborted).toBe(false);
});

test("a background read begun after a Retry answered runs its own read, not one begun before the Retry", async () => {
  const old = slowRead();
  const caller = new AbortController();
  const signal = new AbortController().signal;
  share("k-after-retry", caller.signal, old.load).catch(() => undefined);
  expect(await share("k-after-retry", signal, async () => "current", "retry-4")).toBe("current");
  // The first read's caller leaves; the read lingers for a resend.
  caller.abort();
  const next = share("k-after-retry", signal, async () => "current");
  old.answer("pre-Retry");
  expect(await next).toBe("current");
});

test("scoped forget(commonDir) evicts only that repository and preserves unrelated in-flight reads", async () => {
  vi.useFakeTimers();
  const repoA = slowRead();
  const repoB = slowRead();
  const aLeft = new AbortController();
  const bLeft = new AbortController();
  share("k-repo-a", aLeft.signal, repoA.load, undefined, "/repo-a/.git").catch(() => undefined);
  share("k-repo-b", bLeft.signal, repoB.load, undefined, "/repo-b/.git").catch(() => undefined);
  aLeft.abort();
  bLeft.abort();

  // Forgetting repo A aborts repo A's lingering read, leaving repo B's untouched for its resend.
  forget("/repo-a/.git");
  expect(repoA.started[0]!.aborted).toBe(true);
  expect(repoB.started[0]!.aborted).toBe(false);

  const resendB = share(
    "k-repo-b",
    new AbortController().signal,
    repoB.load,
    undefined,
    "/repo-b/.git",
  );
  repoB.answer("b-result");
  await expect(resendB).resolves.toBe("b-result");
  expect(repoB.started).toHaveLength(1);
});

test("scoped forget catches reads whose scope is tagged after forget ran", async () => {
  vi.useFakeTimers();
  let tagScope: (dir: string) => void = () => {};
  const controller = new AbortController();
  let aborted = false;
  const first = share("k-late-scope", controller.signal, (signal, setScope) => {
    tagScope = setScope;
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    return new Promise<string>(() => {});
  });
  first.catch(() => undefined);

  forget("/repo-late/.git");
  // Now resolveCheckout finishes and tags the scope after forget already happened.
  tagScope("/repo-late/.git");
  // Next caller starts a fresh read rather than joining the stale one.
  const next = share("k-late-scope", new AbortController().signal, async () => "fresh");
  expect(await next).toBe("fresh");
  // Once the stale caller leaves, the evicted read aborts immediately without lingering.
  controller.abort();
  expect(aborted).toBe(true);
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
