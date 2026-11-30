import { Effect, Fiber } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChangeKey } from "../core/ids.ts";
import {
  createSettleGates,
  SETTLE_BACKOFF_MAX_MS,
  SETTLE_BACKOFF_MS,
  type SettleOutcome,
} from "./settle-gates.ts";

const key = (name: string) => `local:host-a:/work:${name}` as ChangeKey;
const SCOPE = "host-a /work";

/** Gates over a fake settle: each call takes `takesMs`, then answers what `answer` says now. */
function gates(answer: (key: ChangeKey) => SettleOutcome, takesMs = 10_000) {
  const calls: { key: ChangeKey; at: number }[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fibers: Fiber.Fiber<unknown, unknown>[] = [];
  const built = createSettleGates({
    now: () => Date.now(),
    fork: (work) => void fibers.push(Effect.runFork(work)),
    settle: (each) =>
      Effect.gen(function* () {
        calls.push({ key: each, at: Date.now() });
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        yield* Effect.sleep(takesMs);
        inFlight -= 1;
        return answer(each);
      }),
  });
  return {
    ...built,
    calls,
    maxInFlight: () => maxInFlight,
    stop: () => Effect.runPromise(Fiber.interruptAll(fibers)),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(() => vi.useRealTimers());

test("a host away tries again in the background once the back-off ends, with nobody asking", async () => {
  let away = true;
  const gate = gates(() => (away ? "away" : "read"));
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(gate.calls).toHaveLength(1);
  // Nothing asks again: the retry is the gate's own, a minute after the timeout.
  await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MS - 1);
  expect(gate.calls).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(gate.calls.map((call) => call.at)).toEqual([0, 10_000 + SETTLE_BACKOFF_MS]);
  // Away again: twice as long. The host answers that try, and nothing more is tried.
  await vi.advanceTimersByTimeAsync(10_000 + 2 * SETTLE_BACKOFF_MS + 10);
  expect(gate.calls).toHaveLength(3);
  away = false;
  await vi.advanceTimersByTimeAsync(2 * SETTLE_BACKOFF_MAX_MS);
  expect(gate.calls).toHaveLength(3);
  await gate.stop();
});

test("the back-off doubles up to its cap and keeps trying at the cap", async () => {
  const gate = gates(() => "away", 0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  // In minutes: Effect's clock may land a millisecond past the wait.
  const gaps = gate.calls
    .slice(1)
    .map((call, index) => Math.round((call.at - gate.calls[index]!.at) / 60_000));
  expect(gaps.slice(0, 6)).toEqual([1, 2, 4, 8, 16, 16]);
  await gate.stop();
});

test("a checkout's keys settle one at a time, and a wave that finds the host away backs off once", async () => {
  const gate = gates(() => "away");
  for (const name of ["a", "b", "c", "d"]) gate.ask(SCOPE, key(name), false);
  await vi.advanceTimersByTimeAsync(10_000);
  // The first key found the host away: the rest wait for the same retry, not a back-off each.
  expect(gate.calls.map((call) => call.key)).toEqual([key("a")]);
  await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MS);
  expect(gate.calls).toHaveLength(2);
  expect(gate.maxInFlight()).toBe(1);
  // Another checkout's keys have their own turn.
  gate.ask("host-b /work", key("e"), false);
  await vi.advanceTimersByTimeAsync(1);
  expect(gate.maxInFlight()).toBe(2);
  await gate.stop();
});

test("only a read resets the back-off; a settle with nothing to read leaves it", async () => {
  const answers: SettleOutcome[] = ["away", "moved", "away"];
  const gate = gates(() => answers.shift() ?? "read", 0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  // Asked now, as a draft the reader writes: the waiting key goes first, and "moved" settles it
  // without touching the wait, so the next away doubles it.
  gate.ask(SCOPE, key("b"), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.calls.map((call) => call.key)).toEqual([key("a"), key("a"), key("b")]);
  await vi.advanceTimersByTimeAsync(2 * SETTLE_BACKOFF_MS - 1_000);
  expect(gate.calls).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(gate.calls).toHaveLength(4);
  await gate.stop();
});

test("asked now during a back-off settles at once; reset starts the back-off over", async () => {
  let away = true;
  const gate = gates(() => (away ? "away" : "read"), 0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  // Asked while waiting, not now: it waits too.
  expect(gate.calls).toHaveLength(1);
  gate.ask(SCOPE, key("a"), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.calls).toHaveLength(2);
  // Two aways: two minutes now, until Try again starts over.
  gate.reset(SCOPE);
  away = false;
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.calls).toHaveLength(3);
  await gate.stop();
});
