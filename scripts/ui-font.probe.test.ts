import { describe, expect, test } from "bun:test";
import { chromium } from "playwright";

import { UI_FONT_STACKS } from "../plugins/monokai/shared/ui-font.ts";
import { probeUiFont } from "./ui-font.ts";

const glyphs = (faces: Array<{ glyphs: number }>) =>
  faces.reduce((sum, face) => sum + face.glyphs, 0);

describe("ui-font probe in Chromium", () => {
  test("counts all UI text visible in the viewport, fallback fonts included; skips offscreen, hidden, and code", async () => {
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      await page.setContent(`<style>
          :root { --font-sans: ${UI_FONT_STACKS["SF Pro"]}; }
          body { margin: 0; font-family: var(--font-sans); }
        </style>
        <p>aaaaaaaaaa</p>
        <p style="font-family: serif">bbbbbbb</p>
        <p style="position: absolute; top: 5000px">ccccc</p>
        <p style="position: absolute; left: -2000px">gggggg</p>
        <code>dddd</code>
        <p style="font-family: monospace">hhh</p>
        <p style="display: none">eee</p>
        <p style="visibility: hidden">ffff</p>
        <p style="opacity: 0">iiiii</p>`);
      const session = await page.context().newCDPSession(page);
      const probe = await probeUiFont(
        { send: (method, params) => session.send(method as never, params as never) },
        "SF Pro",
        0,
      );
      // aaaaaaaaaa (10) in the UI stack and bbbbbbb (7) in serif; nothing else.
      expect(probe.nodes).toBe(2);
      expect(glyphs(probe.faces)).toBe(17);
      expect(probe.exempt).toBe(2);
    } finally {
      await browser.close();
    }
  });
});
