import { expect, test } from "vite-plus/test";
import { Effect, Fiber } from "effect";
import { randomUUID } from "node:crypto";
import { within } from "../test/within.ts";
import { turnsEnded, withTurn } from "./turns.ts";

/** Where every version of this plugin keeps its turns. */
const chains = () =>
  (globalThis as unknown as Record<symbol, Map<string, Promise<unknown>>>)[
    Symbol.for("bb-plugins.agent-instructions.publish-chains")
  ]!;

/** Work that says when it starts and runs until `end`. */
function work() {
  const started = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  return {
    effect: Effect.promise(() => {
      started.resolve();
      return ended.promise;
    }),
    started: started.promise.then(() => "started"),
    end: ended.resolve,
  };
}

test("a turn waits for a publish an older version of the plugin chained, even one that fails", async () => {
  const folder = randomUUID();
  await Effect.runPromise(withTurn("warm-up", Effect.void));
  const older = Promise.withResolvers<void>();
  chains().set(folder, older.promise);
  const ours = work();
  const running = Effect.runPromise(withTurn(folder, ours.effect));
  expect(await within(ours.started, 50)).toBe("pending");
  older.reject(new Error("the older publish failed"));
  expect(await within(ours.started)).toBe("started");

  // What an older version does to queue its next publish behind ours.
  const next = chains()
    .get(folder)!
    .then(() => "older again");
  expect(await within(next, 50)).toBe("pending");
  ours.end();
  await running;
  expect(await within(next)).toBe("older again");
});

test("giving up a turn never lets the next in line pass the one still running", async () => {
  const folder = randomUUID();
  const [first, skipped, last] = [work(), work(), work()];
  const running = Effect.runPromise(withTurn(folder, first.effect));
  const waiting = Effect.runFork(withTurn(folder, skipped.effect));
  const after = Effect.runPromise(withTurn(folder, last.effect));
  await first.started;
  await Effect.runPromise(Fiber.interrupt(waiting));

  expect(await within(last.started, 50)).toBe("pending");
  first.end();
  await running;
  expect(await within(last.started)).toBe("started");
  last.end();
  await after;
  await turnsEnded(folder);
  expect(await within(skipped.started, 20)).toBe("pending");
  expect(chains().has(folder)).toBe(false);
});

test("turns at different folders run side by side", async () => {
  const [a, b] = [work(), work()];
  const running = [a, b].map((each) => Effect.runPromise(withTurn(randomUUID(), each.effect)));
  expect(await within(Promise.all([a.started, b.started]))).toEqual(["started", "started"]);
  a.end();
  b.end();
  await Promise.all(running);
});
