import { afterEach, expect, test } from "vite-plus/test";
import type { ExperimentalPanelTabs } from "@get-bb/plugin-sdk/app";
import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { installDom } from "@bb-plugins/testing";

import {
  matchesKeyShortcut,
  mountPanelNewTab,
  panelOpenRedirect,
  pressPanelNewTab,
  takePanelOpenRedirect,
  usePanelOpensToNewTab,
} from "../app/panel-new-tab.ts";

installDom();

const info = {
  key: "thread-info",
  title: "Info",
  status: null,
  closable: false,
  detail: { kind: "info" },
} as const;
const file = {
  key: "file:a.ts",
  title: "a.ts",
  status: null,
  closable: true,
  detail: { kind: "file", path: "a.ts" },
} as const;
const newTab = {
  key: "new-tab",
  title: "New tab",
  status: null,
  closable: true,
  detail: { kind: "new-tab" },
} as const;

function panel(
  open: boolean,
  selectedKey: string | null,
  tabs: ExperimentalPanelTabs["tabs"],
): ExperimentalPanelTabs {
  return { open, selectedKey, tabs };
}

test("a toggle that falls back to Info creates a new tab", () => {
  const closed = panel(false, null, [info]);
  const opened = panel(true, info.key, [info]);
  expect(panelOpenRedirect(closed, opened)).toEqual({ kind: "create" });
});

const key = (
  init: Partial<
    Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">
  >,
) => ({
  key: "",
  code: "",
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...init,
});

test("matches bb's toggle shortcut by key or code, with exact modifiers", () => {
  const ctrlBackslash = key({ key: "\\", code: "Backslash", ctrlKey: true });
  expect(matchesKeyShortcut(ctrlBackslash, "Control+\\")).toBe(true);
  expect(matchesKeyShortcut(ctrlBackslash, "Control+Backslash")).toBe(true);
  expect(matchesKeyShortcut({ ...ctrlBackslash, shiftKey: true }, "Control+\\")).toBe(false);
  expect(matchesKeyShortcut(ctrlBackslash, "Meta+\\")).toBe(false);
  expect(
    matchesKeyShortcut(
      key({ key: "B", code: "KeyB", metaKey: true, shiftKey: true }),
      "Meta+Shift+B",
    ),
  ).toBe(true);
  expect(matchesKeyShortcut(ctrlBackslash, "Meta+\\ Control+\\")).toBe(true);
});

// bb's DOM around the new-tab button: the desktop panel, or the phone shelf.
const PHONE_SHELF = '<div data-testid="secondary-panel-shelf"></div>';
const TOGGLE = '<button aria-label="Show right panel" aria-keyshortcuts="Control+\\"></button>';
const closed = panel(false, info.key, [info, newTab]);
const opened = panel(true, info.key, [info, newTab]);

let dispose: (() => void) | null = null;
afterEach(() => {
  dispose?.();
  dispose = null;
  document.body.innerHTML = "";
});

/** Mounts the content script and returns the presses each new-tab button gets. */
function mountWith(html: string) {
  document.body.innerHTML = html;
  // jsdom only accepts its own AbortSignal.
  const controller = new window.AbortController();
  const disposer = mountPanelNewTab({ signal: controller.signal, document });
  dispose = () => {
    controller.abort();
    void disposer();
  };
  const presses: string[] = [];
  document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest("button[data-panel-new-tab]");
    if (button)
      presses.push(button.parentElement?.id || button.parentElement?.dataset["testid"] || "page");
  });
  return presses;
}

function addNewTabButton(container: string) {
  const button = document.createElement("button");
  button.setAttribute("data-panel-new-tab", "");
  document.querySelector(container)!.append(button);
}

const frames = (count: number) =>
  new Promise<void>((resolve) => {
    const step = (left: number) =>
      left === 0 ? resolve() : requestAnimationFrame(() => step(left - 1));
    step(count);
  });

test("a cancelled or disposed press waiting for the button never lands", async () => {
  const presses = mountWith(PHONE_SHELF);
  let cancelled = false;
  pressPanelNewTab(() => cancelled);
  cancelled = true;
  addNewTabButton('[data-testid="secondary-panel-shelf"]');
  await frames(2);
  pressPanelNewTab(() => false);
  expect(presses).toEqual(["secondary-panel-shelf"]);

  presses.length = 0;
  dispose?.();
  dispose = null;
  pressPanelNewTab(() => false);
  expect(presses).toEqual([]);
});

test("opening a specific tab consumes the toggle even when no redirect is needed", () => {
  mountWith(TOGGLE);
  const button = document.querySelector("button")!;
  button.click();
  expect(takePanelOpenRedirect(closed, panel(true, file.key, [info, file, newTab]))).toEqual({
    kind: "none",
  });
  expect(takePanelOpenRedirect(closed, opened)).toEqual({ kind: "none" });

  button.click();
  expect(takePanelOpenRedirect(closed, closed)).toEqual({ kind: "none" });
  expect(takePanelOpenRedirect(closed, opened)).toEqual({ kind: "select", key: newTab.key });
});

test("the shortcut records intent only while a thread hook is mounted", () => {
  mountWith(TOGGLE);
  function pressShortcut() {
    document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "\\", ctrlKey: true }));
  }
  pressShortcut();
  expect(takePanelOpenRedirect(closed, opened)).toEqual({ kind: "none" });

  const slot = renderSlot(
    {
      component: () => {
        usePanelOpensToNewTab();
        return null;
      },
    },
    {},
  );
  try {
    pressShortcut();
    expect(takePanelOpenRedirect(closed, opened)).toEqual({ kind: "select", key: newTab.key });
  } finally {
    slot.lifecycle.unmount();
  }
  pressShortcut();
  expect(takePanelOpenRedirect(closed, opened)).toEqual({ kind: "none" });
});
