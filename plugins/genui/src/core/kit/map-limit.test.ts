import { expect, it } from "vite-plus/test";
import { mapLimit } from "./map-limit";

it("runs at most `limit` at a time and keeps the order", async () => {
  let running = 0;
  let peak = 0;
  const gates = new Map<number, () => void>();
  const all = mapLimit([1, 2, 3, 4, 5], 2, async (value) => {
    running += 1;
    peak = Math.max(peak, running);
    // The project's TypeScript lib predates Promise.withResolvers.
    await new Promise<void>((resolve) => gates.set(value, resolve));
    running -= 1;
    return value * 10;
  });
  // Finish out of order: each release lets the next item start.
  for (const value of [2, 1, 4, 3, 5]) {
    while (!gates.has(value)) await Promise.resolve();
    gates.get(value)?.();
  }
  expect(await all).toEqual([10, 20, 30, 40, 50]);
  expect(peak).toBe(2);
  expect(await mapLimit([], 3, async () => 1)).toEqual([]);
});
