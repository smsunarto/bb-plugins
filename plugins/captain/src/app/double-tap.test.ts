import { setTimeout as sleep } from "node:timers/promises";
/**
 * Double taps on the banner's rows, in Chromium with a finger. Opening or closing a row slides the
 * list, so what is under the finger for the second tap is known only where there is layout.
 */
import type { CDPSession, Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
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
    /** How many answers were sent before the first tap. */
    before: number;
  }
}

let pages: BannerPages;
beforeAll(async () => void (pages = await bannerPages()), 120_000);
afterAll(async () => void (await pages?.close()));

/**
 * `low`: a window where the list scrolls, open or closed, so its rows keep their place at the top.
 * `end`: how far along a closed row is beside its Ship, and over the end of an open title, where
 * Dismiss once was. `gone`: over the Dismiss of the last row, a question, as it opens upward.
 */
describe.each([
  { width: 360, low: 380, end: 0.68, gone: 0.6 },
  { width: 728, low: 400, end: 0.929, gone: 0.31 },
])("in a banner $width px wide", ({ width, low }) => {
  const sessions = new WeakMap<Page, CDPSession>();
  const lastTaps = new WeakMap<Page, number>();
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
    // Start touch timestamps in the past per fresh page so consecutive taps need no real sleep.
    lastTaps.set(page, Date.now() / 1000 - 120);
    return page;
  }

  type Tap = { target: string; across?: number; down?: number; gap: number };
  /** Two taps `gap` ms apart at one place, the second once the first has `done` something. */
  async function tapTwice(
    page: Page,
    { target, across = 0.5, down = 0.5, gap }: Tap,
    done: () => boolean,
  ) {
    const box = (await page.locator(target).boundingBox())!;
    const point = { x: box.x + box.width * across, y: box.y + box.height * down };
    let cdp = sessions.get(page);
    if (!cdp) {
      cdp = await page.context().newCDPSession(page);
      sessions.set(page, cdp);
    }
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
    const start = (lastTaps.get(page) ?? Date.now() / 1000 - 120) + 0.7;
    const nextLast = start + gap / 1000;
    lastTaps.set(page, nextLast);
    const waitMs = nextLast * 1000 - Date.now();
    if (waitMs > 0) await sleep(waitMs);
    await tap(start);
    await page.waitForFunction((clicks) => window.clicks === clicks, before + 1, { polling: 10 });
    await until(page, done, null, "what the first tap does");
    await pass(page, gap - ((await clock()) - first));
    const under = await page.evaluate(({ x, y }) => {
      const button = document.elementFromPoint(x, y)?.closest("button");
      return button?.ariaLabel || button?.textContent || "";
    }, point);
    await tap(start + gap / 1000);
    // A tap the page has not seen yet proves nothing.
    await page.waitForFunction((clicks) => window.clicks === clicks, before + 2, { polling: 10 });
    await pass(page, 50);
    return { under, ...(await page.evaluate(() => window.captain.state())) };
  }

  /** A fresh banner with its changes checked, and past the slide that showed all rows. */
  async function mount(page: Page, scene?: Scene) {
    await drawBanner(page, scene);
    const ship = () => document.querySelector('[aria-label="Ship BBP-2"]:enabled') !== null;
    await until(page, ship, null, "Ship BBP-2");
    await pass(page, 1000);
  }

  test("two taps on an open row's Dismiss take one item off, and answer nothing", async () => {
    const under: string[] = [];
    for (const height of [844, low]) {
      const page = await openPage(height);
      for (const key of ["ask:a1", "ask:a4"]) {
        await mount(page);
        await page
          .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
          .evaluate((toggle: HTMLElement) => toggle.click());
        const target = `[data-captain-item="${key}"] [data-captain-dismiss]`;
        await page.locator(target).scrollIntoViewIfNeeded();
        await pass(page, 1000);
        const came = await tapTwice(
          page,
          { target, gap: 450 },
          () => window.captain.state().sent.length > 0,
        );
        expect(came.sent, `${key}, 450 ms, ${height}`).toEqual(["dismiss"]);
        under.push(came.under);
      }
      await page.context().close();
    }
    // Another item was there by then: on a phone with its own answer, and else with its title.
    const next = width < 500 ? /^(?:Ship|Redis|Request changes|Dismiss).*BBP-\d$/u : /BBP-\d/u;
    expect(under).toContainEqual(expect.stringMatching(next));
  }, 120_000);

  // A phone's list has more room once a row is open, so its answers are there in a taller window.
});
