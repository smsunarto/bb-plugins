import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "vite-plus/test";
import { pending, run, runOnTestClock } from "../../test/run.ts";
import { call, NoAnswer, supervised, within } from "./effects.ts";

test("a failed call keeps the error object bb raised", async () => {
  const refused = Object.assign(new Error("HTTP 503: down"), { status: 503 });
  await expect(run(call(() => Promise.reject(refused)))).rejects.toBe(refused);
});

test("a call past its deadline fails, and its signal is aborted", async () => {
  let aborted = false;
  const failure = await runOnTestClock(
    Effect.gen(function* () {
      const read = yield* Effect.forkChild(
        call((signal) => {
          signal.addEventListener("abort", () => (aborted = true));
          return new Promise<never>(() => {});
        }).pipe(within(5_000), Effect.flip),
      );
      yield* TestClock.adjust(4_999);
      expect(aborted).toBe(false);
      yield* TestClock.adjust(1);
      return yield* Fiber.join(read);
    }),
  );
  expect(failure).toBeInstanceOf(NoAnswer);
  expect(failure.message).toBe("no answer in 5s");
  expect(aborted).toBe(true);
});

test("an aborted run rejects with the signal's reason and stops waiting", async () => {
  const stop = new AbortController();
  const answer = pending();
  const read = run(
    call(() => answer.promise),
    stop.signal,
  );
  stop.abort(new Error("the page closed"));
  await expect(read).rejects.toThrow("the page closed");
  await expect(run(Effect.succeed(1), stop.signal)).rejects.toThrow("the page closed");
});

test("supervised work reports failures and throws, and lets interruption through", async () => {
  const reported: string[] = [];
  const report = supervised((error) => void reported.push(error.message));
  await run(
    Effect.all([
      report(Effect.fail(new Error("refused"))),
      report(
        Effect.sync(() => {
          throw new Error("a bug");
        }),
      ),
    ]),
  );
  expect(reported).toEqual(["refused", "a bug"]);

  const after = await run(
    Effect.gen(function* () {
      const steps: string[] = [];
      const fiber = yield* Effect.forkChild(
        report(Effect.never).pipe(Effect.andThen(Effect.sync(() => steps.push("went on")))),
        { startImmediately: true },
      );
      yield* Fiber.interrupt(fiber);
      return steps;
    }),
  );
  expect(after).toEqual([]);
  expect(reported).toHaveLength(2);
});
