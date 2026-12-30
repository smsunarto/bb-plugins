import { Effect, Fiber } from "effect";
import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import type { ChangeKey } from "../core/ids.ts";
import {
  createSettleGates,
  SETTLE_BACKOFF_MAX_MS,
  SETTLE_BACKOFF_MS,
  type SettleOutcome,
} from "./settle-gates.ts";

const key = (name: string) => `local:host-a:/work:${name}` as ChangeKey;
/** A test key's scope: its name up to the first dash. */
const scopeOf = (each: ChangeKey) => each.slice(each.lastIndexOf(":") + 1).split("-")[0];
/** The minute each call came at. Effect's clock may land a millisecond past the wait. */
const minutes = (calls: readonly { at: number }[]) =>
  calls.map((call) => Math.round(call.at / 60_000));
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

test("Try again cuts a pending back-off short: the next try is a minute after it, not after the old wait", async () => {
  const gate = gates(() => "away", 0);
  gate.ask(SCOPE, key("a"), false);
  // Calls at minutes 0, 1, 3, 7, 15, 31: the next would be at 63.
  await vi.advanceTimersByTimeAsync(32 * 60_000);
  expect(gate.calls).toHaveLength(6);
  gate.reset(SCOPE);
  gate.ask(SCOPE, key("a"), true);
  await vi.advanceTimersByTimeAsync(0);
  expect(gate.calls).toHaveLength(7);
  await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MS + 1_000);
  expect(gate.calls).toHaveLength(8);
  await gate.stop();
});

test("a reset with keys waiting tries at once, without anyone asking", async () => {
  const gate = gates(() => "away", 0);
  gate.ask(SCOPE, key("a"), false);
  // Calls at minutes 0, 1, 3, 7, 15: the next would be at 31.
  await vi.advanceTimersByTimeAsync(20 * 60_000);
  expect(gate.calls).toHaveLength(5);
  gate.reset(SCOPE);
  await vi.advanceTimersByTimeAsync(60_000 + 1_000);
  expect(minutes(gate.calls).slice(5)).toEqual([20, 21]);
  await gate.stop();
});

test("a read between aways does not leave the next try waiting out the old capped wait", async () => {
  let away = true;
  const gate = gates(() => (away ? "away" : "read"), 0);
  gate.ask(SCOPE, key("a"), false);
  // Away at minutes 0, 1, 3, 7, 15 and 31: the next try is due at 47.
  await vi.advanceTimersByTimeAsync(32 * 60_000);
  away = false;
  gate.ask(SCOPE, key("a"), true);
  await vi.advanceTimersByTimeAsync(60_000);
  away = true;
  gate.ask(SCOPE, key("b"), false);
  await vi.advanceTimersByTimeAsync(0);
  // Away again at 33, after the read: a minute's wait, not until 47.
  await vi.advanceTimersByTimeAsync(60_000 + 1_000);
  expect(minutes(gate.calls).slice(6)).toEqual([32, 33, 34]);
  // Then 36, 40 and 48: the try that was due at 47 wakes and does nothing, so one try is pending, not two.
  await vi.advanceTimersByTimeAsync(13.5 * 60_000);
  expect(minutes(gate.calls).slice(9)).toEqual([36, 40]);
  expect(vi.getTimerCount()).toBe(1);
  await gate.stop();
});

test("asked for now while a settle runs, a key goes right after it, even when that one finds the host away", async () => {
  const gate = gates(() => "away");
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(5_000);
  gate.ask(SCOPE, key("b"), true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(gate.calls.map((call) => [call.key, call.at])).toEqual([
    [key("a"), 0],
    [key("b"), 10_000],
  ]);
  await gate.stop();
});

test("a gate forgotten past the cap stops trying, and its scope gets one gate again when asked", async () => {
  const gate = gates((each) => (each === key("old") ? "away" : "moved"), 0);
  gate.ask("old", key("old"), false);
  await vi.advanceTimersByTimeAsync(0);
  // Asking keeps a gate: 255 others, then "old" again, then one more, and it is still kept.
  for (let index = 0; index < 255; index += 1) gate.ask(`s${index}`, key(`k${index}`), false);
  gate.ask("old", key("old"), false);
  gate.ask("one-more", key("one-more"), false);
  await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MS + 1);
  const old = () => gate.calls.filter((call) => call.key === key("old")).length;
  expect(old()).toBe(2);
  // 256 newer scopes: "old" is forgotten, and its pending try finds it gone.
  for (let index = 0; index < 256; index += 1) gate.ask(`t${index}`, key(`m${index}`), false);
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(old()).toBe(2);
  // Asked again: one gate, retrying 1, 2, 4… minutes apart, not two at once.
  gate.ask("old", key("old"), false);
  await vi.advanceTimersByTimeAsync(7 * 60_000 + 1_000);
  expect(old()).toBe(6);
  await gate.stop();
});

test("a scope asked again while its forgotten gate still settles waits for that settle", async () => {
  const gate = gates(() => "moved");
  gate.ask("old", key("old-a"), false);
  await vi.advanceTimersByTimeAsync(5_000);
  for (let index = 0; index < 256; index += 1) gate.ask(`s${index}`, key(`s${index}-a`), false);
  gate.ask("old", key("old-b"), true);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(gate.calls.filter((call) => scopeOf(call.key) === "old").map((call) => call.at)).toEqual([
    0, 10_000,
  ]);
  await gate.stop();
});

test("background tries run on the fibers the gate is given, so stopping them stops the tries", async () => {
  const gate = gates(() => "away", 0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  await gate.stop();
  await vi.advanceTimersByTimeAsync(SETTLE_BACKOFF_MAX_MS * 2);
  expect(gate.calls).toHaveLength(1);
});

test("asks while the host is away leave one background try pending, however many come", async () => {
  const gate = gates(() => "away", 0);
  gate.ask(SCOPE, key("a"), false);
  await vi.advanceTimersByTimeAsync(0);
  for (let index = 0; index < 20; index += 1) {
    gate.ask(SCOPE, key(`a${index}`), false);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(vi.getTimerCount()).toBe(1);
  await gate.stop();
});
