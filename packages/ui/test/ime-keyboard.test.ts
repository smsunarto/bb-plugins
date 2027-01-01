import { describe, expect, test } from "vite-plus/test";
import { isImeComposing, isNonImeKey } from "../src/lib/ime-keyboard";

describe("isImeComposing", () => {
  test("detects Chromium isComposing and Safari's post-compositionend keyCode 229", () => {
    expect(isImeComposing({ key: "Enter", isComposing: true, keyCode: 13 })).toBe(true);
    expect(isImeComposing({ key: "Enter", isComposing: false, keyCode: 229 })).toBe(true);
    expect(isImeComposing({ key: "Enter", isComposing: false, keyCode: 13 })).toBe(false);
    expect(
      isImeComposing({ key: "Escape", nativeEvent: { isComposing: false, keyCode: 229 } }),
    ).toBe(true);
  });
});

describe("isNonImeKey", () => {
  test.each([
    [
      "rejects a Chromium composition keystroke",
      { key: "Enter", isComposing: true, keyCode: 13 },
      false,
    ],
    [
      "rejects the Safari keystroke right after compositionend",
      { key: "Escape", isComposing: false, keyCode: 229 },
      false,
    ],
    ["accepts a plain keystroke", { key: "Enter", isComposing: false, keyCode: 13 }, true],
    [
      "reads composition state from React-shaped nativeEvent",
      { key: "Enter", nativeEvent: { isComposing: false, keyCode: 229 } },
      false,
    ],
  ])("%s", (_name, event, expected) => {
    expect(isNonImeKey(event, event.key)).toBe(expected);
  });

  test("does not match a different key", () => {
    expect(isNonImeKey({ key: "Tab", isComposing: false, keyCode: 9 }, "Enter")).toBe(false);
  });
});
