import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountPluginPageMarker } from "../app/plugin-page-marker.ts";

installDom();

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

function mount() {
  const controller = new AbortController();
  const dispose = mountPluginPageMarker({ signal: controller.signal });
  return { controller, dispose };
}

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

/** Source Control's Review tab: a page with its Ask box, a conversation in a dialog, over it. */
function reviewTab(open: boolean) {
  const tab = marked("data-bb-plugin", "source-control");
  const ask = document.createElement("dialog");
  ask.toggleAttribute("open", open);
  ask.append(marked("data-thread-window", ""));
  tab.append(ask);
  return { tab, ask };
}

test("a tab with its own conversation stays a chat under a dialog that holds another", async () => {
  const chat = marked("data-thread-window", "");
  const { ask, tab: over } = reviewTab(true);
  const { panel: element, tab } = panel(chat, over);
  const { dispose } = mount();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  ask.remove();
  await flush();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  chat.remove();
  await flush();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(false);
  tab.append(chat);
  await flush();
  expect(element.hasAttribute(PANEL_CHAT)).toBe(true);
  dispose();
});
