/**
 * Guided steps in Chromium, whose buttons stay in view while the steps scroll under them: they may
 * not cover what has the focus, also as a phone's keyboard takes a part of the window.
 */
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  bannerPages,
  drawBanner,
  nextFrame,
  pass,
  until,
  type BannerPages,
} from "../../test/browser-page.ts";

let pages: BannerPages;
const pool = new Map<string, Page>();
beforeAll(async () => void (pages = await bannerPages()), 120_000);
afterAll(async () => {
  pool.clear();
  await pages?.close();
});

const FIELD = "[data-captain-secret-step] input";

/** Opens the steps at the one that asks for a secret, reusing one context per width/pointer regime. */
async function openSteps(width: number, height = 844): Promise<Page> {
  const phone = width < 500;
  const key = `${phone ? "phone" : "desktop"}:${width}`;
  let page = pool.get(key);
  if (!page) {
    page = await pages.open(phone ? width - 32 : 728, {
      viewport: { width, height },
      hasTouch: phone,
      isMobile: phone,
    });
    pool.set(key, page);
  } else {
    await page.setViewportSize({ width, height });
  }
  await drawBanner(page, { steps: "secret" });
  await page
    .locator('[data-captain-item="ask:a6"] [data-captain-toggle]')
    .evaluate((toggle: HTMLElement) => toggle.click());
  await until(page, (field) => document.querySelector(field) !== null, FIELD, "the field");
  await pass(page, 1000);
  return page;
}

/** What has the focus, and how much of it is out of the list's view or under the buttons. */
const covered = (page: Page) =>
  page.evaluate(() => {
    const has = document.activeElement!;
    const box = has.getBoundingClientRect();
    const view = document.querySelector("[data-captain-body]")!.getBoundingClientRect();
    const row = document.querySelector("[data-captain-step-nav]")!.parentElement!;
    const end = row.contains(has)
      ? view.bottom
      : Math.min(view.bottom, row.getBoundingClientRect().top);
    return {
      steps: has.closest("[data-captain-steps]") !== null,
      name: `${has.tagName} ${has.getAttribute("aria-label") ?? has.textContent}`,
      by: Math.round(Math.max(0, view.top - box.top, box.bottom - end)),
    };
  });
/** The page's next two frames: what a new size leads to is done by then. */
const drawn = async (page: Page) => {
  await nextFrame(page);
  await nextFrame(page);
};

// Above 544px the buttons pin over the steps; 500px is low enough for them to stand still under them.
const SIZES: readonly (readonly [number, number])[] = [
  [390, 640],
  [390, 500],
  [320, 600],
  [320, 500],
];

test.each(SIZES)(
  "a secret's field stays clear as the keyboard leaves %i × %i, and while it is typed in",
  async (width, height) => {
    const page = await openSteps(width);
    for (const block of ["start", "end"] as const) {
      const at = `${block}`;
      await page.setViewportSize({ width, height: 844 });
      await page.locator(FIELD).evaluate((field, to) => field.scrollIntoView({ block: to }), block);
      await page.locator(FIELD).tap();
      expect(await covered(page), at).toMatchObject({ name: "INPUT DEPLOY_KEY", by: 0 });
      await page.setViewportSize({ width, height });
      await drawn(page);
      expect(await covered(page), `${at}, the keyboard is up`).toMatchObject({ by: 0 });
      // Scrolled out of sight by the user, what they type is seen again.
      await page.locator("[data-captain-body]").evaluate((list) => void (list.scrollTop = 0));
      await page.keyboard.type("key");
      await drawn(page);
      expect(await covered(page), `${at}, typed in`).toMatchObject({
        name: "INPUT DEPLOY_KEY",
        by: 0,
      });
      await page.locator(FIELD).evaluate((field: HTMLElement) => field.blur());
    }
  },
  60_000,
);

test.each([...SIZES, [1280, 900] as const, [1280, 600] as const])(
  "Tab leads to nothing that is covered, at %i × %i",
  async (width, height) => {
    const page = await openSteps(width, height);
    // Then also over the row as tall as word of a refusal makes it.
    for (const refused of [false, true]) {
      if (refused) {
        await page.evaluate(() => window.captain.refuse(true));
        await page
          .locator("[data-captain-steps] ol button")
          .first()
          .evaluate((step: HTMLElement) => step.click());
        await until(
          page,
          () => document.body.textContent!.includes("at another step"),
          null,
          "the refusal",
        );
      }
      await drawn(page);
      await page.locator('[data-captain-item="ask:a6"] [data-captain-toggle]').focus();
      const seen = new Set<string>();
      for (const key of ["Tab", "Shift+Tab"])
        for (let press = 0; press < 9; press++) {
          await page.keyboard.press(key);
          const now = await covered(page);
          if (!now.steps) continue;
          seen.add(now.name);
          expect(now, `${key}, ${refused}`).toMatchObject({ by: 0 });
        }
      expect([...seen].join()).toMatch(/Step One.*INPUT DEPLOY_KEY.*Dismiss/su);
    }
    await page.evaluate(() => window.captain.refuse(false));
  },
  60_000,
);

test("the list is as before once the steps are closed", async () => {
  const page = await openSteps(390);
  const padding = () =>
    page
      .locator("[data-captain-body]")
      .evaluate((list: HTMLElement) => list.style.scrollPaddingBottom);
  await drawn(page);
  expect(parseFloat(await padding())).toBeGreaterThan(44);
  await page
    .locator('[data-captain-item="ask:a6"] [data-captain-toggle]')
    .evaluate((toggle: HTMLElement) => toggle.click());
  await until(page, (field) => document.querySelector(field) === null, FIELD, "closed");
  expect(await padding()).toBe("");
});
