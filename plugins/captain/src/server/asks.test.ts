import { describe, expect, test } from "vite-plus/test";
import { optionLabelBlockers } from "./asks.ts";

const reasons = (...options: string[]) => optionLabelBlockers(options).map((b) => b.reason);

describe("an ask's option labels", () => {
  test("the echo escapes terminal and directional controls", () => {
    expect(reasons("Use\u0085\u009b\u2028\u2029\u061c\u202e\u2066Redis cache")[0]).toContain(
      'option "Use\\u0085\\u009b\\u2028\\u2029\\u061c\\u202e\\u2066Redis cache"',
    );
  });
});
