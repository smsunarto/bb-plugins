import { describe, expect, it } from "vite-plus/test";
import { formatAmount, formatDelta, formatPercent } from "./perf-units";

describe("formatAmount", () => {
  it("compacts rates and big counts, keeps small counts whole", () => {
    expect(formatAmount(36074.6, "ops/s")).toBe("36.1K ops/s");
    expect(formatAmount(1234, "req")).toBe("1,234 req");
    expect(formatAmount(2_500_000, null)).toBe("2.5M");
    expect(formatAmount(12.5, "%")).toBe("12.5%");
    expect(formatAmount(1200, "$")).toBe("$1,200");
  });
});

describe("signed values", () => {
  it("signs deltas and percents with a true minus", () => {
    expect(formatDelta(-12.3, "ms")).toBe("−12.3 ms");
    expect(formatDelta(2048, "B")).toBe("+2 KB");
    expect(formatDelta(0, "ms")).toBe("±0 ms");
    expect(formatPercent(-4.04)).toBe("−4.0%");
    expect(formatPercent(0.04)).toBe("+<0.1%");
    expect(formatPercent(250)).toBe("+250%");
  });
});
