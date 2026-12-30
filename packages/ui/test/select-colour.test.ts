import { browserScript } from "@bb-plugins/testing/browser";
/**
 * A select says by its colour whether something is chosen: the placeholder is muted, a value is in
 * full ink. In Chromium, with Tailwind's rules for the rendered classes, on a desktop and a phone,
 * whose select draws its own list.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";
import { compile } from "tailwindcss";
import { chromium } from "playwright-core";

const INK = "rgb(0, 0, 0)";
const MUTED = "rgb(120, 120, 120)";
const OWN = "rgb(200, 100, 0)";

test("an empty select is muted and a chosen value is in full ink, unless its caller says", async () => {
  const script = await browserScript(
    new URL("./fixtures/select-colour-entry.tsx", import.meta.url).pathname,
    {
      stub: { specifier: "./icon", source: "export const Icon = () => null;" },
    },
  );
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const { build: rules } = await compile(
    `@import "tailwindcss";
@theme inline { --color-foreground: ${INK}; --color-muted-foreground: ${MUTED}; --color-warning: ${OWN}; }`,
    {
      loadStylesheet: async () => ({
        path,
        base: process.cwd(),
        content: readFileSync(path, "utf8"),
      }),
    },
  );
  const browser = await chromium.launch();
  try {
    for (const width of [1280, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 800 } });
      await page.setContent('<!doctype html><body><div id="root"></div></body>');
      await page.addScriptTag({ content: script });
      await page.getByRole("combobox").first().waitFor();
      const classes = await page.evaluate(() =>
        Array.from(document.querySelectorAll("[class]"), (el) => Array.from(el.classList)).flat(),
      );
      await page.addStyleTag({
        content: `${rules(classes)} * { transition: none !important }`,
      });
      const colour = (name: string) =>
        page
          .getByRole("combobox", { name, exact: true })
          .evaluate((el) => getComputedStyle(el).color);
      expect(await colour("empty")).toBe(MUTED);
      expect(await colour("chosen")).toBe(INK);
      expect(await colour("own colour")).toBe(OWN);
      expect(await colour("own colour, empty")).toBe(MUTED);
      await page.close();
    }
  } finally {
    await browser.close();
  }
}, 60_000);
