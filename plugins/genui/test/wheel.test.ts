/**
 * The wheel and a finger over a reply's blocks, in a real browser: they scroll the chat unless the
 * box under them has more of its own to show that way. Three things stop that: `overscroll-behavior`
 * on an axis the box has nothing to scroll on (sideways, it stops a wheel that is only a little
 * slanted), and a box that scrolls sideways and may also scroll up and down by a stray pixel.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { installDom } from "@bb-plugins/testing";
import { browserFixture } from "@bb-plugins/testing/browser";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { ThreadsResult } from "../src/core/components/project/project";
import { collectLoads, compile, dataKey, type LoadedData } from "../src/core/language";
import { blockCss } from "./block-css";
import { listGallery, loadGalleryFile, loadGalleryImage, readGallerySpec } from "./server";
import type { Block } from "./wheel-page";

installDom();
const SCREENS = { wide: [1000, 800], phone: [390, 844] } as const;
type Screen = keyof typeof SCREENS;
const screens = Object.keys(SCREENS) as Screen[];
const NOTCH = 120;
/** A box that overflows by less than this has a rounding error, not something to read. */
const REAL = 8;
/** On a machine that is also doing other work. */
const SWEEP_MS = 300_000;
/** The wide page is bb Monokai's, dark, as on live. The phone has the blocks' own styles alone. */
const THEME = readFileSync(
  resolve(import.meta.dirname, "../../monokai/themes/bb-monokai.css"),
  "utf8",
);
/** What the build adds to the blocks' classes, which stops their animations when the setting is off. */
const APP = readFileSync(resolve(import.meta.dirname, "../src/app/app.css"), "utf8");
/** The components whose scrolling boxes differ on a phone. */
const PHONE = /^(Acceptance|Board|Decision|Diagram|Gallery-strip|Tabs)\b/u;

/** One of each kind of box that scrolls sideways. */
const ROWS = [
  "a wide table",
  "many tabs",
  "Board.ui",
  "Carousel.ui",
  "Findings.ui",
  "Gallery-strip.ui",
];

let browser: Browser;
const pages = {} as Record<Screen, Page>;

beforeAll(async () => {
  const [fixture, styles] = await Promise.all([
    browserFixture(resolve(import.meta.dirname, "wheel-page.tsx"), {
      define: { __BB_PLUGIN_ID__: '"genui"', "process.env.NODE_ENV": '"test"' },
    }),
    blockCss(),
  ]);
  // The SDK's stand-ins for BB's code and diff views wrap. BB's own scroll sideways like this.
  // Its stand-in for Markdown drops line breaks, and with them the length of a long message.
  const css = `@layer theme, base, components, utilities; ${styles} ${fixture.css} ${APP}
    body { margin: 0 }
    [data-testid="bb-markdown"] { white-space: pre-wrap }
    [data-testid="bb-source-code"], [data-testid="bb-diff"] {
      margin: 0; white-space: pre; overflow: scroll clip; overscroll-behavior-x: none; scrollbar-width: none }`;
  // Without the glide, a wheel has moved everything it will by the next frame, and frames need not wait for a display.
  browser = await chromium.launch({
    args: ["--disable-smooth-scrolling", "--disable-frame-rate-limit", "--disable-gpu-vsync"],
  });
  for (const screen of screens) {
    const [width, height] = SCREENS[screen];
    const phone = screen === "phone";
    const page = await browser.newPage({
      viewport: { width, height },
      hasTouch: phone,
      isMobile: phone,
    });
    await page.exposeFunction("readGalleryFile", (path: string) =>
      loadGalleryFile(path, { raw: true }),
    );
    await page.exposeFunction("readGalleryImage", loadGalleryImage);
    await page.route("**/*", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/page.js")
        return route.fulfill({ contentType: "text/javascript", body: fixture.script });
      if (path !== "/") return route.abort();
      return route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><html class="${phone ? "" : "dark"}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style><style>${phone ? "" : THEME}</style><script src="/page.js"></script>`,
      });
    });
    await page.goto("http://genui.test/");
    await page.waitForFunction(() => "showBlock" in window);
    pages[screen] = page;
  }
}, 120_000);
afterAll(() => browser?.close());

// ── Blocks ───────────────────────────────────────────────────────────────────

async function galleryBlock(name: string): Promise<Block> {
  const source = await readGallerySpec(name);
  const files = await Promise.all(
    collectLoads(compile(source).program!).map(async (request): Promise<[string, LoadedData]> => [
      dataKey(request),
      await loadGalleryFile(request.path, request),
    ]),
  );
  return { source, files };
}

const count = (length: number) => Array.from({ length }, (_, index) => index + 1);
const call = (name: string, ...args: unknown[]) =>
  `${name}(${args.map((arg) => JSON.stringify(arg)).join(", ")})`;
const WIDE = "a long line that does not fit in the chat's column ".repeat(3);
const MANY = count(60)
  .map((line) => `line ${line}`)
  .join("\n");
const LONG = count(60)
  .map((line) => `${line} ${WIDE}`)
  .join("\n");
const DIFF = `--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1,60 @@\n${LONG.replace(/^/gmu, "+")}`;
const THREADS: ThreadsResult = {
  ok: true,
  mode: "subthreads",
  truncated: false,
  fetchedAt: 0,
  threads: [MANY, "Short"].map((text, index) => ({
    found: true,
    id: `thr_${index}`,
    title: "A thread",
    status: "idle",
    needsInput: false,
    archived: false,
    provider: { id: "codex", name: "Codex", logoUrl: null },
    project: null,
    model: null,
    reasoning: null,
    updatedAt: 0,
    lastMessage: { text: `${text}\n\nThe end.`, truncated: false },
    pending: null,
    runningWorkers: 0,
  })),
};
/** What the gallery's short examples leave out. */
const EXTREMES: Record<
  string,
  Omit<Block, "files"> & {
    /** A button to press first. */
    press?: string;
    /** Matches the box this one is about, which must be there, and the way it must scroll. */
    box?: [match: RegExp, way: "down" | "sideways" | "row"];
  }
> = {
  "a wide table": {
    box: [/table-container/u, "sideways"],
    source: call(
      "Table",
      count(14).map((n) => `Column number ${n}`),
      count(3).map((row) => count(14).map((n) => `Cell ${row}.${n}`)),
    ),
  },
  "a long table": {
    source: call(
      "Table",
      ["A", "B"],
      count(60).map((row) => [`Row ${row}`, row]),
    ),
  },
  "a table of one row": {
    source: call("Table", ["A"], [["B"]]),
    box: [/table-container/u, "row"],
  },
  "tabs that fit": {
    source: 'Tabs(["One", "Two"], [Text("1"), Text("2")])',
    box: [/tablist/u, "row"],
  },
  "long code": { source: call("Code", LONG) },
  "short code": { source: call("Code", "one()") },
  "a long diff": { source: call("Diff", DIFF) },
  "long JSON": {
    source: call("Json", Object.fromEntries(count(60).map((n) => [`key ${n}`, WIDE]))),
  },
  "a long failure": {
    source: call("Tests", [{ name: "fails", status: "fail", file: "a.test.ts", message: LONG }]),
  },
  "many tabs": {
    box: [/tablist/u, "sideways"],
    source: `Tabs(${JSON.stringify(count(14).map((n) => `Tab number ${n}`))}, [${count(14)
      .map((n) => `Text("${n}")`)
      .join(", ")}])`,
  },
  "a board with a long card": {
    box: [/max-h-60/u, "down"],
    source: call(
      "Board",
      ["todo", "in_progress", "in_review", "done", "blocked"].map((status, n) => ({
        key: `K-${n}`,
        title: "A card",
        status,
        detail: MANY.replaceAll("\n", "\n\n"),
      })),
    ),
  },
  "a long answer": {
    box: [/textarea/u, "down"],
    source: `$notes = ${JSON.stringify(MANY)}\n${"TextArea($notes)"}`,
  },
  "long evidence": {
    source: call("Acceptance", [
      {
        name: "Passes",
        status: "passed",
        method: "npm test",
        evidence: { text: LONG, label: "Log" },
      },
    ]),
  },
  "subthreads and their last messages": {
    source: "Threads()",
    threads: THREADS,
    box: [/max-h-80/u, "down"],
  },
  "the regions two pictures differ in": {
    source: await readGallerySpec("Compare.ui"),
    press: "Difference",
    box: [/min-h-6/u, "row"],
  },
};

async function open(page: Page, block: Block) {
  await page.evaluate((json) => window.showBlock(JSON.parse(json)), JSON.stringify(block));
  await settled(page);
}

/** Waits until the block has kept its height for a few frames. */
const settled = (page: Page) =>
  page.evaluate(async () => {
    let last = -1;
    for (let same = 0, left = 120; same < 2 && left > 0; left--) {
      await new Promise(requestAnimationFrame);
      const now = document.querySelector("#block")!.getBoundingClientRect().height;
      same = now === last ? same + 1 : 0;
      last = now;
    }
  });

/**
 * Opens the closed sections on screen that unfold in the chat, and the ones inside them, but no
 * menus. Says if there were any.
 */
async function unfold(page: Page): Promise<boolean> {
  let opened = false;
  for (let round = 0; round < 2; round++) {
    const clicked = await page.evaluate(() => {
      const closed = [
        ...document.querySelectorAll<HTMLElement>(
          '#block button[aria-expanded="false"]:not([aria-haspopup], [role="combobox"])',
        ),
      ]
        .filter((button) => button.checkVisibility())
        .slice(0, 12);
      for (const button of closed) button.click();
      return closed.length;
    });
    if (clicked === 0) break;
    opened = true;
    await settled(page);
  }
  return opened;
}

// ── Scrolling over them ──────────────────────────────────────────────────────

interface Place {
  /** Its `data-wheel-place`. */
  id: number;
  label: string;
  /** How far it scrolls in all. */
  down: number;
  sideways: number;
  /** It scrolls sideways and was not given a height to scroll up and down in. */
  row: boolean;
  /** As a row, it may still scroll up and down. */
  loose: boolean;
  holdsBack: boolean;
}

/**
 * Marks the places to try: the middle of the block, and of every box in it that scrolls or stops
 * the scroll from leaving it. Places marked before are left out.
 */
const findPlaces = (page: Page) =>
  page.evaluate(() => {
    const block = document.querySelector<HTMLElement>("#block")!;
    const places: Place[] = [];
    let id = document.querySelectorAll("[data-wheel-place]").length;
    const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";
    for (const element of [block, ...block.querySelectorAll<HTMLElement>("*")]) {
      if (element.dataset.wheelPlace && element !== block) continue;
      const style = getComputedStyle(element);
      const [x, y] = [scrolls(style.overflowX), scrolls(style.overflowY)];
      const holdsBack = style.overscrollBehaviorX !== "auto";
      if (element !== block && !x && !y && !holdsBack && style.overscrollBehaviorY === "auto")
        continue;
      if (element.clientWidth < 4 || element.clientHeight < 4) continue;
      element.dataset.wheelPlace ??= String(id++);
      const name =
        element.getAttribute("aria-label") ??
        element.dataset.slot ??
        element.dataset.testid ??
        element.role;
      const row =
        x &&
        style.maxHeight === "none" &&
        style.position !== "absolute" &&
        element.localName !== "textarea";
      places.push({
        id: Number(element.dataset.wheelPlace),
        label:
          element === block
            ? "the middle"
            : `${element.localName}${name ? ` "${name}"` : ""}.${[...element.classList].join(".")}`,
        down: y ? element.scrollHeight - element.clientHeight : 0,
        sideways: x ? element.scrollWidth - element.clientWidth : 0,
        row,
        loose: row && y,
        holdsBack,
      });
    }
    return places;
  });

interface Before {
  x: number;
  y: number;
  /** The chat's offset. */
  chat: number;
  /** BB's own code view, which holds a slanted wheel however short its lines are. */
  bbCode: boolean;
  /** The boxes around the point, innermost first: where each is, and how far it can go. */
  boxes: {
    top: number;
    left: number;
    up: number;
    down: number;
    /** How far it scrolls sideways in all, and has left to the right. */
    sideways: number;
    right: number;
    place: number | null;
  }[];
}

/** Brings a place to the middle of the screen, scrolled to one of its own ends if given. */
const aim = (page: Page, place: number, end?: "top" | "bottom" | "left" | "right") =>
  page.evaluate(
    ([at, side]): Before => {
      const chat = document.querySelector<HTMLElement>("#chat")!;
      const element = document.querySelector<HTMLElement>(`[data-wheel-place="${at}"]`)!;
      if (side === "top" || side === "bottom") element.scrollTop = side === "top" ? 0 : 1e6;
      if (side === "left" || side === "right") element.scrollLeft = side === "left" ? 0 : 1e6;
      const middle = () => {
        const box = element.getBoundingClientRect();
        return {
          x: Math.min(innerWidth - 2, Math.max(2, box.left + box.width / 2)),
          y: box.top + box.height / 2,
        };
      };
      chat.scrollTop += middle().y - innerHeight / 2;
      const { x, y } = middle();
      const around: HTMLElement[] = [];
      for (
        let over = document.elementFromPoint(x, y) as HTMLElement | null;
        over && over !== chat;
        over = over.parentElement
      )
        around.push(over);
      Object.assign(window, { around });
      const boxes = around.map((box) => {
        const { overflowX, overflowY } = getComputedStyle(box);
        const scrolls = (overflow: string) => overflow === "auto" || overflow === "scroll";
        const sideways = scrolls(overflowX) ? box.scrollWidth - box.clientWidth : 0;
        return {
          top: box.scrollTop,
          left: box.scrollLeft,
          up: scrolls(overflowY) ? box.scrollTop : 0,
          down: scrolls(overflowY) ? box.scrollHeight - box.clientHeight - box.scrollTop : 0,
          sideways,
          right: sideways - box.scrollLeft,
          place: box.dataset.wheelPlace ? Number(box.dataset.wheelPlace) : null,
        };
      });
      const bbCode = around.some((box) =>
        /^bb-(source-code|diff)$/u.test(box.dataset.testid ?? ""),
      );
      return { x, y, chat: chat.scrollTop, bbCode, boxes };
    },
    [place, end] as const,
  );

/** How far the chat and the boxes around the last point have gone, or nowhere by the second frame. */
const since = (page: Page, before: Before) =>
  page.evaluate(async (from) => {
    const { around } = window as unknown as { around: Element[] };
    const moved = () => ({
      chat: document.querySelector("#chat")!.scrollTop - from.chat,
      boxes: around.map(({ scrollTop, scrollLeft }, index) => ({
        top: scrollTop - from.boxes[index]!.top,
        left: scrollLeft - from.boxes[index]!.left,
      })),
    });
    for (let frame = 0; frame < 2; frame++) {
      await new Promise(requestAnimationFrame);
      const now = moved();
      if (now.chat !== 0 || now.boxes.some(({ top, left }) => top !== 0 || left !== 0)) return now;
    }
    return moved();
  }, before);

async function wheel(page: Page, at: Before, x: number, y: number) {
  await page.mouse.move(at.x, at.y);
  await page.mouse.wheel(x, y);
  return since(page, at);
}

/**
 * Scrolls one way over a place: the innermost box with more to show moves, or else the chat does.
 * The wheel is a little slanted, as a trackpad's is, where no box around can go sideways.
 */
async function scrollOver(
  page: Page,
  place: number,
  way: "down" | "up",
  end?: "top" | "bottom",
): Promise<string[]> {
  const notch = way === "down" ? NOTCH : -NOTCH;
  const before = await aim(page, place, end);
  const straight = before.bbCode || before.boxes.some((box) => box.sideways > 0);
  const moved = await wheel(page, before, straight ? 0 : Math.sign(notch), notch);
  const own = before.boxes.findIndex((box) => box[way] >= REAL);
  const from = `${straight ? "" : "slanted "}${way}${end === undefined ? "" : ` from its ${end}`}`;
  if (own === -1)
    return Math.abs(moved.chat - notch) <= 1 ? [] : [`${from}: the chat moved ${moved.chat}`];
  const problems =
    moved.chat === 0 ? [] : [`${from}: the chat moved ${moved.chat} over a box with more to show`];
  return moved.boxes[own]!.top === 0
    ? [...problems, `${from}: the box with more to show stayed`]
    : problems;
}

async function sweep(page: Page, name: string, places: Place[]): Promise<string[]> {
  const found: string[] = [];
  for (const { id, label, down, sideways, loose, holdsBack } of places) {
    const problems: string[] = [];
    // At each of its ends a box that scrolls hands the wheel on, and takes it back the other way.
    for (const end of down >= REAL ? (["top", "bottom"] as const) : [undefined])
      for (const way of ["down", "up"] as const)
        problems.push(...(await scrollOver(page, id, way, end)));
    if (loose) problems.push("it scrolls sideways, and up and down by any pixel it is too tall");
    if (sideways >= REAL) {
      if (!holdsBack) problems.push("sideways: past its edge the browser goes back a page");
      const before = await aim(page, id);
      const own = before.boxes.findIndex((box) => box.place === id);
      // Nothing inside it may take the sideways wheel first.
      if (
        own !== -1 &&
        before.boxes[own]!.right >= REAL &&
        before.boxes.slice(0, own).every((box) => box.right < 1)
      ) {
        const moved = await wheel(page, before, NOTCH, 0);
        if (moved.boxes[own]!.left <= 0) problems.push("sideways: it stayed");
        if (moved.chat !== 0) problems.push(`sideways: the chat moved ${moved.chat}`);
      }
    }
    found.push(...problems.map((problem) => `${name}, ${label}: ${problem}`));
  }
  return found;
}

/** Sweeps a block as it is drawn, and what its sections hold once they are open. */
async function sweepBlock(page: Page, name: string, block: Block, press?: string) {
  await open(page, block);
  if (press !== undefined) {
    await page.getByText(press, { exact: true }).click();
    await settled(page);
  }
  const places = await findPlaces(page);
  const found = await sweep(page, name, places);
  if (await unfold(page)) {
    const inside = await findPlaces(page);
    places.push(...inside);
    found.push(...(await sweep(page, `${name}, unfolded`, inside)));
  }
  return { found, places };
}

describe.each(screens)("the wheel, %s", (screen) => {
  it(
    screen === "wide"
      ? "scrolls the chat over every example in the gallery"
      : "scrolls the chat over the examples a phone draws differently",
    async () => {
      const found: string[] = [];
      for (const name of await listGallery()) {
        if (screen === "phone" && !PHONE.test(name)) continue;
        found.push(...(await sweepBlock(pages[screen], name, await galleryBlock(name))).found);
      }
      expect(found).toEqual([]);
    },
    SWEEP_MS,
  );

  it.each(Object.keys(EXTREMES))("scrolls the chat over %s", async (name) => {
    const { press, box, ...block } = EXTREMES[name]!;
    const { found, places } = await sweepBlock(pages[screen], name, { files: [], ...block }, press);
    expect(found).toEqual([]);
    if (box === undefined) return;
    const [match, way] = box;
    const there = places.filter(({ label }) => match.test(label));
    expect(there.map((place) => (way === "row" ? place.row : place[way] >= REAL))).toContain(true);
  });

  /** As wide as its box and no wider, so nothing here can take the sideways part. */
  it.each([
    ["a table of one row", /table-container/u],
    ["tabs that fit", /tablist/u],
  ])("scrolls the chat with a wheel slanted either way over %s", async (name, match) => {
    const page = pages[screen];
    await open(page, { files: [], ...EXTREMES[name]! });
    const box = (await findPlaces(page)).find(({ label }) => match.test(label))!;
    expect(box.sideways).toBe(0);
    for (const x of [1, -1])
      for (const y of [NOTCH, -NOTCH]) {
        const before = await aim(page, box.id);
        expect([x, y, (await wheel(page, before, x, y)).chat]).toEqual([x, y, y]);
      }
  });

  /** The boxes of these blocks that scroll sideways, and whether each holds the swipe; and every animation in them. */
  async function rows(animations: boolean, reducedMotion: "reduce" | "no-preference") {
    const page = pages[screen];
    const held: Record<string, boolean> = {};
    const playing = new Set<string>();
    await page.emulateMedia({ reducedMotion });
    for (const name of ROWS) {
      const block = EXTREMES[name] ?? (await galleryBlock(name));
      await open(page, { files: [], ...block, animations });
      await unfold(page);
      for (const { label, sideways, holdsBack } of await findPlaces(page))
        if (sideways >= REAL) held[`${name}, ${label}`] = holdsBack;
      const names = await page.evaluate(() =>
        [...document.querySelectorAll("#block *")].flatMap((element) =>
          ["", "::before", "::after"].map(
            (part) => getComputedStyle(element, part || null).animationName,
          ),
        ),
      );
      for (const animation of names) playing.add(animation);
    }
    await page.emulateMedia({ reducedMotion: null });
    return { held, playing: [...playing] };
  }

  it("holds a sideways swipe with animations on, and when the setting stops every other one", async () => {
    const on = await rows(true, "no-preference");
    expect(Object.keys(on.held).length).toBeGreaterThanOrEqual(ROWS.length);
    expect(Object.values(on.held)).not.toContain(false);
    for (const motion of ["no-preference", "reduce"] as const) {
      const off = await rows(false, motion);
      expect(off.held).toEqual(on.held);
      expect(
        off.playing.filter((name) => !/^(none|[a-z0-9-]+-hold-sideways)$/u.test(name)),
      ).toEqual([]);
    }
    expect((await rows(true, "reduce")).held).toEqual(on.held);
  });

  /** Chromium gives a slanted wheel to a box that can go that way, and holding the swipe back ends it there. */
  it("leaves a slanted wheel with a wide table, at its ends too", async () => {
    const page = pages[screen];
    await open(page, { files: [], ...EXTREMES["a wide table"]! });
    const table = (await findPlaces(page)).find(({ sideways }) => sideways >= REAL)!;
    const slanted = async (end: "left" | "right", x: number) => {
      const before = await aim(page, table.id, end);
      const moved = await wheel(page, before, x, NOTCH);
      return [
        moved.chat,
        moved.boxes[before.boxes.findIndex(({ place }) => place === table.id)]!.left,
      ];
    };
    expect(await slanted("left", 1)).toEqual([0, 1]);
    expect(await slanted("left", -1)).toEqual([0, 0]);
    expect(await slanted("right", 1)).toEqual([0, 0]);
    expect(await slanted("right", -1)).toEqual([0, -1]);
  });
});

/** A finger on a phone, whose drags Chromium turns into scrolling itself. */
describe("a finger, phone", () => {
  /** What a drag covers before it counts as one, and a little more. */
  const SLOP = 40;
  /** The chat's and the box's offsets once the finger has gone `x`, `y` over the middle of `selector`. */
  async function drag(selector: string, x: number, y: number) {
    const page = pages.phone;
    await page.bringToFront(); // a page behind another takes no touches
    await findPlaces(page);
    const place = await page.evaluate(
      (found) => Number(document.querySelector<HTMLElement>(found)!.dataset.wheelPlace),
      selector,
    );
    const before = await aim(page, place);
    const session = await page.context().newCDPSession(page);
    const touch = (type: "touchStart" | "touchMove" | "touchEnd", part: number) =>
      session.send("Input.dispatchTouchEvent", {
        type,
        touchPoints:
          type === "touchEnd" ? [] : [{ x: before.x + x * part, y: before.y + y * part }],
      });
    await touch("touchStart", 0);
    for (const step of count(10)) await touch("touchMove", step / 10);
    await page.waitForTimeout(150); // held still, so the lift throws nothing
    await touch("touchEnd", 1);
    await session.detach();
    const moved = await since(page, before);
    const own = before.boxes.findIndex((box) => box.place === place);
    return { chat: moved.chat, box: moved.boxes[own]! };
  }

  it("moves the chat up and down over a wide table, and the table sideways", async () => {
    await open(pages.phone, { files: [], ...EXTREMES["a wide table"] });
    const table = '[data-slot="table-container"]';
    for (const way of [1, -1]) {
      const down = await drag(table, 0, way * 200);
      expect(Math.abs(down.chat + way * 200)).toBeLessThan(SLOP);
      expect(down.box).toEqual({ top: 0, left: 0 });
      // A finger is never quite straight.
      const slanted = await drag(table, 20, way * 200);
      expect(Math.abs(slanted.chat + way * 200)).toBeLessThan(SLOP);
      expect(slanted.box).toEqual({ top: 0, left: 0 });
    }
    const sideways = await drag(table, -150, 0);
    expect(sideways.chat).toBe(0);
    expect(Math.abs(sideways.box.left - 150)).toBeLessThan(SLOP);
  });
});
