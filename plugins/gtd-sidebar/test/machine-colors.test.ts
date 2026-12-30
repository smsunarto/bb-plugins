import { describe, expect, test } from "vite-plus/test";
import { machineColor } from "../lib/machine-colors";

const rosterOf = (size: number, seed: number) =>
  Array.from({ length: size }, (_, index) => `host_${(seed * 7919 + index * 104729).toString(36)}`);

describe("machine colors", () => {
  test("names theme identity tokens with fallbacks for other themes", () => {
    const colors = new Set(rosterOf(100, 42).map(machineColor));
    const tokens = new Set<string>();
    for (const color of colors) {
      const match = /^var\((--machine-[1-6]),\s+.+\)$/.exec(color);
      expect(match).not.toBeNull();
      tokens.add(match![1]!);
    }
    expect(tokens).toEqual(
      new Set([
        "--machine-1",
        "--machine-2",
        "--machine-3",
        "--machine-4",
        "--machine-5",
        "--machine-6",
      ]),
    );
    expect(colors.size).toBe(6);
  });
});
