import { readFile } from "node:fs/promises";
import { expect, test } from "bun:test";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import plugin from "../server.ts";
import { UI_FONT_OPTIONS, UI_FONT_STACKS } from "../shared/ui-font.ts";

for (const uiFont of UI_FONT_OPTIONS) {
  test(`initial palette requests the saved ${uiFont} stack`, async () => {
    const { bb, harness } = createFakePluginHost({ pluginId: "monokai", settings: { uiFont } });
    try {
      plugin(bb);
      const css = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
      expect(css.startsWith('@import "/api/v1/plugins/monokai/http/ui-font.css";')).toBe(true);
      const response = await harness.behavior.fetchHttp("GET", "/ui-font.css");
      expect(response.headers.get("Content-Type")).toContain("text/css");
      expect(await response.text()).toBe(
        `:root { --bb-monokai-ui-font: ${UI_FONT_STACKS[uiFont]}; }`,
      );
    } finally {
      await harness.lifecycle.dispose();
    }
  });
}
