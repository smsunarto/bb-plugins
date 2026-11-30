import { describe, expect, test } from "bun:test";
import { machineColors } from "../lib/machine-colors";

const rosterOf = (size: number, seed: number) =>
  Array.from({ length: size }, (_, index) => `host_${(seed * 7919 + index * 104729).toString(36)}`);

describe("machine colors", () => {
  test("keeps every ID stable when machines join or leave, including colliding IDs", () => {
    for (let seed = 0; seed < 200; seed++) {
      const roster = rosterOf(14, seed);
      const alone = machineColors([]);
      const together = machineColors(roster);
      expect(roster.map(together)).toEqual(roster.map(alone));
      for (const id of roster) expect(machineColors([id])(id)).toBe(alone(id));
    }
    expect(machineColors(["host-a", "host-g"])("host-g")).toBe(machineColors(["host-g"])("host-g"));
  });

  test("ignores roster order and duplicates", () => {
    const roster = rosterOf(5, 11);
    const forward = machineColors(roster);
    const shuffled = machineColors([...roster].reverse().concat(roster[0]!));
    expect(roster.map(shuffled)).toEqual(roster.map(forward));
  });

  test("names theme identity tokens with fallbacks for other themes", () => {
    const colors = new Set(rosterOf(100, 42).map(machineColors([])));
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
