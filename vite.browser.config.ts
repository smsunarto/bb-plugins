import type { BrowserCommand } from "vite-plus/test/node";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineConfig } from "vite-plus";
import { BROWSER_TESTS } from "./scripts/test-projects.ts";
import { tests } from "./vite.package.config.ts";

/** A finger's tap at a point of the page. Vitest's own clicks are the mouse's. */
const tap: BrowserCommand<[x: number, y: number]> = ({ iframe }, x, y) =>
  iframe.locator("html").tap({ position: { x, y }, force: true });

// Without the glide, a wheel has moved everything it will by the next frame.
const launchOptions = { args: ["--disable-smooth-scrolling"] };

/**
 * Tests that run inside Chromium, for what jsdom can't show. The file's name picks the window:
 * `*.desktop.test.ts` has a mouse, `*.phone.test.ts` a touchscreen, and `*.browser.test.ts` runs
 * in both.
 */
export default defineConfig({
  // Captain's is the only plugin code here that asks for its own name.
  define: { __BB_PLUGIN_ID__: '"captain"' },
  test: {
    ...tests,
    // Those are for Node and jsdom.
    setupFiles: [],
    // Also what Vite looks through for the libraries to get ready, which is the whole repo by default.
    include: [BROWSER_TESTS],
    // After the other projects: Chromium beside all of their workers takes a run from 2 GB to 3 GB.
    sequence: { groupOrder: 1 },
    browser: {
      enabled: true,
      headless: true,
      ui: false,
      screenshotFailures: false,
      provider: playwright({ launchOptions }),
      commands: { tap },
      instances: [
        {
          browser: "chromium",
          name: "desktop",
          include: ["**/*.{browser,desktop}.test.ts"],
          viewport: { width: 1280, height: 900 },
        },
        {
          browser: "chromium",
          name: "phone",
          include: ["**/*.{browser,phone}.test.ts"],
          viewport: { width: 390, height: 844 },
          provider: playwright({
            launchOptions,
            contextOptions: { hasTouch: true, isMobile: true },
          }),
        },
      ],
    },
  },
});
