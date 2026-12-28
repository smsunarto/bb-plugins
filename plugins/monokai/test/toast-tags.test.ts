import { afterEach, expect, spyOn, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import { mountToastTags } from "../app/toast-tags.ts";

installDom();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(() => document.body.replaceChildren());

function toast(title = "Thread archived", action = "Undo") {
  const element = document.createElement("li");
  element.className = "bb-app-toast";
  element.setAttribute("data-sonner-toast", "");
  element.innerHTML = `<div data-testid="app-toast-title"></div><div><div data-testid="app-toast-description">Thread title</div></div><button></button>`;
  element.querySelector('[data-testid="app-toast-title"]')!.textContent = title;
  element.querySelector("button")!.textContent = action;
  return element;
}

test("archive pills survive late mount and rerender, restore on disposal, and preserve other notifications", async () => {
  const initial = toast();
  const error = toast("Thread archived", "Unarchive");
  document.body.append(initial, error);
  const controller = new AbortController();
  mountToastTags({ signal: controller.signal });
  expect(initial.hasAttribute("data-monokai-archive-toast")).toBe(true);
  expect(error.hasAttribute("data-monokai-archive-toast")).toBe(false);
  const late = toast("Threads archived");
  document.body.append(late);
  await flush();
  expect(late.hasAttribute("data-monokai-archive-toast")).toBe(true);
  initial.replaceChildren(...toast().childNodes);
  await flush();
  expect(initial.querySelector("[data-monokai-archive-description]")).not.toBeNull();
  initial.querySelector('[data-testid="app-toast-title"]')!.textContent = "Unable to archive";
  await flush();
  expect(initial.hasAttribute("data-monokai-archive-toast")).toBe(false);
  controller.abort();
  expect(document.querySelector("[data-monokai-archive-toast]")).toBeNull();
  expect(document.querySelector("[data-monokai-archive-description]")).toBeNull();
  document.body.append(toast());
  await flush();
  expect(document.querySelector("[data-monokai-archive-toast]")).toBeNull();
});

test("streaming text and leaf nodes leave existing siblings alone, while nested toasts still work", async () => {
  const stream = document.createElement("p");
  const leaf = document.createElement("span");
  leaf.textContent = "code";
  document.body.append(stream);
  const controller = new AbortController();
  const dispose = mountToastTags({ signal: controller.signal });
  try {
    const parentScans = spyOn(stream, "querySelectorAll");
    const leafScans = spyOn(leaf, "querySelectorAll");
    stream.append("new text", leaf);
    const list = document.createElement("ol");
    const archived = toast();
    list.append(archived);
    document.body.append(list);
    await flush();
    expect(archived.hasAttribute("data-monokai-archive-toast")).toBe(true);
    expect(parentScans).not.toHaveBeenCalled();
    expect(leafScans).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});
