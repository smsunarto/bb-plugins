import { expect, test } from "vite-plus/test";
import { Effect } from "effect";
import { randomUUID } from "node:crypto";
import { within } from "../test/within.ts";
import { withTurn } from "./turns.ts";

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
