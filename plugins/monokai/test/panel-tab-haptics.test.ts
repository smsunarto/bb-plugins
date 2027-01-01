import { afterEach, beforeEach, expect, test } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";
import { mountPanelTabHaptics } from "../app/panel-tab-haptics.ts";

installDom();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let controller: AbortController;
let ticks: number;
let first: HTMLButtonElement;
let second: HTMLButtonElement;

const tab = (pager: Element, pressed: boolean) => {
  const pill = document.createElement("div");
  pill.setAttribute("data-tab-pill", "");
  const button = document.createElement("button");
  button.setAttribute("aria-pressed", String(pressed));
  pill.append(button);
  pager.append(pill);
  return button;
};

beforeEach(() => {
  const pager = document.createElement("div");
  pager.setAttribute("data-testid", "mobile-panel-tab-pager");
  document.body.append(pager);
  first = tab(pager, true);
  second = tab(pager, false);
  ticks = 0;
  controller = new AbortController();
  mountPanelTabHaptics({ signal: controller.signal, haptic: () => ticks++ });
});

afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  Reflect.deleteProperty(window as { bb?: unknown }, "bb");
});

test("forwards tab switches to the native shell selection haptic by default", async () => {
  controller.abort();
  const bridgeController = new AbortController();
  const posted: unknown[] = [];
  (window as { bb?: unknown }).bb = {
    native: {
      bridgeVersion: 5,
      capabilities: ["haptic"],
      post: (m: unknown) => posted.push(m),
    },
  };
  mountPanelTabHaptics({ signal: bridgeController.signal });

  first.setAttribute("aria-pressed", "false");
  second.setAttribute("aria-pressed", "true");
  await flush();

  bridgeController.abort();
  expect(posted).toEqual([{ type: "haptic", kind: "selection" }]);
});
