/**
 * Work that catches up with the latest state, at most one run per key at a
 * time. A request during a run asks for one more run after it, however many
 * ask, and waits for that one: the run under way may have read the old state.
 */
import { Effect, Fiber } from "effect";
import type { Fork } from "./runtime.ts";

export type Passes<E> = (key: string) => Effect.Effect<void, E>;

export function keyedPasses<E>(
  /** Starts a run in a fiber the plugin owns, so a requester that gives up ends only its own wait. */
  fork: Fork,
  run: (key: string) => Effect.Effect<void, E>,
): Passes<E> {
  type Pass = { again: boolean; fiber: Fiber.Fiber<void, E> | null };
  const passes = new Map<string, Pass>();
  const end = (key: string, pass: Pass) => {
    if (passes.get(key) === pass) passes.delete(key);
  };
  return (key) =>
    Effect.suspend(() => {
      const running = passes.get(key);
      if (running?.fiber) {
        running.again = true;
        return Fiber.join(running.fiber);
      }
      const pass: Pass = { again: true, fiber: null };
      passes.set(key, pass);
      pass.fiber = fork(
        Effect.whileLoop({
          while: () => {
            // Seeing no request and taking the pass down is one step, so no request falls between.
            if (!pass.again) end(key, pass);
            return pass.again;
          },
          body: () => {
            pass.again = false;
            return run(key);
          },
          step: () => undefined,
        }).pipe(Effect.ensuring(Effect.sync(() => end(key, pass)))),
      );
      return Fiber.join(pass.fiber);
    });
}
