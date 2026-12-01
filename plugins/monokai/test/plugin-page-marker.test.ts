import { afterEach, beforeEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";
import { mountPluginPageMarker } from "../app/plugin-page-marker.ts";

installDom();

const ATTRIBUTE = "data-monokai-plugin-page";
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const media = Object.assign(new window.EventTarget(), { matches: true });
const originalMatchMedia = window.matchMedia;

beforeEach(() => {
  media.matches = true;
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value(query: string) {
      expect(query).toBe("(max-width: 767px)");
      return media;
    },
  });
});

afterEach(() => {
  Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia });
  document.body.replaceChildren();
});

function setCompact(matches: boolean) {
  media.matches = matches;
  media.dispatchEvent(new window.Event("change"));
}

/** bb's content shell > main > a page: a plugin's panel body or another screen. */
function shell() {
  const element = document.createElement("div");
  element.setAttribute("data-app-content-shell", "");
  const main = document.createElement("main");
  element.append(main);
  document.body.append(element);
  return { shell: element, main };
}

function pluginPage() {
  const wrapper = document.createElement("div");
  const body = document.createElement("div");
  body.setAttribute("data-testid", "plugin-panel-body");
  wrapper.append(body);
  return wrapper;
}

function mount() {
  const controller = new AbortController();
  const dispose = mountPluginPageMarker({ signal: controller.signal });
  return { controller, dispose };
}

test("marks a plugin page present at mount", () => {
  const { shell: element, main } = shell();
  main.append(pluginPage());
  const { dispose } = mount();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);
  dispose();
});

test("marks a plugin page that mounts after the script", async () => {
  const { shell: element, main } = shell();
  const { dispose } = mount();
  main.append(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);
  dispose();
});

test("follows navigation to and away from a plugin page", async () => {
  const { shell: element, main } = shell();
  main.append(document.createElement("section"));
  const { dispose } = mount();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);

  main.replaceChildren(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);

  // Another plugin's page replaces the first in one render.
  main.replaceChildren(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);

  main.replaceChildren(document.createElement("section"));
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  dispose();
});

test("ignores re-renders inside a page and unrelated mutations", async () => {
  const { shell: element, main } = shell();
  const page = pluginPage();
  main.append(page);
  const { dispose } = mount();
  page.firstElementChild!.append(document.createElement("ul"));
  page.firstElementChild!.replaceChildren(document.createElement("p"));
  document.body.append(document.createElement("aside"));
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);
  dispose();
});

test("does not observe above the compact width", async () => {
  media.matches = false;
  const { shell: element, main } = shell();
  main.append(pluginPage());
  const { dispose } = mount();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  main.replaceChildren(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  dispose();
});

test("crossing the breakpoint with a page open marks and unmarks it", async () => {
  media.matches = false;
  const { shell: element, main } = shell();
  main.append(pluginPage());
  const { dispose } = mount();

  setCompact(true);
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);

  setCompact(false);
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  // Stopped: a new page above the breakpoint stays unmarked.
  main.replaceChildren(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);

  setCompact(true);
  expect(element.hasAttribute(ATTRIBUTE)).toBe(true);
  dispose();
});

test("disposal on abort removes the mark and stops observing", async () => {
  const { shell: element, main } = shell();
  main.append(pluginPage());
  const { controller } = mount();
  controller.abort();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  main.replaceChildren(pluginPage());
  await flush();
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  setCompact(true);
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
});
