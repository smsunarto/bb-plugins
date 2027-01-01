import { describe, expect, it } from "vite-plus/test";
import { histogram } from "./distribution";

describe("histogram", () => {
  it("counts values outside given edges as left out, and reads numeric labels", () => {
    expect(histogram(["0", " 10 ", 20], [[-1, 5, 25]])).toEqual({
      edges: [0, 10, 20],
      counts: [[1, 0]],
      outside: 2,
    });
  });
});
