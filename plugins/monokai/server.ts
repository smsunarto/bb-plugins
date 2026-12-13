// @smsunarto/bb-plugin-monokai — backend entry.
//
// The palette itself is declarative: `bb.themes` in package.json points BB at
// themes/bb-monokai.css. The runtime owns one setting; every open client reads
// it through the SDK's push-updated settings hook.
import type { BbPluginApi } from "@get-bb/plugin-sdk";

import {
  DEFAULT_UI_FONT,
  UI_FONT_OPTIONS,
  UI_FONT_STACKS,
  normalizeUiFont,
} from "./shared/ui-font.ts";

export default function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    uiFont: {
      type: "select",
      label: "UI font",
      description:
        "Applies to the full bb interface on mobile and desktop while bb Monokai is the selected palette. Code and the terminal stay monospace.",
      options: [...UI_FONT_OPTIONS],
      default: DEFAULT_UI_FONT,
    },
  });
  // The cached theme loads before the app bundle. Serve only known stacks,
  // leaving push updates to UiFontBridge once the app mounts.
  bb.http.route("GET", "/ui-font.css", async () => {
    const { uiFont } = await settings.get();
    const stack = UI_FONT_STACKS[normalizeUiFont(uiFont)];
    return new Response(`:root { --bb-monokai-ui-font: ${stack}; }`, {
      headers: { "Content-Type": "text/css", "Cache-Control": "private, no-cache" },
    });
  });
  bb.log.info("loaded — contributes the bb Monokai palette and UI font setting");
}
