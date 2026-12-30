import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { cleanup, fireEvent, render, screen } = await import("@testing-library/react");
const { isImeComposing, isNonImeKey } = await import("../src/lib/ime-keyboard");

afterEach(cleanup);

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
    ["rejects a Chromium composition keystroke", { key: "Enter", isComposing: true }, false],
    [
      "rejects the Safari keystroke right after compositionend",
      { key: "Escape", keyCode: 229 },
      false,
    ],
    ["accepts a plain keystroke", { key: "Enter", keyCode: 13 }, true],
  ])("%s", (_name, init, expected) => {
    expect(isNonImeKey(new KeyboardEvent("keydown", init), init.key)).toBe(expected);
  });

  test("does not match a different key", () => {
    expect(isNonImeKey(new KeyboardEvent("keydown", { key: "Tab" }), "Enter")).toBe(false);
  });

  test("reads composition state through React keyboard events", () => {
    const seen = vi.fn();
    render(
      <input
        aria-label="field"
        onKeyDown={(event) => seen(isNonImeKey(event, "Enter"), isImeComposing(event))}
      />,
    );
    const field = screen.getByRole("textbox", { name: "field" });

    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(field, { key: "Enter", keyCode: 13 });

    expect(seen.mock.calls).toEqual([
      [false, true],
      [false, true],
      [true, false],
    ]);
  });
});
