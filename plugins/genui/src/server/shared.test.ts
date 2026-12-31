import { Deferred, Effect, Fiber, Layer, ManagedRuntime } from "effect";
import { expect, it, onTestFinished } from "vite-plus/test";
import { recentReads, SharedWork } from "./shared";

function start() {
  const runtime = ManagedRuntime.make(SharedWork.layer);
  onTestFinished(() => runtime.dispose());
  return runtime;
}

it("gives callers that overlap one run, and later ones their own", async () => {
  let runs = 0;
  const work = Effect.andThen(
    Effect.yieldNow,
    Effect.sync(() => ++runs),
  );
  const ask = Effect.flatMap(SharedWork, ({ share }) => share("key", work));
  const answers = await start().runPromise(
    Effect.gen(function* () {
      const together = yield* Effect.all([ask, ask, ask], { concurrency: "unbounded" });
      return [together, yield* ask];
    }),
  );
  expect(answers).toEqual([[1, 1, 1], 2]);
});

it("goes on for the others when the caller that started it stops waiting", async () => {
  const answer = await start().runPromise(
    Effect.gen(function* () {
      const { share } = yield* SharedWork;
      const gate = yield* Deferred.make<string>();
      const first = yield* Effect.forkChild(share("key", Deferred.await(gate)), {
        startImmediately: true,
      });
      const second = yield* Effect.forkChild(share("key", Effect.succeed("a second run")), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(first);
      yield* Deferred.succeed(gate, "the first run");
      return yield* Fiber.join(second);
    }),
  );
  expect(answer).toBe("the first run");
});

it("keeps an answer and forgets a failure", async () => {
  let runs = 0;
  const work = Effect.suspend(() => (++runs === 1 ? Effect.fail("broken") : Effect.succeed(runs)));
  const ask = Effect.flatMap(SharedWork, ({ keep }) => keep("key", work));
  const answers = await start().runPromise(Effect.all([Effect.flip(ask), ask, ask] as const));
  expect(answers).toEqual(["broken", 2, 2]);
});

it("stops shared work when the plugin unloads", async () => {
  let stopped = false;
  const runtime = ManagedRuntime.make(SharedWork.layer);
  const waiting = runtime.runPromiseExit(
    Effect.flatMap(SharedWork, ({ share }) =>
      share(
        "key",
        Effect.onInterrupt(Effect.never, () =>
          Effect.sync(() => {
            stopped = true;
          }),
        ),
      ),
    ),
  );
  await runtime.dispose();
  await waiting;
  expect(stopped).toBe(true);
});

it("reuses a recent read, and hands a later one the answer it replaces", async () => {
  const seen: (number | undefined)[] = [];
  const reads = (ttlMs: number) =>
    recentReads<number, never>({
      name: "numbers",
      ttlMs,
      max: 1,
      read: (_, last) => Effect.sync(() => (seen.push(last), seen.length)),
    });
  const twice = (ttlMs: number) =>
    Effect.flatMap(reads(ttlMs), (read) => Effect.all([read("a"), read("a")] as const));
  const answers = await Effect.runPromise(
    Effect.all([twice(60_000), twice(-1)] as const).pipe(
      Effect.provide(Layer.fresh(SharedWork.layer)),
    ),
  );
  expect(answers).toEqual([
    [1, 1],
    [2, 3],
  ]);
  expect(seen).toEqual([undefined, undefined, 2]);
});
