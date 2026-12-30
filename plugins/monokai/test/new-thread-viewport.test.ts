import { afterEach, beforeEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountNewThreadLayout } from "../app/new-thread-layout.ts";

installDom();

const marker = "data-monokai-compose-viewport";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const media = Object.assign(new window.EventTarget(), { matches: true });
const originalMatchMedia = window.matchMedia;
let controller: AbortController;

beforeEach(() => {
  controller = new AbortController();
  media.matches = true;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value(query: string) {
      expect(query).toBe("(width > 767px)");
      return media;
    },
  });
});

afterEach(() => {
  controller.abort();
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  document.body.replaceChildren();
});

function setDesktop(matches: boolean) {
  media.matches = matches;
  media.dispatchEvent(new window.Event("change"));
}

function viewport() {
  const node = document.createElement("div");
  node.innerHTML = '<div data-testid="root-compose-compact-home"></div>';
  document.body.append(node);
  return node;
}

test("marks only mounted home wrappers and releases them on replacement or disposal", async () => {
  const first = viewport();
  mountNewThreadLayout({ signal: controller.signal });
  expect(first.hasAttribute(marker)).toBe(true);

  const late = viewport();
  first.replaceChildren();
  await flush();
  expect(first.hasAttribute(marker)).toBe(false);
  expect(late.hasAttribute(marker)).toBe(true);

  const replacement = viewport();
  const home = replacement.firstElementChild;
  if (!home) throw new Error("Missing home");
  late.replaceChildren(home);
  await flush();
  expect(late.hasAttribute(marker)).toBe(true);
  expect(replacement.hasAttribute(marker)).toBe(false);

  controller.abort();
  expect(late.hasAttribute(marker)).toBe(false);
  const after = viewport();
  await flush();
  expect(after.hasAttribute(marker)).toBe(false);
});

test("only searches for desktop wrappers while the desktop media query matches", async () => {
  media.matches = false;
  mountNewThreadLayout({ signal: controller.signal });
  const unrelated = document.createElement("div");
  unrelated.append(document.createElement("p"));
  const search = vi.fn(() => document.querySelectorAll("never-matches"));
  Object.defineProperty(unrelated, "querySelectorAll", { value: search });
  document.body.append(unrelated);
  const home = viewport();
  await flush();
  expect(search).not.toHaveBeenCalled();
  expect(home.hasAttribute(marker)).toBe(false);

  setDesktop(true);
  expect(home.hasAttribute(marker)).toBe(true);
  setDesktop(false);
  expect(home.hasAttribute(marker)).toBe(false);
  document.body.append(unrelated);
  await flush();
  expect(search).not.toHaveBeenCalled();
  setDesktop(true);
  expect(home.hasAttribute(marker)).toBe(true);
});
