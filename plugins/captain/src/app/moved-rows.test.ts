/**
 * A press on a row that has just come under the pointer, in Chromium: whatever moved the rows, it
 * was aimed at what stood there before, so nothing is answered.
 */
import type { Page } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vitest";
import { bannerPages, type BannerPages } from "../../test/browser-page.ts";

let pages: BannerPages;
beforeAll(async () => void (pages = await bannerPages()), 120_000);
afterAll(async () => void (await pages?.close()));

/** Longer than a press is held back. */
const SETTLED = 750;
type Point = { x: number; y: number };
type Scene = NonNullable<Parameters<typeof window.captain.mount>[0]>;

const button = (page: Page, name: string) => page.locator(`button[aria-label="${name}"]`);
const middleOf = async (page: Page, name: string): Promise<Point> => {
  const box = (await button(page, name).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};
/** What answers at a point: the name of the button there. */
const under = (page: Page, at: Point) =>
  page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.ariaLabel ?? null,
    at,
  );
const sent = (page: Page) => page.evaluate(() => window.captain.state().sent);
const toggle = (page: Page, key: string) =>
  page
    .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
    // A key's click, which leaves the pointer where it is.
    .evaluate((row: HTMLElement) => row.click());
const press = (page: Page, name: string) =>
  page
    .locator("[role=tab]", { hasText: name })
    .evaluate((tab) => void tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));

async function mount(page: Page, scene: Scene, ready: string) {
  await page.evaluate((o) => window.captain.mount(o), scene);
  await button(page, ready).waitFor();
  await page.waitForTimeout(SETTLED);
}

/** What moves the rows, and `from`: the button the press is aimed at. */
type Move = {
  scene?: Scene;
  from: string;
  before?: (page: Page) => Promise<unknown>;
  move: (page: Page) => Promise<unknown>;
  /** The press is on `from` itself, where it went to: what opened is under the old place. */
  follow?: boolean;
  /** What the pointer is on after it, where that is one thing at every size. */
  to?: RegExp;
};
const call =
  (name: Exclude<keyof typeof window.captain, "mount" | "refuse" | "state">) => (page: Page) =>
    page.evaluate((each) => window.captain[each](), name);
const composer = (height: number) => (page: Page) =>
  page.evaluate((px) => void (document.body.style.paddingBottom = `${px}px`), height);
const PLANS = { plans: true };

const MOVES: Record<string, Move> = {
  "a question that comes last": { from: "Approve BBP-1", move: call("arriveLast") },
  "a question that comes last, on changes": {
    scene: {},
    from: "Ship BBP-2",
    move: call("arriveLast"),
    to: /^Ship BBP-3$/u,
  },
  "the last question, as it goes": { from: "Approve BBP-2", move: call("leave") },
  "a read that fails": { from: "Approve BBP-1", move: call("unread") },
  "a read that works again": {
    from: "Approve BBP-3",
    before: async (page) => {
      await page.evaluate(() => window.captain.unread());
      await page.locator("[data-captain-read-problem]").waitFor();
    },
    move: call("unread"),
  },
  "a composer that grows": { from: "Approve BBP-1", move: composer(200) },
  "a composer that shrinks": {
    from: "Approve BBP-3",
    before: composer(200),
    move: composer(150),
  },
  "a row that opens": {
    from: "Approve BBP-1",
    move: (page) => toggle(page, "ask:a3"),
    follow: true,
  },
  "a row that closes": {
    from: "Approve BBP-1",
    before: (page) => toggle(page, "ask:a3"),
    move: (page) => toggle(page, "ask:a3"),
  },
};

/** What comes under the pointer by appearing, rather than by moving. */
const COMES: [string, Scene, (page: Page) => Promise<unknown>, string][] = [
  ["a change that comes first", { late: true }, call("arrive"), "Ship BBP-1"],
  ["Ship 2 ready, as a second change is", { late: true }, call("arrive"), "Ship 2"],
  ["a row in the place of another", { plans: true }, call("replace"), "Dismiss BBP-5"],
];

/** The windows each case runs in, at the same time: their widths, heights, and the banner's. */
const WINDOWS = [
  [1280, 900, 728],
  [390, 844, 358],
  [320, 844, 288],
] as const;
/** Runs one case in every window, each with a page of its own. */
const everywhere =
  (
    run: (page: Page, at: string) => Promise<void>,
    windows: readonly (typeof WINDOWS)[number][] = WINDOWS,
  ) =>
  async () => {
    await Promise.all(
      windows.map(async ([width, height, banner]) => {
        const phone = width < 768;
        const page = await pages.open(banner, {
          viewport: { width, height },
          hasTouch: phone,
          isMobile: phone,
        });
        await run(page, `${width} px`);
        await page.context().close();
      }),
    );
  };

/** Presses at a point at once, which does nothing, then long after, which answers. */
async function dropped(page: Page, { x, y }: Point, what: string) {
  const before = await sent(page);
  await page.mouse.click(x, y);
  // A list that slides is still for a moment more.
  await page.waitForTimeout(SETTLED + 150);
  expect(await sent(page), `${what}, on ${await under(page, { x, y })}`).toEqual(before);
  if (!/^(?:Approve|Ship|Dismiss)/u.test((await under(page, { x, y })) ?? "")) return;
  await page.mouse.click(x, y);
  await page.waitForTimeout(50);
  expect((await sent(page)).length, `${what}, later`).toBe(before.length + 1);
}

test.each(Object.entries(MOVES))(
  "%s",
  async (what, { scene = PLANS, from, before, move, to, follow }) => {
    await everywhere(async (page, size) => {
      await mount(page, scene, from);
      await before?.(page);
      await page.waitForTimeout(SETTLED);
      const at = await middleOf(page, from);
      const old = await button(page, from).evaluate((el) => el.getBoundingClientRect().bottom);
      await move(page);
      await page.waitForFunction(
        ([name, bottom]) =>
          document.querySelector(`button[aria-label="${name}"]`)?.getBoundingClientRect().bottom !==
          bottom,
        [from, old] as const,
      );
      if (to) expect(await under(page, at), size).toMatch(to);
      await dropped(page, follow ? await middleOf(page, from) : at, `${what}, ${size}`);
    })();
  },
);

test.each(COMES)("%s", async (what, scene, come, name) => {
  await everywhere(
    async (page, size) => {
      await mount(page, scene, scene.plans ? "Approve BBP-2" : "Ship BBP-2");
      await come(page);
      const target =
        name === "Ship 2" ? page.getByRole("button", { name: /^Ship 2/u }) : button(page, name);
      const box = (await target.boundingBox())!;
      const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      await dropped(page, at, `${what}, ${size}`);
    },
    // A narrow row has no X.
    name.startsWith("Dismiss") ? WINDOWS.slice(0, 1) : WINDOWS,
  )();
});

test(
  "Dismiss, on rows that moved",
  everywhere(
    async (page) => {
      await mount(page, PLANS, "Dismiss BBP-1");
      const at = await middleOf(page, "Dismiss BBP-1");
      await page.evaluate(() => window.captain.arriveLast());
      await page.locator('[data-captain-item="ask:a5"]').waitFor();
      await dropped(page, at, "Dismiss");
    },
    WINDOWS.slice(0, 1),
  ),
);

test(
  "an answer that is refused, and its reason going again",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-2");
    await page.evaluate(() => window.captain.refuse());
    const at = await middleOf(page, "Approve BBP-2");
    const alert = page.locator("[role=alert]");
    await page.mouse.click(at.x, at.y);
    await alert.waitFor();
    // Not pressed again later: that would be refused too, and its reason stay for longer.
    await page.mouse.click(at.x, at.y);
    await page.waitForTimeout(50);
    expect(await sent(page), size).toEqual(["resolveAsk"]);
    await alert.waitFor({ state: "detached" });
    await dropped(page, at, `the reason went, ${size}`);
  }),
  40_000,
);

test(
  "Needs you, come forward by itself, and Ship 3 ready, moved down",
  everywhere(async (page, size) => {
    await mount(page, { ready: true, tasks: 6 }, "Ship BBP-1");
    await press(page, "Running");
    await page.locator("[data-captain-item]").first().waitFor({ state: "detached" });
    await page.waitForTimeout(SETTLED);
    await page.evaluate(() => window.captain.finish());
    await button(page, "Ship BBP-1").waitFor();
    await dropped(page, await middleOf(page, "Ship BBP-1"), `a row that came, ${size}`);
    await mount(page, { ready: true }, "Ship BBP-1");
    await page.evaluate(() => window.captain.leave());
    await page.locator('[data-captain-item="ask:a5"]').waitFor({ state: "detached" });
    const box = (await page.getByRole("button", { name: /^Ship 3/u }).boundingBox())!;
    const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    await dropped(page, middle, `Ship 3, ${size}`);
  }),
);

test(
  "a row that stood still, and a key at any time, answer at once",
  everywhere(async (page) => {
    await mount(page, PLANS, "Approve BBP-2");
    const at = await middleOf(page, "Approve BBP-2");
    await page.mouse.click(at.x, at.y);
    await page.waitForFunction(() => window.captain.state().sent.length === 1);
    await mount(page, PLANS, "Approve BBP-3");
    await button(page, "Approve BBP-3").focus();
    await page.evaluate(() => window.captain.arriveLast());
    await page.locator('[data-captain-item="ask:a5"]').waitFor({ state: "attached" });
    await page.keyboard.press("Space");
    await page.waitForFunction(() => window.captain.state().sent.length === 1);
  }),
);

/** Shorter than a press is held back. */
const SOON = 250;
test(
  "answers in a row the user just opened, and one step after another, count at once",
  everywhere(async (page, size) => {
    // Short enough that the list scrolls, so what grows moves what is under it.
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
    const click = (selector: string) => page.locator(selector).first().click();
    // At its start, as a second press at one place is dropped for a double tap.
    const open = (key: string) =>
      page
        .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
        .first()
        .click({ position: { x: 8, y: 8 } });
    for (const [key, answer] of [
      ["ask:a3", "Hold"],
      ["ask:a1", "Approve"],
    ] as const) {
      await mount(page, { plans: true, steps: true }, "Approve BBP-1");
      await open(key);
      await page.waitForTimeout(SOON);
      await click(`[data-captain-item="${key}"] [data-captain-answer]:has-text("${answer}")`);
      await page.waitForTimeout(50);
      expect(await sent(page), `${key}, ${size}`).toEqual(["resolveAsk"]);
    }
    await mount(page, { plans: true, steps: true }, "Approve BBP-1");
    await open("ask:a6");
    for (const step of ["One", "Two", "Three", "Finish"]) {
      await page.waitForTimeout(SOON);
      await click(`[data-captain-item="ask:a6"] [data-captain-answer]:has-text("${step}")`);
    }
    await page.waitForTimeout(50);
    expect(await sent(page), `steps, ${size}`).toEqual([
      "moveSteps",
      "moveSteps",
      "moveSteps",
      "finishSteps",
    ]);
  }),
);

test(
  "More and Less on a phone",
  everywhere(async (page, size) => {
    for (const few of [true, false]) {
      await mount(page, { plans: true, few }, "Approve BBP-1");
      const at = await middleOf(page, "Approve BBP-1");
      await page.locator("[data-captain-fold]").evaluate((each: HTMLElement) => each.click());
      await page.waitForTimeout(100);
      await dropped(page, at, `${few ? "More" : "Less"}, ${size}`);
    }
  }, WINDOWS.slice(1)),
);
