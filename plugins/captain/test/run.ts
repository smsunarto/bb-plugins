/** Runs the server's effects in tests, with real time or a clock the test moves. */
import { run } from "../src/server/runtime.ts";

export { run };

/** A promise the test settles by hand, such as a write bb has not answered yet. */
export function pending<T = void>() {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  return { promise, resolve, reject };
}

/** Let every fiber and promise that can move do so. */
export const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
