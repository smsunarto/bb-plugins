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

const PANEL_CHAT = "data-monokai-panel-chat";

/** bb's phone right panel, portaled to the body, with one tab's content open in it. */
function panel(...content: Element[]) {
  const element = document.createElement("div");
  element.setAttribute("data-testid", "secondary-panel-shelf");
  const tab = document.createElement("div");
  tab.append(...content);
  element.append(tab);
  document.body.append(element);
  return { panel: element, tab };
}

function marked(attribute: string, value: string) {
  const element = document.createElement("div");
  element.setAttribute(attribute, value);
  return element;
}

test.each([
  ["a conversation", "data-thread-window", ""],
  ["bb's Side chat tab", "data-bb-plugin", "side-chat"],
  ["Kitchen Sink's Side chats tab", "data-testid", "side-chats-tab"],
  ["the Advisor's tab", "data-bb-plugin", "scott-advisor"],
])("marks the phone right panel for %s", async (_name, attribute, value) => {
  const { panel: element, tab } = panel(document.createElement("section"));
  const { dispose } = mount();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(false);
  tab.replaceChildren(marked(attribute, value));
  await flush();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  dispose();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(false);
});

test("unmarks the right panel when another tab replaces the chat", async () => {
  const { panel: element, tab } = panel(marked("data-thread-window", ""));
  const { dispose } = mount();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  tab.replaceChildren(marked("data-bb-plugin", "source-control"));
  await flush();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(false);
  dispose();
});

test("the main chat marks neither the panel beside it nor the page", async () => {
  const { shell: element, main } = shell();
  main.append(marked("data-thread-window", ""));
  const { panel: right } = panel(document.createElement("section"));
  const { dispose } = mount();
  expect(right.hasAttribute(PANEL_CHAT)).toBe(false);
  expect(element.hasAttribute(PANEL_CHAT)).toBe(false);
  expect(element.hasAttribute(ATTRIBUTE)).toBe(false);
  dispose();
});

test("a chat tab nested in plugin content is found with its own conversation", async () => {
  const chat = marked("data-bb-plugin", "scott-advisor");
  const { panel: element, tab } = panel();
  const { dispose } = mount();
  chat.append(marked("data-thread-window", ""));
  tab.append(chat);
  await flush();
  chat.replaceChildren();
  await flush();
  // The conversation reloads: the tab is still a chat.
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  dispose();
});
