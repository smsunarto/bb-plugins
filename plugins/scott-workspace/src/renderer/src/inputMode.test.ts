// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installInputMode } from "./inputMode";

describe("input mode", () => {
  let root: HTMLElement, outside: HTMLButtonElement, button: HTMLButtonElement, stop: () => void;
  beforeEach(() => {
    document.body.innerHTML =
      '<button id="o"></button><div id="r"><button id="b"></button><input id="i"></div>';
    root = document.getElementById("r")!;
    outside = document.getElementById("o") as HTMLButtonElement;
    button = document.getElementById("b") as HTMLButtonElement;
    stop = installInputMode(root);
  });
  afterEach(() => stop());
  const key = (target: EventTarget, k: string) =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  const press = (target: EventTarget) =>
    target.dispatchEvent(new Event("pointerdown", { bubbles: true }));

  it("keeps rings off after a click until the keyboard moves focus", () => {
    press(button);
    expect(root.dataset).toMatchObject({ input: "pointer", pointer: "" });
    key(button, "Shift");
    expect(root.dataset.input).toBe("key");
    expect("pointer" in root.dataset).toBe(true);
    key(button, "Tab");
    expect("pointer" in root.dataset).toBe(false);
  });

  it("clears the mark when Tab comes from outside the page", () => {
    press(button);
    key(outside, "Tab");
    expect("pointer" in root.dataset).toBe(false);
  });

  it("clears the mark when a key moves focus, but not into a text field", async () => {
    press(button);
    key(button, "ArrowDown");
    document.getElementById("i")!.focus();
    expect("pointer" in root.dataset).toBe(true);
    key(button, "ArrowDown");
    button.focus();
    expect("pointer" in root.dataset).toBe(false);
  });

  it("ignores ordinary keys outside the page and rewrites nothing unchanged", () => {
    const writes: string[] = [];
    const seen = new MutationObserver((records) =>
      writes.push(...records.map((r) => r.attributeName!)),
    );
    seen.observe(root, { attributes: true });
    for (let i = 0; i < 20; i++) key(outside, "a");
    press(button);
    press(button);
    key(button, "Shift");
    key(button, "Shift");
    return Promise.resolve().then(() => {
      seen.disconnect();
      expect(writes).toEqual(["data-input", "data-pointer", "data-input"]);
    });
  });

  it("stops listening once uninstalled", () => {
    stop();
    press(button);
    expect(root.dataset.input).toBeUndefined();
  });
});
