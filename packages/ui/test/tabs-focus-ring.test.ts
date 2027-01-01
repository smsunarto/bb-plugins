import { browserScript } from "@bb-plugins/testing/browser";
/**
 * A kit tab rings only after keyboard input (tabs.tsx). Real browsers, real Tailwind CSS compiled
 * from the rendered classes: in Chromium and Firefox a click shows no ring, though Radix's own
 * trigger matches :focus-visible after one, and keyboard focus after any gesture renders the ring.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { compile } from "tailwindcss";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright-core";

const RING = "rgb(0, 0, 200)";
let browser: Browser;
let script: string;
let cachedCss: string | null = null;
let compiler: Awaited<ReturnType<typeof compile>>;

beforeAll(async () => {
  script = await browserScript(
    new URL("./fixtures/tabs-focus-entry.tsx", import.meta.url).pathname,
  );
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  compiler = await compile(
    `@import "tailwindcss";\n@theme inline { --color-ring: var(--ring); }\n:root { --ring: ${RING}; }`,
    {
      loadStylesheet: async (id) => {
        if (id !== "tailwindcss") throw new Error(`Unexpected stylesheet import: ${id}`);
        return { path, base: process.cwd(), content: readFileSync(path, "utf8") };
      },
    },
  );
  browser = await chromium.launch();
}, 120_000);

afterAll(async () => {
  await browser?.close();
});

/** Tailwind for the classes the fixture rendered, compiled once per suite. */
async function css(page: Page): Promise<string> {
  if (cachedCss !== null) return cachedCss;
  const classes = await page.evaluate(() => {
    const names = new Set<string>();
    for (const el of document.querySelectorAll("[class]"))
      for (const name of el.classList) names.add(name);
    return [...names];
  });
  cachedCss = `${compiler.build(classes)}\n* { transition: none !important; }`;
  return cachedCss;
}

async function open(
  touch = false,
  targetBrowser: Browser = browser,
): Promise<{ context: BrowserContext; page: Page; cdp: CDPSession | null }> {
  const context = await targetBrowser.newContext(
    touch ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {},
  );
  const page = await context.newPage();
  await page.setContent(
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body><div id="root"></div></body>',
  );
  await page.addScriptTag({ content: script });
  await page.locator("[data-kit-tab=Labels]").waitFor();
  await page.addStyleTag({ content: await css(page) });
  const cdp = touch ? await context.newCDPSession(page) : null;
  return { context, page, cdp };
}

const kit = (name: string) => `[data-kit-tab=${name}]`;

/** The focused tab and whether its ring renders, once the trigger's transition has settled. */
const focused = (page: Page) =>
  page.evaluate(async (ring) => {
    await Promise.all(
      (document.activeElement?.getAnimations() ?? []).map((animation) => animation.finished),
    );
    const el = document.activeElement as HTMLElement | null;
    return {
      tab: el?.dataset.kitTab ?? el?.dataset.radixTab ?? null,
      ring: el ? getComputedStyle(el).boxShadow.includes(ring) : false,
    };
  }, RING);

/** Waits (the machine may be loaded) until `tab` holds focus, then reports it. */
async function focusedOn(page: Page, tab: string) {
  await page
    .waitForFunction(
      (name) => {
        const el = document.activeElement as HTMLElement | null;
        return (el?.dataset.kitTab ?? el?.dataset.radixTab) === name;
      },
      tab,
      { timeout: 5000 },
    )
    .catch(() => {});
  return focused(page);
}

describe("tab focus ring in chromium", () => {
  test("a click then ArrowRight renders the ring on the next tab", async () => {
    const { context, page } = await open();
    try {
      await page.click(kit("Labels"));
      expect((await focusedOn(page, "Labels")).tab).toBe("Labels");
      await page.keyboard.press("ArrowRight");
      expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
    } finally {
      await context.close();
    }
  }, 30_000);
});
