/** Runs the server's effects in tests, with real time or a clock the test moves. */
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { captainRuntime, run, type Fork } from "../src/server/runtime.ts";

export { run };

/** Run on a clock that stands still until the test moves it with `TestClock.adjust`. */
export const runOnTestClock = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  run(effect.pipe(Effect.provide(TestClock.layer())));

/** Like the plugin's own fork, without a plugin to end it. */
export const fork: Fork = (effect) => Effect.runFork(effect);

/** One loaded plugin instance's runtime, and bb unloading it. */
export async function loadedRuntime() {
  const hooks: (() => void | Promise<void>)[] = [];
  const logged: string[] = [];
  const log = (line: unknown) => void logged.push(String(line));
  const runtime = await captainRuntime({
    log: { debug: log, info: log, warn: log, error: log },
    onDispose: (hook) => void hooks.push(hook),
  });
  return {
    ...runtime,
    logged,
    unload: async () => {
      for (const hook of hooks) await hook();
    },
  };
}

/** A promise the test settles by hand, such as a write bb has not answered yet. */
export function pending<T = void>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

/** Let every fiber and promise that can move do so. */
export const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
