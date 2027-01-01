/**
 * A press on a button that has just come under the pointer, in Chromium: whatever moved it, the
 * press was aimed at what stood there before, so nothing is answered. The page's clock stands still but
 * for `pass`, so it makes no difference how fast the test talks to the browser.
 */
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import {
  bannerPages,
  drawBanner,
  pass,
  until,
  type BannerPages,
  type Scene,
} from "../../test/browser-page.ts";
import { SETTLE_MS } from "./loading.tsx";

declare global {
  interface Window {
    /** Ends a count of the frames and timers the page asks for. */
    counted: () => { frames: number; timers: number };
    /** Tells what a page's `IntersectionObserver` has kept back. */
    tell: () => void;
    /** What `countLooks` has counted. */
    looks: { reads: number; timers: number };
  }
}

let pages: BannerPages;
const pool = new Map<string, Page>();
beforeAll(async () => void (pages = await bannerPages()), 120_000);
afterAll(async () => {
  pool.clear();
  await pages?.close();
});

type Point = { x: number; y: number };

const button = (page: Page, name: string) => page.locator(`button[aria-label="${name}"]`);
/** Ship N ready: the one button that answers outside the rows. */
const SHIP_READY = "[data-captain-answer]:not([data-captain-item] *)";
const shipReady = (page: Page) => page.locator(SHIP_READY);
const middleOf = async (target: ReturnType<typeof button>): Promise<Point> => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
/** What answers at a point: the name of the button there. */
const under = (page: Page, at: Point) =>
  page.evaluate(({ x, y }) => {
    const there = document.elementFromPoint(x, y)?.closest("button");
    return there?.ariaLabel ?? there?.textContent ?? "nothing";
  }, at);
const sent = (page: Page) => page.evaluate(() => window.captain.state().sent);
const toggle = (page: Page, key: string) =>
  page
    .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
    // A key's click, which leaves the pointer where it is.
    .evaluate((row: HTMLElement) => row.click());
/** Whether a row shows, or a button by its name. */
const shows = (page: Page, selector: string, wanted = true) =>
  until(
    page,
    ([each, there]) => {
      const node = document.querySelector(each);
      return (node !== null && node.getBoundingClientRect().width > 0) === there;
    },
    [selector, wanted] as const,
    `${selector} ${wanted ? "shown" : "gone"}`,
  );
const named = (name: string) => `button[aria-label="${name}"]`;

/** Draws the banner; `ready` is what shows once it has read all it needs. */
async function draw(page: Page, scene: Scene, ready: string) {
  await drawBanner(page, scene);
  await shows(page, ready);
}
/** Draws it, and leaves it long enough for every press to count. */
async function mount(page: Page, scene: Scene, ready: string) {
  await draw(page, scene, named(ready));
  await pass(page, 1000);
}

/** The windows each case runs in: desktop (mouse) and standard phone (touch). */
const WINDOWS = [
  [1280, 900, 728],
  [390, 844, 358],
] as const;

async function getPage(
  width: number,
  height: number,
  banner: number,
  fresh: boolean,
): Promise<Page> {
  const phone = width < 768;
  if (fresh) {
    return pages.open(banner, {
      viewport: { width, height },
      hasTouch: phone,
      isMobile: phone,
    });
  }
  const key = `${phone ? "phone" : "desktop"}:${banner}`;
  let page = pool.get(key);
  if (!page) {
    page = await pages.open(banner, {
      viewport: { width, height },
      hasTouch: phone,
      isMobile: phone,
    });
    pool.set(key, page);
  } else {
    await page.evaluate(() => {
      window.captain.close();
      document.body.style.paddingBottom = "150px";
      document.body.style.display = "flex";
      document.body.style.contentVisibility = "";
      window.captain.refuse(false);
    });
    await page.setViewportSize({ width, height });
  }
  return page;
}

/** Runs one case in every window; reuses pooled pages unless `fresh` is set for monkey-patched globals. */
const everywhere =
  (
    run: (page: Page, at: string) => Promise<void>,
    windows: readonly (readonly [number, number, number])[] = WINDOWS,
    fresh = false,
  ) =>
  async () => {
    for (const [width, height, banner] of windows) {
      const page = await getPage(width, height, banner, fresh);
      try {
        await run(page, `${width} px`);
      } finally {
        if (fresh) await page.context().close();
      }
    }
  };

/** One press counts, on a button that answers. */
async function counts(page: Page, at: Point, what: string) {
  const before = await sent(page);
  expect(await under(page, at), what).toMatch(/^(?:Approve|Ship|Dismiss)/u);
  await page.mouse.click(at.x, at.y);
  await pass(page, 20);
  expect((await sent(page)).length, what).toBe(before.length + 1);
}
/** A press at a point does nothing, and the same press half a second later answers. */
async function dropped(page: Page, at: Point, what: string) {
  const before = await sent(page);
  expect(await under(page, at), `${what}, what is there`).toMatch(/^(?:Approve|Ship|Dismiss)/u);
  await page.mouse.click(at.x, at.y);
  await pass(page, SETTLE_MS);
  expect(await sent(page), `${what}, on ${await under(page, at)}`).toEqual(before);
  await counts(page, at, `${what}, later`);
}

const call =
  (name: Exclude<keyof typeof window.captain, "mount" | "refuse" | "state">) => (page: Page) =>
    page.evaluate((each) => window.captain[each](), name);
const PLANS = { plans: true };

/** What comes under the pointer by appearing, rather than by moving. */
const COMES: [string, Scene, (page: Page) => Promise<unknown>, string][] = [
  ["a change that comes first", { late: true }, call("arrive"), named("Ship BBP-1")],
  ["Ship 2 ready, as a second change is", { late: true }, call("arrive"), SHIP_READY],
  ["a row in the place of another", PLANS, call("replace"), named("Dismiss BBP-5")],
];
test.each(COMES)("%s", async (what, scene, come, target) => {
  await everywhere(
    async (page, size) => {
      await mount(page, scene, scene.plans ? "Approve BBP-2" : "Ship BBP-2");
      await come(page);
      await shows(page, target);
      await dropped(page, await middleOf(page.locator(target)), `${what}, ${size}`);
    },
    // A narrow row has no X.
    target.includes("Dismiss") ? WINDOWS.slice(0, 1) : WINDOWS,
  )();
});

test(
  "Ship 2 ready, gone and back in its place",
  everywhere(async (page, size) => {
    await mount(page, {}, "Ship BBP-1");
    const at = await middleOf(shipReady(page));
    await page.evaluate(() => window.captain.fail());
    await shows(page, SHIP_READY, false);
    await page.evaluate(() => window.captain.fail());
    await shows(page, SHIP_READY);
    expect(await middleOf(shipReady(page)), size).toEqual(at);
    await dropped(page, at, size);
  }),
);

/** A finger taps Cancel of an open question's box twice, at each of some places and paces. */
async function tapCancelTwice(scene: Scene, from: string, open: (page: Page) => Promise<unknown>) {
  const came: string[] = [];
  await Promise.all(
    [320, 390].map(async (width) => {
      const page = await pages.open(width - 32, {
        viewport: { width, height: 844 },
        hasTouch: true,
        isMobile: true,
      });
      try {
        for (const across of [0.1, 0.9])
          for (const gap of [150, 480]) {
            const what = `${width} px, at ${across}, ${gap} ms`;
            await draw(page, scene, from);
            await pass(page, 1000);
            await open(page);
            await pass(page, 1000);
            await page.locator('button:has-text("Request changes")').tap();
            await pass(page, 1000);
            const cancel = page.locator('button:has-text("Cancel")');
            await cancel.scrollIntoViewIfNeeded();
            const box = (await cancel.boundingBox())!;
            const at = { x: box.x + box.width * across, y: box.y + box.height / 2 };
            expect(await under(page, at), what).toBe("Cancel");
            await page.touchscreen.tap(at.x, at.y);
            await pass(page, gap);
            const there = await under(page, at);
            came.push(`${width} ${there}`);
            await page.touchscreen.tap(at.x, at.y);
            await pass(page, SETTLE_MS);
            expect(await sent(page), `${what}, on ${there}`).toEqual([]);
            expect(await cancel.count(), what).toBe(0);
            // The answer there still takes the next tap.
            if (gap < 480 || !/^(?:Ship|Approve|Hold|Dismiss)/u.test(there)) continue;
            await page.touchscreen.tap(at.x, at.y);
            await pass(page, 20);
            expect(await sent(page), `${what}, later`).toHaveLength(1);
          }
      } finally {
        await page.context().close();
      }
    }),
  );
  return came;
}
test.each([
  ["", {}],
  [" before its review is in", { unreviewed: true }],
])(
  "a double tap on Cancel of a change's box, where Ship comes back, ships nothing%s",
  async (_, scene) => {
    const came = await tapCancelTwice(scene, named("Ship BBP-1"), (page) => toggle(page, "ask:a1"));
    for (const width of [320, 390])
      expect(came).toContainEqual(expect.stringMatching(new RegExp(`^${width} Ship`, "u")));
  },
  120_000,
);
