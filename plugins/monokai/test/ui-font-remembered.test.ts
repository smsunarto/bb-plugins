import { afterEach, expect, test } from "bun:test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { cleanup } = await import("@testing-library/react");
const { mountRememberedUiFont, UiFontBridge } = await import("../app/ui-font-bridge.ts");

const font = () => document.documentElement.style.getPropertyValue("--bb-monokai-ui-font");

afterEach(() => {
  cleanup();
  localStorage.clear();
});

test("a reload draws the last known font before the setting is read, then follows the setting", () => {
  expect(mountRememberedUiFont({ signal: new AbortController().signal })).toBeUndefined();
  renderSlot({ component: UiFontBridge }, {}, { settings: { uiFont: "SF Pro" } });
  cleanup();
  expect(font()).toBe("");

  const page = new AbortController();
  const dispose = mountRememberedUiFont({ signal: page.signal });
  expect(font()).toContain("SF Pro");
  // Changed in another browser since: the setting wins, and is what the next load starts from.
  renderSlot({ component: UiFontBridge }, {}, { settings: { uiFont: "Inter (Default)" } });
  expect(font()).toContain("Inter");
  expect(font()).not.toContain("SF Pro");
  cleanup();
  dispose?.();
  expect(font()).toBe("");
  mountRememberedUiFont({ signal: page.signal });
  expect(font()).toContain("Inter");
  page.abort();
  expect(font()).toBe("");
});

// A reload mounts the new build's copies beside the old one's, which then end in either order.
test.each(["content script first", "slot first"])(
  "a reload keeps the setting's font when the old build ends its %s",
  async (order) => {
    localStorage.setItem("bb-monokai:ui-font", "SF Pro");
    const load = (build: string): Promise<typeof import("../app/ui-font-bridge.ts")> =>
      import(`../app/ui-font-bridge.ts?${order}-${build}`);
    const settings = { settings: { uiFont: "SF Pro" } };
    const [before, after] = [await load("old"), await load("new")];
    const signal = new AbortController().signal;

    const oldScript = before.mountRememberedUiFont({ signal });
    const oldSlot = renderSlot({ component: before.UiFontBridge }, {}, settings);
    const newScript = after.mountRememberedUiFont({ signal });
    if (order === "content script first") oldScript?.();
    oldSlot.unmount();
    const newSlot = renderSlot({ component: after.UiFontBridge }, {}, settings);
    if (order === "slot first") oldScript?.();
    expect(font()).toContain("SF Pro");

    newSlot.unmount();
    newScript?.();
    expect(font()).toBe("");
  },
);
