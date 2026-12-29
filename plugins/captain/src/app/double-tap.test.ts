/**
 * Double taps on the banner's rows, in Chromium with a finger. Opening or closing a row slides the
 * list, so what is under the finger for the second tap is known only where there is layout.
 */
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "bun";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { compileClasses, CONTROLS_CSS, ROOT, TOUCH_TYPE } from "../../test/browser-css.ts";

const CAPTAIN = resolve(ROOT, "plugins/captain");

/** The page's script: the banner and its fixtures, which only name `vitest` for their checks. */
async function bundle(): Promise<string> {
  const built = await build({
    entrypoints: [resolve(CAPTAIN, "test/browser-banner.ts")],
    target: "browser",
    format: "iife",
    define: { __BB_PLUGIN_ID__: '"captain"', "process.env.NODE_ENV": '"test"' },
    plugins: [
      {
        name: "browser-fixture",
        setup(builder) {
          builder.onResolve({ filter: /^vitest$/ }, () => ({
            path: "vitest",
            namespace: "fixture",
          }));
          builder.onLoad({ filter: /^vitest$/, namespace: "fixture" }, () => ({
            contents: "export const expect = null, vi = null;",
            loader: "js",
          }));
        },
      },
    ],
  });
  const script = built.outputs.find((output) => output.kind === "entry-point");
  if (!script) throw new Error("Missing browser banner bundle");
  return script.text();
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

  type Tap = { target: string; across?: number; gap: number };
  /** Two taps `gap` ms apart at one place, the second once the first has `done` something. */
  async function tapTwice(page: Page, { target, across = 0.5, gap }: Tap, done: () => boolean) {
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
    await page.waitForFunction(done);
    // Rows that show or go have to slide first, before what is under the finger is what stays.
    await page.waitForTimeout(250);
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

  /** Shows a list with no tap to follow: Radix's tabs listen for the press. */
  const press = (page: Page, name: string) =>
    page
      .locator("[role=tab]", { hasText: name })
      .evaluate((tab) => void tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));

  /** A fresh banner with its changes checked, and past the slide that showed all rows. */
  async function mount(page: Page, scene?: Parameters<typeof window.captain.mount>[0]) {
    await page.evaluate((o) => window.captain.mount(o), scene);
    await page.locator('[aria-label="Ship BBP-2"]:enabled').waitFor();
    if (!scene?.few) await page.waitForTimeout(250);
  }

  /** Two taps on a row, closed or `open`, and what they came to. */
  async function doubleTap(page: Page, { open, ...tap }: Tap & { open?: string }) {
    await mount(page);
    // A key's click, which is no tap to follow.
    if (open !== undefined)
      await page
        .locator(`[data-captain-item="${open}"] [data-captain-toggle]`)
        .evaluate((toggle: HTMLElement) => toggle.click());
    await page.locator(tap.target).scrollIntoViewIfNeeded();
    return open === undefined
      ? tapTwice(page, tap, () => window.captain.state().open !== null)
      : tapTwice(page, tap, () => window.captain.state().open === null);
  }

  if (width < 500) {
    // The line moves up from under the finger as more rows show, and a row or its Ship is there next.
    test("the second tap on More, or on a tab whose list is taller, does nothing", async () => {
      const page = await openPage(844);
      for (const across of [0.2, 0.5, 0.8])
        for (const gap of [150, 450]) {
          const at = `at ${across}, ${gap} ms`;
          await mount(page, { few: true });
          const more = await tapTwice(
            page,
            { target: "[data-captain-fold]", across, gap },
            () => window.captain.state().all,
          );
          expect(more, at).toMatchObject({ sent: [], open: null, all: true });
          await mount(page, { few: true, tasks: 1 });
          await press(page, "Running");
          const tab = await tapTwice(
            page,
            { target: "[role=tab]:first-child", across, gap },
            () => document.querySelector("[data-captain-item]") !== null,
          );
          expect(tab, at).toMatchObject({ sent: [], open: null, all: false });
          // A row's own button was there to be pressed, and not the line.
          for (const { under } of [more, tab])
            expect(under, at).toMatch(/Change|BBP|cache|Ship|Dismiss/u);
        }
      await page.context().close();
    }, 120_000);

    // Ship 3 leaves the line with its list, so the tabs widen under the finger.
    test("the second tap on Updates stays there", async () => {
      const page = await openPage(844);
      // Narrow enough for them to be short of room in any font.
      await page.addStyleTag({ content: "body > div { width: 312px !important }" });
      const under: string[] = [];
      for (const across of [0.1, 0.3, 0.5, 0.9])
        for (const gap of [150, 450]) {
          await mount(page, { few: true, ready: true, tasks: 6, notes: 2 });
          await page.getByRole("button", { name: /^Ship 3/u }).waitFor();
          const came = await tapTwice(page, { target: "[role=tab]:last-child", across, gap }, () =>
            document.body.textContent!.includes("Told 0"),
          );
          const on = await page.locator("[role=tab][data-state=active]").textContent();
          expect([came.sent, on], `at ${across}, ${gap} ms`).toEqual([[], "Updates2"]);
          under.push(came.under);
        }
      expect(under).toContainEqual(expect.stringMatching(/^Running/u));
      await page.context().close();
    }, 120_000);

    // The list fills a short window with two rows or all, so the line keeps its place.
    test.each([400, 480])(
      "in a window %ipx high the second tap on Less leaves two",
      async (height) => {
        const page = await openPage(height);
        for (const gap of [150, 450]) {
          await mount(page);
          const target = "[data-captain-fold]";
          const came = await tapTwice(page, { target, gap }, () => !window.captain.state().all);
          expect(came, `${gap} ms`).toMatchObject({ sent: [], open: null, all: false });
          if (height === 400) expect(came.under).toMatch(/^More/u);
        }
        await page.context().close();
      },
    );

    describe("a row that folds hands the focus it has to the banner", () => {
      const focused = (page: Page) =>
        page.evaluate(() => document.activeElement?.getAttribute("data-testid") ?? "the page");
      const toggle = (key: string) => `[data-captain-item="${key}"] [data-captain-toggle]`;
      const gone = (page: Page, key: string) =>
        page.locator(`[data-captain-item="${key}"]`).waitFor({ state: "hidden" });

      test("as a change to ship arrives before it", async () => {
        const page = await openPage(844);
        await mount(page, { few: true, late: true });
        await page.locator(toggle("ask:a3")).focus();
        await page.evaluate(() => window.captain.arrive());
        await gone(page, "ask:a3");
        expect(await focused(page)).toBe("captain-needs-you");
        await page.context().close();
      });

      test("as Enter closes it", async () => {
        const page = await openPage(844);
        await mount(page, { few: true, late: true });
        await page.locator(toggle("ask:a3")).press("Enter");
        await page.evaluate(() => window.captain.arrive());
        await gone(page, "ask:a2");
        await page.locator(toggle("ask:a3")).press("Enter");
        await gone(page, "ask:a3");
        expect(await focused(page)).toBe("captain-needs-you");
        await page.context().close();
      });

      // Safari leaves focus where it was when a button is tapped.
      test.each(["closed", "open"])("as Less is tapped, %s", async (state) => {
        const page = await openPage(844);
        await mount(page);
        if (state === "open") await page.locator(toggle("ask:a4")).press("Enter");
        else await page.locator(toggle("ask:a4")).focus();
        await page.locator("[data-captain-fold]").evaluate((less: HTMLElement) => less.click());
        await gone(page, "ask:a4");
        expect(await focused(page)).toBe("captain-needs-you");
        await page.context().close();
      });
    });
  }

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
      for (const gap of [200, 450]) {
        // The row whose own button opens it.
        const target = '[data-captain-item="ask:a4"] [data-captain-opens]';
        const came = await doubleTap(page, { target, gap });
        expect(came, "the button of ask:a4").toMatchObject({ sent: [], open: "ask:a4" });
        under.push(came.under);
        // One whose button answers: the first tap does, and the second falls on nothing.
        await mount(page);
        const ship = '[aria-label="Ship BBP-3"]';
        await page.locator(ship).scrollIntoViewIfNeeded();
        await page.waitForTimeout(550);
        const sent = await tapTwice(
          page,
          { target: ship, gap },
          () => window.captain.state().sent.length > 0,
        );
        expect(sent, `Ship, ${gap} ms`).toMatchObject({ sent: ["resolveAsk"], open: null });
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
