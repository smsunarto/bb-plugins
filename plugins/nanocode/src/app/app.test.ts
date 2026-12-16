import assert from "node:assert/strict";
import { test } from "node:test";
import { installDom } from "@bb-plugins/testing";

test("the settings hit area matches late and replaced switches and is removed on unload", async () => {
  installDom();
  const { loadPluginApp, mountPluginContentScripts } =
    await import("@get-bb/plugin-sdk/testing/app");
  const app = await loadPluginApp(() => import("./app.ts"));
  const instance = await mountPluginContentScripts(app, { pluginId: "nanocode" });
  const selector = "style[data-nanocode-settings]";
  const style = document.querySelector(selector);
  assert.ok(style);
  const target = style.textContent?.match(/(\[data-testid=.*?\])::before/)?.[1];
  assert.ok(target);
  const section = document.createElement("div");
  section.dataset.testid = "plugin-detail-nanocode";
  const other = document.createElement("button");
  other.setAttribute("role", "switch");
  document.body.append(section, other);
  try {
    for (let i = 0; i < 2; i++) {
      const button = other.cloneNode();
      section.replaceChildren(button);
      assert.deepEqual(Array.from(document.querySelectorAll(target)), [button]);
      assert.equal(document.querySelectorAll(selector).length, 1);
    }
  } finally {
    section.remove();
    other.remove();
    await instance.lifecycle.dispose();
  }
  assert.equal(document.querySelector(selector), null);
});
