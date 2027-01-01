import { setTimeout as sleep } from "node:timers/promises";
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
  nextFrame,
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
const pick = (page: Page, name: string) =>
  page
    .locator("[role=tab]", { hasText: name })
    .evaluate((tab) => void tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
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

/** What moves the rows, and `from`: the button the press is aimed at. */
type Move = {
  scene?: Scene;
  from: string;
  before?: (page: Page) => Promise<unknown>;
  move: (page: Page) => Promise<unknown>;
  /** The press is on `from` itself, where it went to: under the old place is no answer. */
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
  "a composer that grows": { from: "Approve BBP-1", move: composer(200) },
  "a row that opens": {
    from: "Approve BBP-1",
    move: (page) => toggle(page, "ask:a3"),
    follow: true,
  },
};

test.each(Object.entries(MOVES))(
  "%s",
  async (what, { scene = PLANS, from, before, move, to, follow }) => {
    await everywhere(async (page, size) => {
      await mount(page, scene, from);
      await before?.(page);
      await pass(page, 1000);
      const at = await middleOf(button(page, from));
      const bottom = await button(page, from).evaluate((el) => el.getBoundingClientRect().bottom);
      await move(page);
      await until(
        page,
        ([name, old]) =>
          document.querySelector(`button[aria-label="${name}"]`)?.getBoundingClientRect().bottom !==
          old,
        [from, bottom] as const,
        "the move",
      );
      if (to) expect(await under(page, at), size).toMatch(to);
      await dropped(page, follow ? await middleOf(button(page, from)) : at, `${what}, ${size}`);
    })();
  },
);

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

/** Draws a banner with no items in bb's card, which goes while the tasks are still being read. */
async function drawEmpty(page: Page, reading: boolean) {
  await drawBanner(page, { ...PLANS, card: true, reading, empty: true, few: true });
  await until(
    page,
    (gone) => {
      const card = document.querySelector("section:has(> [data-captain-empty])");
      return card !== null && (getComputedStyle(card).display === "none") === gone;
    },
    reading,
    "the empty banner",
  );
}
test.each([
  ["", false],
  [" and still reads the tasks", true],
])(
  "the first question, in a banner that had nothing%s",
  async (_, reading) => {
    await everywhere(async (page, size) => {
      await drawEmpty(page, reading);
      await pass(page, 5000);
      await page.evaluate(() => window.captain.arrive());
      await shows(page, "[data-captain-item]");
      const answer = page.locator('[data-captain-answer]:has-text("Approve")').first();
      await dropped(page, await middleOf(answer), size);
    })();
  },
  60_000,
);

test(
  "before the browser tells whether the pane shows: what was drawn counts, what comes is held",
  everywhere(
    async (page, size) => {
      await page.evaluate(() => {
        const kept: (() => void)[] = [];
        const Own = window.IntersectionObserver;
        window.IntersectionObserver = class extends Own {
          constructor(tell: IntersectionObserverCallback) {
            super((entries, observer) => {
              // `nextFrame` still hears of its frame.
              if (entries[0]!.target === document.documentElement) tell(entries, observer);
              else kept.push(() => tell(entries, observer));
            });
          }
        };
        window.tell = () => kept.splice(0).forEach((each) => each());
      });
      await drawBanner(page, { ...PLANS, card: true, few: true });
      await shows(page, named("Approve BBP-1"));
      await counts(page, await middleOf(button(page, "Approve BBP-1")), `drawn, ${size}`);

      await drawEmpty(page, true);
      await pass(page, 1000);
      await page.evaluate(() => window.captain.arrive());
      await shows(page, "[data-captain-item]");
      const at = await middleOf(page.locator('[data-captain-answer]:has-text("Approve")').first());
      await page.mouse.click(at.x, at.y);
      await pass(page, 20);
      expect(await sent(page), size).toEqual([]);
      await page.evaluate(() => window.tell());
      await pass(page, SETTLE_MS);
      await counts(page, at, `told, ${size}`);
    },
    WINDOWS,
    true,
  ),
);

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

test(
  "Request changes of an open change, which opens its box only once it stands still",
  everywhere(async (page, size) => {
    await mount(page, {}, "Ship BBP-1");
    await toggle(page, "ask:a1");
    const changes = page.locator('button:has-text("Request changes")');
    await changes.waitFor();
    await pass(page, 1000);
    const from = await middleOf(changes);
    await composer(60)(page);
    const at = await middleOf(changes);
    expect(at, size).not.toEqual(from);
    expect(await under(page, at), size).toBe("Request changes");
    const boxes = page.locator("[data-captain-item] textarea");
    await page.mouse.click(at.x, at.y);
    await pass(page, SETTLE_MS);
    expect(await boxes.count(), `at once, ${size}`).toBe(0);
    await page.mouse.click(at.x, at.y);
    await pass(page, 20);
    expect(await boxes.count(), `later, ${size}`).toBe(1);
    expect(await sent(page), size).toEqual([]);
  }),
);

test(
  "Dismiss, on rows that moved",
  everywhere(
    async (page) => {
      await mount(page, PLANS, "Dismiss BBP-1");
      const at = await middleOf(button(page, "Dismiss BBP-1"));
      await page.evaluate(() => window.captain.arriveLast());
      await shows(page, '[data-captain-item="ask:a5"]');
      await dropped(page, at, "Dismiss");
    },
    WINDOWS.slice(0, 1),
  ),
);

test(
  "an answer that is refused, and its reason going again",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-2");
    await page.evaluate(() => window.captain.refuse(true));
    const at = await middleOf(button(page, "Approve BBP-2"));
    await page.mouse.click(at.x, at.y);
    await shows(page, "[role=alert]");
    await page.evaluate(() => window.captain.refuse(false));
    const moved = await middleOf(button(page, "Approve BBP-2"));
    await page.mouse.click(moved.x, moved.y);
    await pass(page, 20);
    expect(await sent(page), size).toEqual(["resolveAsk"]);
    // It goes by itself.
    await pass(page, 9_000);
    await shows(page, "[role=alert]");
    const last = await middleOf(button(page, "Approve BBP-2"));
    for (let step = 0; step < 200; step++) {
      if ((await page.locator("[role=alert]").count()) === 0) break;
      await pass(page, 10);
    }
    const now = await middleOf(button(page, "Approve BBP-2"));
    expect(now.y, size).toBeGreaterThan(last.y);
    await dropped(page, now, `the reason went, ${size}`);
  }),
);

test(
  "Needs you, come forward by itself, and Ship 3 ready, moved down",
  everywhere(async (page, size) => {
    await mount(page, { ready: true, tasks: 6 }, "Ship BBP-1");
    await pick(page, "Running");
    await shows(page, "[data-captain-item]", false);
    await pass(page, 1000);
    await page.evaluate(() => window.captain.finish());
    await shows(page, named("Ship BBP-1"));
    await dropped(page, await middleOf(button(page, "Ship BBP-1")), `a row that came, ${size}`);
    await mount(page, { ready: true, few: true }, "Ship BBP-1");
    const { y } = await middleOf(shipReady(page));
    await composer(100)(page);
    const now = await middleOf(shipReady(page));
    expect(now.y, size).toBeGreaterThan(y);
    await dropped(page, now, `Ship 3, ${size}`);
  }),
);

test(
  "More and Less on a phone",
  everywhere(async (page, size) => {
    for (const few of [true, false]) {
      await mount(page, { ...PLANS, few }, "Approve BBP-1");
      const { y } = await middleOf(button(page, "Approve BBP-1"));
      await page.locator("[data-captain-fold]").evaluate((each: HTMLElement) => each.click());
      await shows(page, '[data-captain-item="ask:a3"]', few);
      const now = await middleOf(button(page, "Approve BBP-1"));
      expect(now.y, size).not.toBe(y);
      await dropped(page, now, `${few ? "More" : "Less"}, ${size}`);
    }
  }, WINDOWS.slice(1)),
);

test(
  "a row that stood still, one the banner is drawn with, and a key at any time, answer at once",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-2");
    await counts(page, await middleOf(button(page, "Approve BBP-2")), size);
    await draw(page, { ...PLANS, few: true }, named("Approve BBP-2"));
    await counts(page, await middleOf(button(page, "Approve BBP-2")), `drawn, ${size}`);
    await mount(page, PLANS, "Approve BBP-3");
    await button(page, "Approve BBP-3").focus();
    await page.evaluate(() => window.captain.arriveLast());
    await until(
      page,
      () => document.querySelector('[data-captain-item="ask:a5"]') !== null,
      null,
      "it",
    );
    await page.keyboard.press("Space");
    await pass(page, 20);
    expect(await sent(page), `a key, ${size}`).toEqual(["resolveAsk"]);
  }),
);

const place = (page: Page, name: string) =>
  button(page, name).evaluate((each) => {
    const { left, top, right, bottom } = each.getBoundingClientRect();
    return [left, top, right, bottom];
  });
/** Ship's word, without the room it keeps for the other one. */
const word = (page: Page, name: string) => button(page, name).textContent();

test(
  "Ship the banner is drawn with counts at once, before its review, and stays where it is",
  everywhere(async (page, size) => {
    await draw(page, { unreviewed: true, few: true }, named("Ship BBP-1"));
    const at = await place(page, "Ship BBP-1");
    const middle = await middleOf(button(page, "Ship BBP-1"));
    await counts(page, middle, size);
    expect(await word(page, "Ship BBP-1"), size).toBe("Checking…");
    // It takes no second press, however late, nor a key.
    await pass(page, 1000);
    await page.mouse.click(middle.x, middle.y);
    await button(page, "Ship BBP-1").focus();
    await page.keyboard.press("Space");
    await pass(page, 20);
    expect(await sent(page), size).toEqual(["shipReady"]);
    expect(await place(page, "Ship BBP-1"), size).toEqual(at);
  }),
);

test(
  "Ship of a change that comes later, before its review: a press on its way asks nothing",
  everywhere(async (page, size) => {
    await mount(page, { unreviewed: true, late: true }, "Ship BBP-2");
    await page.evaluate(() => window.captain.arrive());
    await shows(page, named("Ship BBP-1"));
    const at = await middleOf(button(page, "Ship BBP-1"));
    await page.mouse.click(at.x, at.y);
    await pass(page, 20);
    expect([await sent(page), await word(page, "Ship BBP-1")], size).toEqual([[], "Ship"]);
    await pass(page, SETTLE_MS);
    await counts(page, at, size);
    expect(await word(page, "Ship BBP-1"), size).toBe("Checking…");
  }),
);

test(
  "Ship stands still as its review comes in, and only a reason that was on screen goes along",
  everywhere(async (page, size) => {
    for (const [wait, says] of [
      [20, null],
      [SETTLE_MS, "2 checks failed"],
    ] as const) {
      await mount(page, { unreviewed: true }, "Ship BBP-1");
      const names = [1, 2, 3].map((n) => `Ship BBP-${n}`);
      const places = () => Promise.all(names.map((name) => place(page, name)));
      const before = await places();
      await page.evaluate(() => window.captain.review());
      await until(page, () => document.body.textContent.includes("2 checks failed"), null, "it");
      expect(await places(), size).toEqual(before);
      await nextFrame(page);
      await pass(page, wait);
      await counts(page, await middleOf(button(page, "Ship BBP-3")), size);
      expect(await page.evaluate(() => window.captain.state().seen), `${size}, ${wait} ms`).toEqual(
        [says],
      );
      expect(await places(), size).toEqual(before);
    }
  }),
);

/** Where a reason of an opened question is: the list's scroll that has it there, in windows so low. */
const PLACES: Record<
  string,
  { height: number; seen: boolean; to: (badge: DOMRect) => number; leaves?: boolean }
> = {
  "in view": { height: 667, seen: true, to: ({ top }) => top - 60 },
  "in view of a lower window": { height: 495, seen: true, to: ({ top }) => top - 60 },
  "above it, with Retry checks in view": {
    height: 495,
    seen: false,
    to: ({ bottom }) => bottom + 1,
  },
  "under the answers": { height: 667, seen: false, to: () => 0 },
  "gone under them just before": {
    height: 667,
    seen: false,
    to: ({ top }) => top - 60,
    leaves: true,
  },
};
test.each(Object.entries(PLACES))(
  "a reason goes along only from where it can be read: %s",
  async (_, { height, seen, to, leaves = false }) => {
    await everywhere(
      async (page, size) => {
        await draw(page, { unreviewed: true, steps: true }, named("Ship BBP-3"));
        await toggle(page, "ask:a3");
        await page.evaluate(() => window.captain.review());
        await shows(page, "[data-testid=ship-checks-badge]");
        const at = await page.evaluate(() => {
          const [body, badge] = ["[data-captain-body]", "[data-testid=ship-checks-badge]"].map(
            (each) => document.querySelector(each)!.getBoundingClientRect(),
          );
          const { scrollTop } = document.querySelector("[data-captain-body]")!;
          const by = scrollTop - body!.top;
          return { top: badge!.top + by, bottom: badge!.bottom + by } as DOMRect;
        });
        await page.evaluate((top) => {
          document.querySelector("[data-captain-body]")!.scrollTop = top;
        }, to(at));
        const front = await page.evaluate(() => {
          const badge = document.querySelector("[data-testid=ship-checks-badge]")!;
          const { x, y, width, height: tall } = badge.getBoundingClientRect();
          return badge.contains(document.elementFromPoint(x + width / 2, y + tall / 2));
        });
        expect(front, size).toBe(seen || leaves);
        await nextFrame(page);
        await pass(page, 900);
        await page.evaluate((left) => {
          if (left) document.querySelector("[data-captain-body]")!.scrollTop = 0;
        }, leaves);
        await pass(page, 40);
        const answers = '[data-captain-item="ask:a3"] [data-captain-ship-answers] button';
        await page.locator(answers).first().focus();
        await page.keyboard.press("Space");
        await pass(page, 20);
        const state = await page.evaluate(() => window.captain.state());
        expect(state.seen, size).toEqual([seen ? "2 checks failed" : null]);
      },
      [[390, height, 358]],
    )();
  },
);

/** A long question: its reason not to ship can be far from Ship. */
const LONG: Record<string, { tab?: "overview"; reread?: boolean; height: number }> = {
  "the Overview": { tab: "overview", height: 500 },
  "the banner in a low window": { height: 445 },
  "the banner in a taller one": { height: 667 },
  "the banner, whose review is read again": { height: 1200, reread: true },
};
test.each(Object.entries(LONG))(
  "what the server found is brought into view, and the press after that ships: %s",
  async (_, { tab, reread = false, height }) => {
    const page = await pages.open(358, { viewport: { width: 390, height }, hasTouch: true });
    await drawBanner(page, { ...(tab && { tab }), reread, refused: reread ? 8 : 30 });
    if (tab) await page.addStyleTag({ content: "body{height:auto;display:block}" });
    const row = page.locator("button[aria-expanded]", { hasText: "Change 3" });
    await until(page, () => document.body.textContent.includes("Change 3"), null, "the question");
    if ((await row.getAttribute("aria-expanded")) === "false")
      await row.evaluate((toggle: HTMLElement) => toggle.click());
    await shows(page, "[data-captain-ship-answers]");
    const ship = page.locator("[data-captain-ship-answers] button").first();
    /** Presses Ship after it stood still for a while, and what the press took along. */
    const press = async (after = 700) => {
      // As far as the user has to scroll for it, and no further.
      await ship.evaluate((button) => button.scrollIntoView({ block: "nearest" }));
      await nextFrame(page);
      await pass(page, after);
      const at = await middleOf(ship);
      const before = await page.evaluate(() => window.captain.state().seen.length);
      await page.mouse.click(at.x, at.y);
      await until(
        page,
        (sent) => {
          const answers = document.querySelector("[data-captain-ship-answers]");
          const { length } = window.captain.state().seen;
          return length === sent && !answers?.textContent.includes("Checking…");
        },
        before + 1,
        "the server's answer to this press",
      );
      return page.evaluate(() => window.captain.state().seen.at(-1));
    };
    const reasonShows = () =>
      page.evaluate(() => {
        const reason = document.querySelector(
          "[data-testid=ship-hold], [data-testid=ship-checks-badge]",
        )!;
        const { x, y, height: tall } = reason.getBoundingClientRect();
        return reason.contains(document.elementFromPoint(x + 1, y + tall / 2));
      });
    if (reread) {
      const more = page.getByRole("button", { name: "Show more" });
      if ((await more.count()) > 0) await more.evaluate((each: HTMLElement) => each.click());
      // At the list's end the reason is just over its top edge.
      await page.evaluate(() => {
        const [body, reason] = ["[data-captain-body]", "[data-testid=ship-checks-badge]"].map(
          (each) => document.querySelector<HTMLElement>(each)!,
        );
        const over = reason!.getBoundingClientRect().bottom - body!.getBoundingClientRect().top;
        const height = body!.scrollHeight - body!.scrollTop - over + 8;
        body!.style.height = body!.style.maxHeight = `${height}px`;
        body!.scrollTop = body!.scrollHeight;
      });
      expect(await reasonShows()).toBe(false);
    }
    expect(await press()).toBeNull();
    if (reread) {
      await page.evaluate(() => window.captain.review());
      await pass(page, 100);
    }
    expect(await reasonShows()).toBe(true);
    if (height === 667) {
      // The user reads on, and the answers stay in view.
      await page.locator("[data-captain-body]").evaluate((body) => {
        body.scrollTop = body.scrollHeight;
      });
      expect(await reasonShows()).toBe(false);
      expect(await press()).toBeNull();
      expect(await reasonShows()).toBe(true);
      // Its half second starts as it is brought back, however long it stood out of view.
      expect(await press(40)).toBeNull();
    }
    expect(await press()).toBe("2 checks failed");
    await page.context().close();
  },
);

/** Moves long past, after which the row stands still: the first press has to count. */
const LONG_AGO: Record<string, (page: Page, width: number) => Promise<unknown>> = {
  "a wider and taller window": (page, width) =>
    page.setViewportSize({ width: width + 200, height: 1000 }),
  "a narrower and lower one": (page, width) =>
    page.setViewportSize({ width: Math.max(width - 200, 300), height: 700 }),
  "a row that opened, closed, and then moved up": async (page) => {
    await toggle(page, "ask:a2");
    await composer(160)(page);
    await pass(page, 1000);
    await toggle(page, "ask:a2");
    await pass(page, 1000);
    await page.evaluate(() => window.captain.arriveLast());
    await shows(page, '[data-captain-item="ask:a5"]');
  },
  "a composer that grew": (page) => composer(200)(page),
  "a composer that grew and shrank": async (page) => {
    await composer(260)(page);
    await pass(page, 1000);
    await composer(170)(page);
  },
  "a button that moved within its row": (page) =>
    button(page, "Approve BBP-2").evaluate((each: HTMLElement) => {
      each.style.position = "relative";
      each.style.top = "6px";
    }),
  "a list that scrolled": async (page, width) => {
    await page.setViewportSize({ width, height: 340 });
    await pass(page, 1000);
    const top = await page.locator("[data-captain-body]").evaluate((body) => {
      body.scrollTop = 34;
      return body.scrollTop;
    });
    expect(top).toBeGreaterThan(0);
  },
};
test.each(Object.entries(LONG_AGO))("the first press long after %s", async (what, move) => {
  await everywhere(async (page, size) => {
    await mount(page, { ...PLANS, steps: true }, "Approve BBP-2");
    await move(page, page.viewportSize()!.width);
    await pass(page, 700);
    // The one that moved, or else another that is in view.
    const there = await page.evaluate(
      (order) => {
        for (const n of order) {
          const each = document.querySelector(`button[aria-label="Approve BBP-${n}"]`)!;
          const { x, y, width, height } = each.getBoundingClientRect();
          const middle = { x: x + width / 2, y: y + height / 2 };
          if (each.contains(document.elementFromPoint(middle.x, middle.y))) return middle;
        }
        throw new Error("no Approve in view");
      },
      what.includes("scrolled") ? [3, 2, 1] : [2, 1, 3],
    );
    await counts(page, there, `${what}, ${size}`);
  })();
});

const hide = (page: Page, hidden: boolean) =>
  page.evaluate((value) => {
    const visibilityState = value ? "hidden" : "visible";
    Object.defineProperty(document, "hidden", { value, configurable: true });
    Object.defineProperty(document, "visibilityState", {
      value: visibilityState,
      configurable: true,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, hidden);
test(
  "rows that changed while the page was hidden",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-2");
    await hide(page, true);
    await page.evaluate(() => window.captain.arriveLast());
    await pass(page, 1000);
    await hide(page, false);
    await counts(page, await middleOf(button(page, "Approve BBP-2")), size);
    await draw(page, { ...PLANS, empty: true, few: true }, "[data-captain-empty]");
    await pass(page, 1000);
    await hide(page, true);
    await page.evaluate(() => window.captain.arrive());
    await pass(page, 1000);
    await hide(page, false);
    const answer = page.locator('[data-captain-answer]:has-text("Approve")').first();
    await counts(page, await middleOf(answer), `into an empty banner, ${size}`);
  }),
);

/** How bb hides a pane it keeps: one beside a maximized pane keeps its size. */
const HIDES = { display: "none", contentVisibility: "hidden" } as const;
type Hides = keyof typeof HIDES;
const BY = Object.keys(HIDES) as Hides[];
/** Shows or hides all there is. */
const paneShows = (page: Page, shown: boolean, by: Hides = "display") =>
  page.evaluate(([how, value]) => void (document.body.style[how] = value), [
    by,
    shown ? "" : HIDES[by],
  ] as const);
/** Hides a row's reason, by what `away` does, and shows it again. */
const AWAY: Record<
  string,
  { few?: boolean; away: (page: Page, gone: boolean) => Promise<unknown> }
> = {
  "the page": { away: hide },
  "the pane": { away: (page, gone) => paneShows(page, !gone) },
  "a phone's fold": {
    few: true,
    away: async (page, gone) => {
      if (!gone) await page.evaluate(() => window.captain.unfold());
    },
  },
};
test.each(Object.entries(AWAY))(
  "%s hid the reason not to ship: it goes along once it was on screen for half a second",
  async (_, { few = false, away }) => {
    await everywhere(
      async (page, size) => {
        for (const wait of [40, SETTLE_MS + 100]) {
          await draw(page, { unreviewed: true, few }, "[data-captain-item]");
          await pass(page, 1000);
          await away(page, true);
          await page.evaluate(() => window.captain.review());
          await until(
            page,
            () => document.body.textContent.includes("2 checks failed"),
            null,
            "it",
          );
          await pass(page, 1200);
          await away(page, false);
          await shows(page, named("Ship BBP-3"));
          await nextFrame(page);
          await pass(page, wait);
          await button(page, "Ship BBP-3").focus();
          await page.keyboard.press("Space");
          await pass(page, 20);
          const { sent: answers, seen } = await page.evaluate(() => window.captain.state());
          expect([answers, seen], `${size}, ${wait} ms`).toEqual([
            ["shipReady"],
            [wait === 40 ? null : "2 checks failed"],
          ]);
        }
      },
      few ? WINDOWS.slice(1) : WINDOWS,
    )();
  },
);

test.each(BY)("a pane that is shown again, or for the first time: %s", async (by) => {
  await everywhere(
    async (page, size) => {
      for (const shown of [0, 100]) {
        await mount(page, PLANS, "Approve BBP-1");
        await paneShows(page, false, by);
        await pass(page, 1300);
        await paneShows(page, true, by);
        await pass(page, shown);
        const what = `${shown} ms, ${size}`;
        await counts(page, await middleOf(button(page, "Approve BBP-1")), `again, ${what}`);

        await paneShows(page, false, by);
        await drawBanner(page, { ...PLANS, few: true });
        await pass(page, 50);
        await paneShows(page, true, by);
        await pass(page, shown);
        await counts(page, await middleOf(button(page, "Approve BBP-1")), `first, ${what}`);
      }
    },
    WINDOWS.slice(0, 1),
  )();
});

test.each(BY)("rows that move just after their pane is shown again: %s", async (by) => {
  await everywhere(
    async (page, size) => {
      await mount(page, PLANS, "Approve BBP-1");
      await paneShows(page, false, by);
      await pass(page, 1300);
      await paneShows(page, true, by);
      await pass(page, 100);
      const at = await middleOf(button(page, "Approve BBP-2"));
      await page.evaluate(() => window.captain.leave());
      await shows(page, '[data-captain-item="ask:a3"]', false);
      await pass(page, 100);
      expect(await under(page, at), size).toBe("Approve BBP-1");
      await dropped(page, at, size);
    },
    WINDOWS.slice(0, 1),
  )();
});
test.each(BY)(
  "a press long after the first one in a pane shown again, which moved the rows: %s",
  async (by) => {
    await everywhere(
      async (page, size) => {
        await mount(page, PLANS, "Approve BBP-1");
        await paneShows(page, false, by);
        await pass(page, 150);
        await paneShows(page, true, by);
        const { y } = await middleOf(button(page, "Approve BBP-2"));
        const first = button(page, "Dismiss BBP-3");
        await counts(page, await middleOf(first), size);
        await pass(page, 750);
        const now = await middleOf(button(page, "Approve BBP-2"));
        expect(now.y, size).toBeGreaterThan(y);
        await counts(page, now, `the second, ${size}`);
      },
      WINDOWS.slice(0, 1),
    )();
  },
);

test(
  "Dismiss under guided steps, as the next step brings it under a mouse",
  everywhere(async (page, size) => {
    const open = async () => {
      await mount(page, { plans: 1, steps: "long", few: true }, "Approve BBP-1");
      await toggle(page, "ask:a6");
      await pass(page, 1000);
      await press("One");
      await pass(page, 1000);
      await step("Two").evaluate((each) => each.scrollIntoView({ block: "nearest" }));
      await pass(page, 1000);
    };
    const step = (name: string) =>
      page.locator(`[data-captain-steps] li [data-captain-answer]:has-text("${name}")`);
    const press = (name: string) => step(name).evaluate((each: HTMLElement) => each.click());
    const dismiss = page.locator("[data-captain-step-nav] [data-captain-dismiss]");

    await open();
    const was = (await step("Two").boundingBox())!;
    await press("Two");
    await pass(page, 1000);
    const now = (await dismiss.boundingBox())!;
    const [top, bottom] = [
      Math.max(was.y, now.y),
      Math.min(was.y + was.height, now.y + now.height),
    ];
    expect(bottom - top, size).toBeGreaterThan(4);
    const at = { x: now.x + now.width / 2, y: (top + bottom) / 2 };

    await open();
    await page.mouse.click(at.x, at.y);
    await shows(page, "[data-captain-steps] li:nth-child(3)[data-step=now]");
    await dropped(page, at, size);
  }, WINDOWS.slice(1)),
);

test(
  "Dismiss of an open row that grows, as when its review lands",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-1");
    await toggle(page, "ask:a2");
    await pass(page, 1000);
    const dismiss = page.locator('[data-captain-item="ask:a2"] [data-captain-dismiss]');
    const { y } = await middleOf(dismiss);
    await page
      .locator('[data-captain-item="ask:a2"] > :last-child')
      .evaluate((body: HTMLElement) => void (body.style.paddingBottom = "59px"));
    const now = await middleOf(dismiss);
    expect(now.y, size).toBeLessThan(y);
    await dropped(page, now, size);
  }),
);

test(
  "a button that moves within its row",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-2");
    const { y } = await middleOf(button(page, "Approve BBP-2"));
    await button(page, "Approve BBP-2").evaluate((each: HTMLElement) => {
      each.style.position = "relative";
      each.style.top = "4px";
    });
    const now = await middleOf(button(page, "Approve BBP-2"));
    expect(now.y, size).toBe(y + 4);
    await dropped(page, now, size);

    // And in the middle of the user's scroll.
    await mount(page, { plans: 12 }, "Approve BBP-2");
    await button(page, "Approve BBP-4").evaluate((each: HTMLElement) => {
      each.style.position = "relative";
      each.style.top = "4px";
      document.querySelector("[data-captain-body]")!.scrollTop = 60;
    });
    await dropped(page, await middleOf(button(page, "Approve BBP-4")), `scrolled, ${size}`);
  }),
);

test(
  "a press that a busy page handles late counts from when it was made",
  everywhere(async (page, size) => {
    for (const [made, answers] of [
      [-50, 0],
      [90, 0],
      [390, 0],
      [700, 1],
    ] as const) {
      await composer(150)(page);
      await mount(page, PLANS, "Approve BBP-1");
      const moved = await page.evaluate(() => performance.now());
      await composer(200)(page);
      await pass(page, 900);
      await button(page, "Approve BBP-1").evaluate((target, at) => {
        const click = new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 });
        Object.defineProperty(click, "timeStamp", { value: at });
        target.dispatchEvent(click);
      }, moved + made);
      await pass(page, 20);
      expect(await sent(page), `${made} ms, ${size}`).toHaveLength(answers);
    }
  }),
);

test(
  "the buttons are looked at only while there are some to press",
  everywhere(async (page, size) => {
    await mount(page, PLANS, "Approve BBP-1");
    /** How often it asks for a timer in a second. It never asks for a frame. */
    const looks = async () => {
      await page.evaluate(() => {
        const { requestAnimationFrame: ask, setTimeout: wait } = window;
        const count = { frames: 0, timers: 0 };
        window.requestAnimationFrame = (run) => (count.frames++, ask(run));
        window.setTimeout = ((...of: Parameters<typeof wait>) => (
          count.timers++,
          wait(...of)
        )) as typeof wait;
        window.counted = () => {
          Object.assign(window, { requestAnimationFrame: ask, setTimeout: wait });
          return count;
        };
      });
      await pass(page, 1000);
      const { frames, timers } = await page.evaluate(() => window.counted());
      expect(frames, size).toBe(0);
      return timers;
    };
    expect(await looks(), size).toBe(0);
    await paneShows(page, false);
    await pass(page, 300);
    expect(await looks(), `a hidden pane, ${size}`).toBe(0);
    await paneShows(page, true);
    await hide(page, true);
    expect(await looks(), `hidden, ${size}`).toBe(0);
    await hide(page, false);
    for (const n of [1, 2, 3]) {
      await pass(page, 1000);
      await counts(page, await middleOf(button(page, `Approve BBP-${n}`)), `BBP-${n}, ${size}`);
    }
    await pass(page, 100);
    expect(await looks(), `all sent, ${size}`).toBe(0);
    await page.evaluate(() => window.captain.replace());
    await shows(page, '[data-captain-item="ask:a5"]');
    expect(await looks(), `one more, ${size}`).toBeLessThanOrEqual(1);
    await mount(page, { ...PLANS, few: true }, "Approve BBP-1");
    if (page.viewportSize()!.width < 768) {
      for (const n of [1, 2])
        await counts(page, await middleOf(button(page, `Approve BBP-${n}`)), `few ${n}, ${size}`);
      await pass(page, 100);
      expect(await looks(), `the rest folded, ${size}`).toBe(0);
      await page.locator("[data-captain-fold]").evaluate((each: HTMLElement) => each.click());
      await shows(page, named("Approve BBP-3"));
      const last = await middleOf(button(page, "Approve BBP-3"));
      await dropped(page, last, `the last one, ${size}`);
    }
    await page.evaluate(() => window.captain.close());
    await pass(page, 100);
    expect(await looks(), `gone, ${size}`).toBe(0);
  }),
);

/** Counts from now on what is read of where the banner and its buttons are, and the timers set. */
const countLooks = (page: Page) =>
  page.evaluate(() => {
    const [width, box, wait] = [
      Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth")!,
      Element.prototype.getBoundingClientRect,
      window.setTimeout,
    ];
    window.looks = { reads: 0, timers: 0 };
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", {
      configurable: true,
      get(this: HTMLElement) {
        if (this.dataset["captainReview"] !== undefined) window.looks.reads++;
        return width.get!.call(this);
      },
    });
    Element.prototype.getBoundingClientRect = function () {
      if (this.closest("[data-captain-review]")) window.looks.reads++;
      return box.call(this);
    };
    window.setTimeout = ((...of: Parameters<typeof wait>) => (
      window.looks.timers++,
      wait(...of)
    )) as typeof wait;
  });
/** What was counted while `ms` went by, or while `run` did, and starts anew. */
const looksIn = async (page: Page, time: number | (() => Promise<unknown>)) => {
  await page.evaluate(() => void (window.looks = { reads: 0, timers: 0 }));
  await (typeof time === "number" ? pass(page, time) : time());
  return page.evaluate(() => window.looks);
};
const NONE = { reads: 0, timers: 0 };
test.each(BY)(
  "nothing is looked at in a hidden pane, and all is at once as it shows again: %s",
  async (by) => {
    await everywhere(
      async (page, size) => {
        await countLooks(page);
        await mount(page, PLANS, "Approve BBP-1");
        await pass(page, 1000);
        expect(await looksIn(page, 3000), `all stand still, ${size}`).toEqual(NONE);
        for (const round of [1, 2]) {
          // The browser tells of it, and nothing is read then either: the first look is the timer's.
          const told = (shown: boolean) => async () => {
            await paneShows(page, shown, by);
            await nextFrame(page);
          };
          expect(await looksIn(page, told(false)), `hides ${round}, ${size}`).toEqual(NONE);
          expect(await looksIn(page, 3000), `hidden ${round}, ${size}`).toEqual(NONE);
          const shows = await looksIn(page, told(true));
          expect(shows, `shows ${round}, ${size}`).toEqual({ reads: 0, timers: 1 });
          expect((await looksIn(page, 0)).reads, `shown ${round}, ${size}`).toBeGreaterThan(0);
          await pass(page, 100);
          expect(await looksIn(page, 3000), `on, ${size}`).toEqual(NONE);
          const { reads, timers } = await looksIn(page, async () => {
            await composer(round * 200)(page);
            await pass(page, 1000);
          });
          expect([reads > 0, timers], `moved ${round}, ${size}`).toEqual([true, 1]);
        }

        // Nor as the page is left and come back to while the pane is hidden.
        await paneShows(page, false, by);
        await nextFrame(page);
        await hide(page, true);
        await pass(page, 100);
        await hide(page, false);
        expect(await looksIn(page, 3000), `the page back, ${size}`).toEqual(NONE);
        await paneShows(page, true, by);
        await counts(page, await middleOf(button(page, "Approve BBP-1")), `then shown, ${size}`);
      },
      WINDOWS.slice(0, 1),
      true,
    )();
  },
);

test(
  "a banner that is covered or out of view in part is looked at as it moves",
  everywhere(
    async (page, size) => {
      await countLooks(page);
      await mount(page, PLANS, "Approve BBP-1");
      const by = await page.evaluate(() => {
        const cover = document.createElement("div");
        cover.style.cssText = "position: fixed; inset: 0 50% 0 0; background: black; z-index: 9";
        document.body.append(cover);
        // Down until its first row is at the window's end.
        const row = document.querySelector("[data-captain-item]")!.getBoundingClientRect();
        const by = window.innerHeight - row.bottom;
        document.querySelector<HTMLElement>("body > div")!.style.transform = `translateY(${by}px)`;
        return by;
      });
      await pass(page, 1000);
      expect(await looksIn(page, 1000), size).toEqual(NONE);
      const moved = await looksIn(page, async () => {
        await page.evaluate((to) => {
          document.querySelector<HTMLElement>("body > div")!.style.transform =
            `translateY(${to}px)`;
        }, by - 40);
        await pass(page, 1000);
      });
      expect([moved.reads > 0, moved.timers], size).toEqual([true, 1]);
    },
    WINDOWS.slice(0, 1),
    true,
  ),
);

test.each(BY)(
  "nor in a pane that is hidden as its banner is drawn, or as its first question comes: %s",
  async (by) => {
    await everywhere(
      async (page, size) => {
        await countLooks(page);
        await paneShows(page, false, by);
        await drawBanner(page, { ...PLANS, few: true });
        await pass(page, 1000);
        expect(await looksIn(page, 3000), `drawn hidden, ${size}`).toEqual(NONE);
        await paneShows(page, true, by);
        await counts(page, await middleOf(button(page, "Approve BBP-1")), `drawn hidden, ${size}`);

        for (const reading of [false, true]) {
          await drawEmpty(page, reading);
          await pass(page, 1000);
          await paneShows(page, false, by);
          await pass(page, 100);
          await page.evaluate(() => window.captain.arrive());
          await pass(page, 1000);
          expect(await looksIn(page, 3000), `came hidden, ${reading}, ${size}`).toEqual(NONE);
          await paneShows(page, true, by);
          const answer = page.locator('[data-captain-answer]:has-text("Approve")').first();
          await counts(page, await middleOf(answer), `came hidden, ${reading}, ${size}`);
        }
      },
      WINDOWS.slice(0, 1),
      true,
    )();
  },
);

/** Shorter than a press is held back. */
const SOON = 250;
test(
  "answers in a row the user just opened, and one step after another, count at once",
  everywhere(async (page, size) => {
    // Short enough that the list scrolls, so what grows moves what is under it.
    await page.setViewportSize({ width: page.viewportSize()!.width, height: 560 });
    let atOnce = 0;
    /** Presses a button of a row at once, or half a second after the scroll it takes to see it. */
    const answer = async (key: string, name: string) => {
      const target = page
        .locator(`[data-captain-item="${key}"] [data-captain-answer]:has-text("${name}")`)
        .first();
      if ((await under(page, await middleOf(target))) === name) atOnce++;
      else {
        // So soon after a press that leads on, a scroll may be the banner's own.
        await target.evaluate((each) => {
          const list = each.closest("[data-captain-body]")!;
          list.scrollTop +=
            each.getBoundingClientRect().top - list.getBoundingClientRect().top - 60;
        });
        await pass(page, 700);
      }
      const { x, y } = await middleOf(target);
      expect(await under(page, { x, y }), size).toBe(name);
      await page.mouse.click(x, y);
      await pass(page, 20);
    };
    // At its start, as a second press at one place is dropped for a double tap.
    const open = (key: string) =>
      page
        .locator(`[data-captain-item="${key}"] [data-captain-toggle]`)
        .first()
        .click({ position: { x: 8, y: 8 } });
    for (const [key, name] of [
      ["ask:a3", "Hold"],
      ["ask:a1", "Approve"],
    ] as const) {
      await mount(page, { plans: true, steps: true }, "Approve BBP-1");
      await open(key);
      await pass(page, SOON);
      await answer(key, name);
      expect(await sent(page), `${key}, ${size}`).toEqual(["resolveAsk"]);
    }
    await mount(page, { plans: true, steps: true }, "Approve BBP-1");
    await open("ask:a6");
    for (const step of ["One", "Two", "Three", "Finish"]) {
      await pass(page, SOON);
      await answer("ask:a6", step);
    }
    expect(await sent(page), `steps, ${size}`).toEqual([
      "moveSteps",
      "moveSteps",
      "moveSteps",
      "finishSteps",
    ]);
    expect(atOnce, size).toBeGreaterThan(0);
  }),
);

/** The user scrolls the list by a finger or the wheel, `down` or back, until it is at rest. */
async function scroll(page: Page, down: boolean) {
  const body = page.locator("[data-captain-body]");
  const box = (await body.boundingBox())!;
  const top = () => body.evaluate((each) => each.scrollTop);
  const before = await top();
  const middle = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  if (page.viewportSize()!.width < 768) {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
      cdp.send("Input.dispatchTouchEvent", {
        type,
        touchPoints: y === undefined ? [] : [{ x: middle.x, y }],
      });
    await touch("touchStart", middle.y);
    for (let step = 1; step <= 6; step++) {
      await touch("touchMove", middle.y + (down ? -15 : 15) * step);
      await pass(page, 20);
    }
    await touch("touchEnd");
    await cdp.detach();
  } else {
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.wheel(0, down ? 90 : -90);
  }
  // It slides by the browser's own clock.
  let last = before;
  for (let still = 0, tries = 0; still < 3; tries++) {
    if (tries > 100) throw new Error(`The list did not scroll from ${before}`);
    await sleep(15);
    await pass(page, 20);
    const now = await top();
    still = now === last && now !== before ? still + 1 : 0;
    last = now;
  }
  return last;
}
/** The first button in view that approves. */
const inView = (page: Page) =>
  page.evaluate(() => {
    for (const each of document.querySelectorAll('button[aria-label^="Approve"]')) {
      const { x, y, width, height } = each.getBoundingClientRect();
      const at = { x: x + width / 2, y: y + height / 2 };
      if (each.contains(document.elementFromPoint(at.x, at.y))) return at;
    }
    throw new Error("no Approve in view");
  });

test(
  "the user's own scroll holds nothing back",
  everywhere(async (page, size) => {
    for (const after of [0, 100, 300]) {
      await mount(page, { plans: 12 }, "Approve BBP-1");
      const top = await scroll(page, true);
      expect(top, size).toBeGreaterThan(20);
      await pass(page, after);
      const at = await inView(page);
      await (page.viewportSize()!.width < 768
        ? page.touchscreen.tap(at.x, at.y)
        : page.mouse.click(at.x, at.y));
      await pass(page, 20);
      expect(await sent(page), `${after} ms, ${size}`).toEqual(["resolveAsk"]);
    }
  }),
);

test(
  "a scroll that ends as the last rows go",
  everywhere(async (page, size) => {
    await mount(page, { plans: 12 }, "Approve BBP-1");
    const top = () => page.locator("[data-captain-body]").evaluate((each) => each.scrollTop);
    await page
      .locator("[data-captain-body]")
      .evaluate((each) => void (each.scrollTop = each.scrollHeight));
    await pass(page, 1000);
    const before = await top();
    await page.evaluate(() => window.captain.leave());
    await shows(page, '[data-captain-item="ask:a12"]', false);
    expect(await top(), size).toBeLessThan(before);
    await dropped(page, await inView(page), size);
  }),
);

test(
  "nor from the answers of an open row, which stick to the list's end for a part of the way",
  everywhere(
    async (page) => {
      await mount(page, { plans: 12 }, "Approve BBP-2");
      await toggle(page, "ask:a7");
      await pass(page, 1000);
      const approve = page.locator('[data-captain-item="ask:a7"] [data-captain-answer]').first();
      const [top, start] = [(await middleOf(approve)).y, await scroll(page, false)];
      await pass(page, 1000);
      const stuck = (await middleOf(approve)).y;
      const went = (await scroll(page, true)) - start;
      await scroll(page, true);
      const at = await middleOf(approve);
      expect([stuck - top < 90, went > 0, at.y < stuck]).toEqual([true, true, true]);
      await counts(page, at, "at once");
    },
    [[1280, 600, 728]],
  ),
);

test(
  "rows that the banner scrolls, as one opens and another as tall closes",
  everywhere(
    async (page) => {
      const list = () =>
        page
          .locator("[data-captain-body]")
          .evaluate(({ scrollTop, scrollHeight }) => ({ scrollTop, scrollHeight }));
      await mount(page, { plans: 12 }, "Approve BBP-1");
      await toggle(page, "ask:a10");
      await pass(page, 1000);
      await page.locator("[data-captain-body]").evaluate((each) => void (each.scrollTop = 0));
      await pass(page, 1000);
      const [before, { y }] = [await list(), await middleOf(button(page, "Approve BBP-8"))];
      await toggle(page, "ask:a9");
      await until(
        page,
        () => document.querySelector('[data-captain-item="ask:a9"]')!.hasAttribute("data-open"),
        null,
        "it opens",
      );
      const [after, at] = [await list(), await middleOf(button(page, "Approve BBP-8"))];
      expect(after.scrollHeight).toBe(before.scrollHeight);
      expect(after.scrollTop).toBeGreaterThan(0);
      expect(at.y).toBeLessThan(y);
      await dropped(page, at, "Approve BBP-8");
    },
    [[1280, 600, 728]],
  ),
);

/** The user scrolls to the end, and before the next look as many rows come as go. */
async function scrollAsRowsSwap(page: Page) {
  await page.evaluate(() => {
    const body = document.querySelector("[data-captain-body]")!;
    body.scrollTop = body.scrollHeight;
    window.captain.arrive();
    window.captain.leave();
  });
  const came = () => document.querySelector('[data-captain-item="ask:a1"]') !== null;
  await until(page, came, null, "the first");
}
test(
  "rows that came and went in the middle of the user's scroll",
  everywhere(
    async (page) => {
      await mount(page, { plans: 12, late: true }, "Approve BBP-2");
      await scrollAsRowsSwap(page);
      await dropped(page, await middleOf(button(page, "Approve BBP-7")), "a closed row");
    },
    WINDOWS.slice(0, 1),
    true,
  ),
);
test(
  "the same, where the answers of an open row stick to the list's end",
  everywhere(
    async (page) => {
      await mount(page, { plans: 12, late: true }, "Approve BBP-2");
      await toggle(page, "ask:a7");
      await pass(page, 1000);
      await scrollAsRowsSwap(page);
      const approve = page.locator('[data-captain-item="ask:a7"] [data-captain-answer]').first();
      await dropped(page, await middleOf(approve), "an open row");
    },
    [[1280, 600, 728]],
    true,
  ),
);

test.each([1000, 150])(
  "a second click on Cancel, where Hold comes back, %i ms on",
  async (wait) => {
    // In a split pane as narrow as this, Hold stands where Cancel did.
    const page = await pages.open(380, { viewport: { width: 1024, height: 900 } });
    const inRow = (word: string) =>
      page.locator(`[data-captain-item="ask:a2"] button:has-text("${word}")`);
    await mount(page, PLANS, "Approve BBP-1");
    await toggle(page, "ask:a2");
    await pass(page, wait);
    const hold = (await inRow("Hold").boundingBox())!;
    await inRow("Request changes").click();
    await pass(page, wait);
    const cancel = (await inRow("Cancel").boundingBox())!;
    const at = {
      x: (hold.x + cancel.x + cancel.width) / 2,
      y: (cancel.y + hold.y + hold.height) / 2,
    };
    expect(await under(page, at)).toBe("Cancel");
    await page.mouse.click(at.x, at.y);
    await pass(page, 150);
    expect(await under(page, at)).toBe("Hold");
    await page.mouse.click(at.x, at.y);
    await pass(page, SETTLE_MS);
    expect(await sent(page)).toEqual([]);
    await page.mouse.click(at.x, at.y);
    await pass(page, 20);
    expect(await sent(page)).toEqual(["resolveAsk"]);
    await page.context().close();
  },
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
test.each([
  ["change", {}, "Change 1"],
  ["plan", PLANS, "Approve plan 1"],
] as const)(
  "nor does one in the Overview answer or dismiss a %s",
  async (_, scene, title) => {
    const row = `button[aria-expanded]:has([title="${title}"])`;
    const came = await tapCancelTwice({ ...scene, tab: "overview" }, row, async (page) => {
      const closed = page.locator(`${row}[aria-expanded="false"]`);
      if ((await closed.count()) > 0) await closed.tap();
    });
    // Dismiss, or an answer, was there to be tapped.
    expect(came).toContainEqual(expect.stringMatching(/ (?:Ship|Approve|Hold|Dismiss)/u));
  },
  120_000,
);
test("one in a plan's tab on a phone sends nothing, and leaves the box closed", async () => {
  const came = await tapCancelTwice({ ...PLANS, tab: "plan" }, "button", async (page) => {
    // As tall as the panel, with its answers at the end.
    await page.addStyleTag({ content: "body { padding: 0 !important }" });
    await page.locator("[data-testid=captain-plan-tab]").evaluate((tab) => {
      tab.style.height = "100vh";
    });
  });
  // It would open again: this button, and neither Approve nor Hold, comes back under Cancel.
  expect(new Set(came)).toEqual(new Set([320, 390].map((width) => `${width} Request changes`)));
}, 120_000);
