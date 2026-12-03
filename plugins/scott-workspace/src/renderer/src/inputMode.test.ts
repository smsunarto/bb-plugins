// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installInputMode } from "./inputMode";

// Rings and popover motion as Chromium draws them are in inputMode.render.test.ts; these cover what gets written.
describe("input mode", () => {
  let root: HTMLElement, outside: HTMLButtonElement, button: HTMLButtonElement, stop: () => void;
  let writes: string[], seen: MutationObserver;
  beforeEach(() => {
    document.body.innerHTML =
      '<button id="o"></button><div id="r" data-bb-plugin="scott-workspace" class="ws-page"><button id="b"></button></div>';
    root = document.getElementById("r")!;
    outside = document.getElementById("o") as HTMLButtonElement;
    button = document.getElementById("b") as HTMLButtonElement;
    stop = installInputMode(root);
    writes = [];
    seen = new MutationObserver((records) => writes.push(...records.map((r) => r.attributeName!)));
    seen.observe(root, { attributes: true });
  });
  afterEach(() => {
    seen.disconnect();
    stop();
  });
  const key = (target: EventTarget, k = "a") =>
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  const press = (target: EventTarget) =>
    target.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  const flush = () => Promise.resolve();

  it("marks a click on the page as pointer input", () => {
    press(button);
    expect(root.dataset).toMatchObject({ input: "pointer", pointer: "" });
  });

  it("counts keys on the page and shortcuts typed with nothing focused", () => {
    press(button);
    key(document.body, "F");
    expect(root.dataset.input).toBe("key");
    press(button);
    key(button);
    expect(root.dataset.input).toBe("key");
  });

  it("ignores keys aimed at bb's own controls and rewrites nothing unchanged", async () => {
    for (let i = 0; i < 20; i++) key(outside);
    press(button);
    press(button);
    key(button, "Shift");
    key(button, "Shift");
    await flush();
    expect(writes).toEqual(["data-input", "data-pointer", "data-input"]);
  });

  it("stops listening once uninstalled", () => {
    stop();
    press(button);
    expect(root.dataset.input).toBeUndefined();
  });
});
