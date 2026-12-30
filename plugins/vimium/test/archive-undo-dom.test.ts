import "./helpers/dom.ts";
import "./helpers/bb-keybindings.ts";
import { afterEach, expect, test, vi } from "vite-plus/test";
import { mountLinkHints } from "../src/app/link-hints.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
  document.body.replaceChildren();
});

function mount() {
  const controller = new window.AbortController();
  const dispose = mountLinkHints({ pluginId: "vimium", generation: 1, signal: controller.signal });
  cleanup.push(() => {
    controller.abort();
    dispose?.();
  });
  return controller;
}

// bb 0.51's AppToastContent markup for a single archived thread, trimmed from
// a live toast: the title, the thread title's own button in the description,
// Undo in its own action row, and Sonner's close button.
function toast(title = "Thread archived", threadTitle = "Archived thread") {
  const element = document.createElement("li");
  element.className = "bb-app-toast";
  element.setAttribute("data-sonner-toast", "");
  element.innerHTML = `<div><div><div></div><div><div><div><div data-testid="app-toast-title"></div></div></div><div><div><div data-testid="app-toast-description"><span><button type="button"><span class="bb-thread-title"></span></button></span></div></div><div><button type="button">Undo</button></div></div></div></div><button type="button" aria-label="Close toast">×</button></div>`;
  element.querySelector('[data-testid="app-toast-title"]')!.textContent = title;
  const open = element.querySelector<HTMLButtonElement>(
    '[data-testid="app-toast-description"] button',
  )!;
  open.title = threadTitle;
  open.querySelector(".bb-thread-title")!.textContent = threadTitle;
  const undo = [...element.querySelectorAll("button")].find(
    (button) => button !== open && button.textContent === "Undo",
  )!;
  // A DOM listener's thrown assertion can be reported by jsdom without
  // failing the test. Check the order of click attempts in the test body.
  const clicks: string[] = [];
  const restore = vi.fn(() => clicks.push("undo"));
  const navigate = vi.fn(() => clicks.push("open"));
  undo.addEventListener("click", restore);
  open.addEventListener("click", navigate);
  document.body.prepend(element);
  return { element, open, undo, restore, navigate, clicks };
}

function press(target: EventTarget = window, extra: KeyboardEventInit = {}) {
  return target.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "E",
      code: "KeyE",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
      ...extra,
    }),
  );
}

test("clicking Undo restores then opens that exact thread, even when its title is Undo", () => {
  const archived = toast("Thread archived", "Undo");
  mount();
  archived.undo.click();
  expect(archived.clicks).toEqual(["undo", "open"]);
});

test("Shift+E chooses the newest archive and skips consumed and removed toasts", () => {
  const older = toast();
  const newest = toast();
  const removed = toast();
  removed.element.setAttribute("data-removed", "true");
  const unrelated = toast("File deleted");
  mount();
  expect(press()).toBe(false);
  expect(newest.clicks).toEqual(["undo", "open"]);
  expect(press(window, { repeat: true })).toBe(true);
  expect(older.restore).not.toHaveBeenCalled();
  expect(press()).toBe(false);
  expect(older.clicks).toEqual(["undo", "open"]);
  expect(removed.restore).not.toHaveBeenCalled();
  expect(unrelated.restore).not.toHaveBeenCalled();
  press();
  expect(removed.restore).not.toHaveBeenCalled();
});

test("Shift+E consumes the key but a cancelled click leaves navigation alone and allows retry", () => {
  const archived = toast();
  archived.undo.addEventListener("click", (event) => event.preventDefault(), { once: true });
  mount();
  expect(press()).toBe(false);
  expect(archived.clicks).toEqual(["undo"]);
  expect(press()).toBe(false);
  expect(archived.clicks).toEqual(["undo", "undo", "open"]);
});

test("Shift+E still matches the older Thread Archived casing", () => {
  const archived = toast("Thread Archived");
  mount();
  expect(press()).toBe(false);
  expect(archived.clicks).toEqual(["undo", "open"]);
});

test("Shift+E leaves editable fields and modified keys alone", () => {
  const archived = toast();
  const editor = document.createElement("textarea");
  document.body.append(editor);
  mount();
  expect(press(editor)).toBe(true);
  for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
    expect(press(window, extra)).toBe(true);
  }
  expect(archived.restore).not.toHaveBeenCalled();
});

test("Shift+E ignores other Undo notifications and missing or disabled archive controls", () => {
  const unrelated = toast("File deleted");
  const missing = toast();
  missing.open.remove();
  const disabled = toast();
  disabled.undo.disabled = true;
  mount();
  unrelated.undo.click();
  expect(unrelated.navigate).not.toHaveBeenCalled();
  press();
  expect(missing.restore).not.toHaveBeenCalled();
  expect(disabled.restore).not.toHaveBeenCalled();
});

test("aborting the content script removes both mouse and keyboard behavior", () => {
  const archived = toast();
  mount().abort();
  expect(press()).toBe(true);
  archived.undo.click();
  expect(archived.restore).toHaveBeenCalledTimes(1);
  expect(archived.navigate).not.toHaveBeenCalled();
});
