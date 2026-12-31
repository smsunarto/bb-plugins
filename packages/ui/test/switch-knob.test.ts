/** The knob sits as far from the end of its track as from the top and bottom, on and off. */
import { browserScript } from "@bb-plugins/testing/browser";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { chromium } from "playwright-core";
import { compile } from "tailwindcss";
import { expect, test } from "vite-plus/test";

const { resolve } = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

test("the switch's knob has the same space on every side", async () => {
  const script = await browserScript(
    new URL("./fixtures/switch-entry.tsx", import.meta.url).pathname,
  );
  const tailwind = await compile('@import "tailwindcss";', {
    loadStylesheet: async (id, base) => {
      const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  const css = tailwind.build(read("../src/switch.tsx").match(/[^\s"`]+/g) ?? []);
  const browser = await chromium.launch();
  try {
    // Forced colours drop the ring that draws the edge, so a border takes its place.
    for (const [deviceScaleFactor, forcedColors] of [
      [1, "none"],
      [1.8, "none"],
      [2, "none"],
      [2, "active"],
    ] as const) {
      const page = await browser.newPage({ deviceScaleFactor, forcedColors });
      await page.setContent(
        `<style>${css} p { margin: 8px; height: 24px; }</style><div id="root"></div>`,
      );
      await page.addScriptTag({ content: script });
      const gaps = await page.locator('[role="switch"]').evaluateAll((switches) =>
        switches.map((track) => {
          const outer = track.getBoundingClientRect();
          const knob = track.firstElementChild!.getBoundingClientRect();
          const on = track.getAttribute("aria-checked") === "true";
          return [
            track.getAttribute("aria-label"),
            knob.top - outer.top,
            outer.bottom - knob.bottom,
            on ? outer.right - knob.right : knob.left - outer.left,
          ].map((value) => (typeof value === "number" ? Math.round(value * 100) / 100 : value));
        }),
      );
      expect([deviceScaleFactor, gaps]).toEqual([
        deviceScaleFactor,
        ["sm off", "sm on", "default off", "default on"].map((name) => [name, 2, 2, 2]),
      ]);
      expect(
        await page
          .locator('[role="switch"]')
          .first()
          .evaluate((track) => getComputedStyle(track).borderTopWidth),
      ).toBe(forcedColors === "active" ? "1px" : "0px");
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 60_000);
