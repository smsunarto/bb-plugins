import { afterEach, expect, test, vi } from "vite-plus/test";
import { installDom } from "@bb-plugins/testing";

installDom();
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { cleanup } = await import("@testing-library/react");

const font = () => document.documentElement.style.getPropertyValue("--bb-monokai-ui-font");

afterEach(() => {
  cleanup();
  localStorage.clear();
});

// A reload mounts the new build's copies beside the old one's, which then end in either order.
test.each(["content script first", "slot first"])(
  "a reload keeps the setting's font when the old build ends its %s",
  async (order) => {
    localStorage.setItem("bb-monokai:ui-font", "SF Pro");
    const load = () => {
      vi.resetModules();
      return import("../app/ui-font-bridge.ts");
    };
    const settings = { settings: { uiFont: "SF Pro" } };
    const [before, after] = [await load(), await load()];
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
