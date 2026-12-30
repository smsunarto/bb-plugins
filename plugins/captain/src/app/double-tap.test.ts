/**
 * Double taps on the banner's rows, in Chromium with a finger. Opening or closing a row slides the
 * list, so what is under the finger for the second tap is known only where there is layout.
 */
import type { Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  bannerPages,
  drawBanner,
  pass,
  until,
  type BannerPages,
  type Scene,
} from "../../test/browser-page.ts";

declare global {
  interface Window {
    /** How many clicks the page has seen. */
    clicks: number;
  }
}

let pages: BannerPages;
beforeAll(async () => void (pages = await bannerPages()), 120_000);
afterAll(async () => void (await pages?.close()));

const ROWS = ["ask:a1", "ask:a2", "ask:a3", "ask:a4"];

/**
 * `low`: a window where the list scrolls, open or closed, so its rows keep their place at the top.
 * `end`: how far along a closed row is beside its Ship, and over the end of an open title, where
 * Dismiss once was. `gone`: over the Dismiss of the last row, a question, as it opens upward.
 */
describe.each([
  { width: 360, low: 380, end: 0.68, gone: 0.6 },
  { width: 512, low: 384, end: 0.898, gone: 0.39 },
  { width: 728, low: 400, end: 0.929, gone: 0.31 },
])("in a banner $width px wide", ({ width, low, end, gone }) => {
  async function openPage(height: number): Promise<Page> {
    const page = await pages.open(width, {
      viewport: { width: width < 500 ? 392 : 1024, height },
      hasTouch: true,
      isMobile: true,
    });
    await page.evaluate(() => {
      window.clicks = 0;
      window.addEventListener("click", () => window.clicks++, true);
    });
    return page;
  }

  let lastTap = 0;
  type Tap = { target: string; across?: number; gap: number };
  /** Two taps `gap` ms apart at one place, the second once the first has `done` something. */
  async function tapTwice(page: Page, { target, across = 0.5, gap }: Tap, done: () => boolean) {
    const box = (await page.locator(target).boundingBox())!;
    const point = { x: box.x + box.width * across, y: box.y + box.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    // The browser tells a double tap by the times the taps carry, and the page by its own clock.
    const tap = async (timestamp: number) => {
      const touch = (type: "touchStart" | "touchEnd", touchPoints: (typeof point)[]) =>
        cdp.send("Input.dispatchTouchEvent", { type, touchPoints, timestamp });
      await touch("touchStart", [point]);
      await touch("touchEnd", []);
    };
    const clock = () => page.evaluate(() => performance.now());
    const [before, first] = [await page.evaluate(() => window.clicks), await clock()];
    // Dated back by the gap, and long enough after the last two to be no third tap of theirs.
    const start = Math.max(Date.now() / 1000 - 1, lastTap + 0.7);
    lastTap = start + gap / 1000;
    await Bun.sleep(Math.max(0, lastTap * 1000 - Date.now()));
    await tap(start);
    await page.waitForFunction((clicks) => window.clicks === clicks, before + 1, { polling: 10 });
    await until(page, done, null, "what the first tap does");
    await pass(page, gap - ((await clock()) - first));
    const under = await page.evaluate(({ x, y }) => {
      const button = document.elementFromPoint(x, y)?.closest("button");
      return button?.ariaLabel || button?.textContent || "";
    }, point);
    await tap(start + gap / 1000);
    // A tap the page has not seen yet proves nothing, and detaching would call it off.
    await page.waitForFunction((clicks) => window.clicks === clicks, before + 2, { polling: 10 });
    await pass(page, 50);
    await cdp.detach();
    return { under, ...(await page.evaluate(() => window.captain.state())) };
  }

  /** Shows a list with no tap to follow: Radix's tabs listen for the press. */
  const press = (page: Page, name: string) =>
    page
      .locator("[role=tab]", { hasText: name })
      .evaluate((tab) => void tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));

  /** A fresh banner with its changes checked, and past the slide that showed all rows. */
  async function mount(page: Page, scene?: Scene) {
    await drawBanner(page, scene);
    const ship = () => document.querySelector('[aria-label="Ship BBP-2"]:enabled') !== null;
    await until(page, ship, null, "Ship BBP-2");
    await pass(page, 1000);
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
          await until(page, () => /Ship 3/u.test(document.body.textContent!), null, "Ship 3");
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
        until(
          page,
          (each) => {
            const row = document.querySelector(`[data-captain-item="${each}"]`);
            return row === null || row.getBoundingClientRect().height === 0;
          },
          key,
          `${key} folded`,
        );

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

  test("the second tap on what has become Dismiss leaves the item", async () => {
    const page = await openPage(844);
    for (const gap of [150, 450]) {
      const target = '[data-captain-item="ask:a4"]';
      const came = await doubleTap(page, { target, across: gone, gap });
      expect(came, `${gap} ms`).toMatchObject({ sent: [], open: "ask:a4" });
      expect(came.under, `${gap} ms`).toBe("Dismiss BBP-4");
    }
    await page.context().close();
  }, 60_000);

  test("two taps on an open row's Dismiss take one item off, and answer nothing", async () => {
    const under: string[] = [];
    for (const height of [844, low]) {
      const page = await openPage(height);
      for (const key of ["ask:a1", "ask:a2", "ask:a4"])
        for (const gap of [150, 450]) {
          await mount(page);
          await page
            .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
            .evaluate((toggle: HTMLElement) => toggle.click());
          const target = `[data-captain-item="${key}"] [data-captain-dismiss]`;
          await page.locator(target).scrollIntoViewIfNeeded();
          await pass(page, 1000);
          const came = await tapTwice(
            page,
            { target, gap },
            () => window.captain.state().sent.length > 0,
          );
          expect(came.sent, `${key}, ${gap} ms, ${height}`).toEqual(["dismiss"]);
          under.push(came.under);
        }
      await page.context().close();
    }
    // Another item was there by then: on a phone with its own answer, and else with its title.
    const next = width < 500 ? /^(?:Ship|Redis|Request changes|Dismiss).*BBP-\d$/u : /BBP-\d/u;
    expect(under).toContainEqual(expect.stringMatching(next));
  }, 120_000);

  test("two taps where an open title had its Dismiss only close the row", async () => {
    for (const height of [844, low]) {
      const page = await openPage(height);
      for (const gap of [150, 450]) {
        const target = '[data-captain-item="ask:a1"] [data-captain-toggle]';
        const came = await doubleTap(page, { target, across: end, gap, open: "ask:a1" });
        expect(came, `${gap} ms, ${height}`).toMatchObject({ sent: [], open: null });
      }
      await page.context().close();
    }
  }, 60_000);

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
            await until(page, (open) => window.captain.state().open === open, key, "it opens");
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
        await pass(page, 1000);
        const sent = await tapTwice(
          page,
          { target: ship, gap },
          () => window.captain.state().sent.length > 0,
        );
        expect(sent, `Ship, ${gap} ms`).toMatchObject({ sent: ["shipReady"], open: null });
      }
      // Each was there to be pressed.
      const names = [
        ...(height === low && width < 512 ? [/^Ship BBP-1$/u] : []),
        ...(height === answers ? [/^(?:Request changes|Redis)/u] : []),
      ];
      for (const name of names) expect(under).toContainEqual(expect.stringMatching(name));
      await page.context().close();
    },
    120_000,
  );
});
