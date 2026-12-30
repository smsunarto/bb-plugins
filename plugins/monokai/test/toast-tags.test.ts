import { afterEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountToastTags } from "../app/toast-tags.ts";

installDom();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
afterEach(() => document.body.replaceChildren());

function toast() {
  const element = document.createElement("li");
  element.className = "bb-app-toast";
  element.setAttribute("data-sonner-toast", "");
  element.innerHTML = `<div data-testid="app-toast-title">Thread archived</div><p></p><button>Undo</button>`;
  return element;
}

test("streaming text and leaf nodes leave existing siblings alone, while nested toasts still work", async () => {
  const stream = document.createElement("p");
  const leaf = document.createElement("span");
  leaf.textContent = "code";
  document.body.append(stream);
  const controller = new AbortController();
  const dispose = mountToastTags({ signal: controller.signal });
  try {
    const parentScans = vi.spyOn(stream, "querySelectorAll");
    const leafScans = vi.spyOn(leaf, "querySelectorAll");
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
