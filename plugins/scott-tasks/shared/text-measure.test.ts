import { expect, it } from "vite-plus/test";
import { truncateToWidth } from "./text-measure";

it("clips task-key prefixes without splitting a grapheme at the width limit", () => {
  expect(truncateToWidth("BB-10 · Hello", 10)).toBe("BB-10 · He");
  expect(truncateToWidth("A\u0301b", 1)).toBe("A\u0301");
  expect(truncateToWidth("1️⃣x", 1)).toBe("");
  expect(truncateToWidth("中ab", 3)).toBe("中a");
  expect(truncateToWidth("ab\r\nc", 3)).toBe("ab\r\n");
  expect(truncateToWidth("abc", -1)).toBe("");
});

it("does not walk graphemes of a plain title", () => {
  const segment = Intl.Segmenter.prototype.segment;
  Intl.Segmenter.prototype.segment = () => {
    throw new Error("walked");
  };
  try {
    expect(truncateToWidth("BB-10 · A long plain title", 10)).toBe("BB-10 · A ");
  } finally {
    Intl.Segmenter.prototype.segment = segment;
  }
});
