/**
 * Double taps on the banner's rows, in Chromium with a finger. Opening or closing a row slides the
 * list, so what is under the finger for the second tap is known only where there is layout.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { build, type Rollup } from "vite";
import { compileClasses, CONTROLS_CSS, ROOT, TOUCH_TYPE } from "../../test/browser-css.ts";

const CAPTAIN = resolve(ROOT, "plugins/captain");

/** The page's script: the banner and its fixtures, which only name `vitest` for their checks. */
async function bundle(): Promise<string> {
  const built = (await build({
    configFile: false,
    root: CAPTAIN,
    logLevel: "error",
    resolve: { tsconfigPaths: true },
    define: { __BB_PLUGIN_ID__: '"captain"', "process.env.NODE_ENV": '"test"' },
    plugins: [
      {
        name: "no-vitest",
        enforce: "pre",
        resolveId: (id) => (id === "vitest" ? "\0vitest" : undefined),
        load: (id) => (id === "\0vitest" ? "export const expect = null, vi = null;" : undefined),
      },
    ],
    build: {
      write: false,
      minify: false,
      lib: { entry: "test/browser-banner.ts", formats: ["iife"], name: "page" },
    },
  })) as Rollup.RollupOutput[];
  const chunk = built.flatMap(({ output }) => output).find(({ type }) => type === "chunk");
  return (chunk as Rollup.OutputChunk).code;
}

/** Every word of the sources that draw the banner: its classes are among them. */
const words = ["plugins/captain/src/app", "packages/ui/src"].flatMap((dir) =>
  readdirSync(resolve(ROOT, dir))
    .filter((name) => /(?<!\.test)\.tsx?$/u.test(name))
    .flatMap((name) => readFileSync(resolve(ROOT, dir, name), "utf8").split(/[\s"'`]+/u)),
);

declare global {
  interface Window {
    /** How many clicks the page has seen. */
    clicks: number;
  }
}

let browser: Browser;
let script: string;
let css: string;
beforeAll(async () => {
  [browser, script, css] = await Promise.all([
    chromium.launch(),
    bundle(),
    compileClasses(words).then((classes) => classes + CONTROLS_CSS + TOUCH_TYPE),
  ]);
}, 120_000);
afterAll(async () => void (await browser?.close()));

const ROWS = ["ask:a1", "ask:a2", "ask:a3", "ask:a4"];

/**
 * `low`: a window where the list scrolls, open or closed, so its rows keep their place at the top.
 * `end`: how far along a closed row is beside its Ship, and over an open title's Dismiss.
 */
describe.each([
  { width: 360, low: 380, end: 0.75 },
  { width: 512, low: 384, end: 0.898 },
  { width: 728, low: 400, end: 0.929 },
])("in a banner $width px wide", ({ width, low, end }) => {
  /** The banner over a composer, as bb places it: a taller one grows upward until it has to scroll. */
  async function openPage(height: number): Promise<Page> {
    const context = await browser.newContext({
      viewport: { width: width < 500 ? 392 : 1024, height },
      hasTouch: true,
      isMobile: true,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    const body = `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}
      body { margin: 0; height: 100vh; display: flex; flex-direction: column; justify-content: end;
        align-items: center; padding-bottom: 150px; box-sizing: border-box }
      body > div { width: ${width}px }</style><body>`;
    // A page of some site, so the banner has storage.
    await page.route("**/*", (route) => route.fulfill({ contentType: "text/html", body }));
    await page.goto("http://captain.test/");
    await page.addScriptTag({ content: script });
    await page.evaluate(() => {
      window.clicks = 0;
      window.addEventListener("click", () => window.clicks++, true);
    });
    return page;
  }

  /** Two taps `gap` ms apart on a fresh banner, and what they came to. */
  async function doubleTap(
    page: Page,
    at: { target: string; across?: number; gap: number; open?: string; tasks?: number },
  ) {
    const { target, across = 0.5, gap, open, tasks } = at;
    /** On what a phone shows by itself, the first tap is on the line of tabs. */
    const few = tasks !== undefined;
    await page.evaluate((o) => window.captain.mount(o), { few, tasks });
    await page.locator('[aria-label="Ship BBP-2"]:enabled').waitFor();
    // Past the slide that showed all rows.
    if (!few) await page.waitForTimeout(250);
    if (target.startsWith("[role=tab]"))
      await page.locator("[role=tab]", { hasText: "Running" }).evaluate((tab: HTMLElement) =>
        // Radix's tabs listen for the press. Then the tap is on the way back.
        tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })),
      );
    // A key's click, which is no tap to follow.
    if (open !== undefined)
      await page
        .locator(`[data-captain-item="${open}"] [data-captain-toggle]`)
        .evaluate((toggle: HTMLElement) => toggle.click());
    await page.locator(target).scrollIntoViewIfNeeded();
    const box = (await page.locator(target).boundingBox())!;
    const point = { x: box.x + box.width * across, y: box.y + box.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    // Each tap carries its own time, so the gap is what it says however long the page takes.
    const tap = async (timestamp: number) => {
      const touch = (type: "touchStart" | "touchEnd", touchPoints: (typeof point)[]) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints, timestamp });
      await touch("touchStart", [point]);
      await touch("touchEnd", []);
    };
    // The taps are dated from a second ago, and a page can have no event from before it was there.
    await page.waitForFunction(() => performance.now() > 1_050);
    const before = await page.evaluate(() => window.clicks);
    const start = Date.now() / 1000 - 1;
    await tap(start);
    await page.waitForFunction(
      ([row, line]) =>
        line
          ? window.captain.state().all || document.querySelector("[data-captain-item]") !== null
          : window.captain.state().open !== row,
      [open ?? null, few] as const,
    );
    // Showing all rows has to slide them in before one is under the finger.
    if (few) await page.waitForTimeout(250);
    const under = await page.evaluate(({ x, y }) => {
      const button = document.elementFromPoint(x, y)?.closest("button");
      return button?.ariaLabel || button?.textContent || "";
    }, point);
    await tap(start + gap / 1000);
    // A tap the page has not seen yet proves nothing, and detaching would call it off.
    await page.waitForFunction((clicks) => window.clicks === clicks, before + 2);
    await page.waitForTimeout(50);
    await cdp.detach();
    return { under, ...(await page.evaluate(() => window.captain.state())) };
  }

  // The line moves up from under the finger as more rows show, and a row or its Ship is there next.
  if (width < 500)
    test.each([
      ["More", "[data-captain-fold]", 0],
      ["a tab whose list is taller", "[role=tab]:first-child", 1],
    ])(
      "the second tap on %s does nothing",
      async (_, target, tasks) => {
        const page = await openPage(844);
        for (const across of [0.2, 0.5, 0.8])
          for (const gap of [150, 450]) {
            const came = await doubleTap(page, { target, across, gap, tasks });
            const at = `at ${across}, ${gap} ms`;
            expect(came, at).toMatchObject({ sent: [], open: null, all: tasks === 0 });
            // A row's own button was there to be pressed, and not the line.
            expect(came.under, at).toMatch(/Change|BBP|cache|Ship|Dismiss/u);
          }
        await page.context().close();
      },
      120_000,
    );

  // A phone's list has more room once a row is open, so its answers are there in a taller window.
  const answers = width < 512 ? 480 : low;
  test.each([...new Set([844, answers, low])])(
    "in a window %ipx high the second tap does nothing",
    async (height) => {
      const page = await openPage(height);
      const under: string[] = [];
      for (const key of ["ask:a1", "ask:a2"]) {
        const target = `[data-captain-item="${key}"] [data-icon="ChevronUp"]`;
        const came = await doubleTap(page, { target, gap: 450, open: key });
        expect(came, `the chevron of ${key}`).toMatchObject({ sent: [], open: null });
        // Past the guard the press counts. Where a row has its X, it falls on neither that nor Ship.
        if (width >= 512) {
          const late = await doubleTap(page, { target, gap: 700, open: key });
          expect(late.sent, `the chevron of ${key}, late`).toEqual([]);
          // In a tall window the closed row is no longer under the finger.
          if (height === low)
            await page.waitForFunction((open) => window.captain.state().open === open, key);
        }
        under.push(came.under);
      }
      for (const key of ROWS)
        for (const across of [0.15, 0.4, end]) {
          const target = `[data-captain-item="${key}"]`;
          const came = await doubleTap(page, { target, across, gap: 300 });
          expect(came, `${key} at ${across}`).toMatchObject({ sent: [], open: key });
          under.push(came.under);
        }
      // The rows whose own button opens them.
      for (const key of ["ask:a3", "ask:a4"])
        for (const gap of [200, 450]) {
          const target = `[data-captain-item="${key}"] [data-captain-opens]`;
          const came = await doubleTap(page, { target, gap });
          expect(came, `the button of ${key}`).toMatchObject({ sent: [], open: key });
          under.push(came.under);
        }
      // Each was there to be pressed.
      const names = [
        ...(height === low && width < 512 ? [/^Ship BBP-1$/u] : []),
        ...(height === low ? [/^Dismiss/u] : []),
        ...(height === answers ? [/^(?:Don’t ship|Redis)/u] : []),
      ];
      for (const name of names) expect(under).toContainEqual(expect.stringMatching(name));
      await page.context().close();
    },
    120_000,
  );
});
