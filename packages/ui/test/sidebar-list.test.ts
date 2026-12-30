import { browserScript } from "@bb-plugins/testing/browser";
/**
 * The sidebar list in Chromium, under the real Tailwind and its own stylesheet:
 * the columns, heights, keys, focus, folds and touch targets every sidebar
 * built from it shares. The numbers are the main sidebar's.
 */
import { createRequire } from "node:module";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { compile } from "tailwindcss";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";

const COLORS = {
  sidebar: "rgb(10, 10, 10)",
  "sidebar-foreground": "rgb(150, 150, 150)",
  "sidebar-accent": "rgb(30, 30, 30)",
  "sidebar-accent-foreground": "rgb(240, 240, 240)",
  "muted-foreground": "rgb(140, 140, 140)",
  "surface-selected": "rgb(50, 50, 50)",
  "state-active": "rgb(60, 60, 60)",
  ring: "rgb(0, 0, 200)",
};
const { resolve } = createRequire(import.meta.url);
let browser: Browser;
let script: string;
let css: string;

beforeAll(async () => {
  script = await browserScript(new URL("./fixtures/sidebar-entry.tsx", import.meta.url).pathname, {
    minify: true,
    stub: {
      specifier: "@get-bb/plugin-sdk/app",
      source: `import { createElement } from "react";
              export const experimental_Icon = ({ name }) => createElement("svg", { "data-icon": name });`,
    },
  });
  const tailwind = await compile('@import "tailwindcss";', {
    loadStylesheet: async (id, base) => {
      const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  const source = ["../src/sidebar-list.tsx", "./fixtures/sidebar-entry.tsx"]
    .map((file) => readFileSync(new URL(file, import.meta.url), "utf8"))
    .join("\n");
  css = [
    tailwind.build(source.match(/[\w:[\]./-]+/g) ?? []),
    ...["controls.css", "sidebar-list.css"].map((file) =>
      readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"),
    ),
    `:root { --radius: 8px; --radius-lg: 8px; --text-sm: 13px; --text-xs: 12px;
      ${Object.entries(COLORS)
        .map(([name, color]) => `--${name}: ${color};`)
        .join("")} }
     #root { display: flex; width: 320px; height: 600px; }`,
  ].join("\n");
  browser = await chromium.launch();
}, 120_000);
afterAll(() => browser?.close());

const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 700 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 700 },
  hasTouch: true,
  isMobile: true,
};

/** A wide touch screen: the desktop's columns, with `data-touch`. */
const TOUCH: BrowserContextOptions = { ...DESKTOP, hasTouch: true, isMobile: true };

async function open(
  options: BrowserContextOptions,
  run: (page: Page) => Promise<void>,
  alone = false,
) {
  const context = await browser.newContext({ reducedMotion: "reduce", ...options });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><div id="root"${alone ? " data-alone" : ""}></div>`,
    );
    await page.addScriptTag({ content: script });
    await page.getByRole("link", { name: alone ? "Icon 0" : "Top" }).waitFor();
    await run(page);
  } finally {
    await context.close();
  }
}

/** A row's parts, in px from the row's left edge. */
const measure = (page: Page, label: string) =>
  page.evaluate((name) => {
    const stop = document.querySelector(`[data-sidebar-row] > [aria-label="${name}"]`)!;
    const row = stop.closest("[data-sidebar-row]")!;
    const box = row.getBoundingClientRect();
    const left = (selector: string) => {
      const found = row.querySelector(selector);
      return found ? found.getBoundingClientRect().left - box.left : null;
    };
    const text = document.createRange();
    text.selectNodeContents(
      [...row.children].find((child) => child.textContent === name && child !== stop)!,
    );
    return {
      height: box.height,
      width: box.width,
      chevron: left('[data-icon="ChevronDown"]'),
      icon: left('[data-icon=""]'),
      iconSize: row.querySelector('[data-icon=""]')?.getBoundingClientRect().width ?? null,
      title: text.getBoundingClientRect().left - box.left,
      size: getComputedStyle(row).fontSize,
    };
  }, label);

const focused = (page: Page) =>
  page.evaluate(
    () => document.activeElement!.getAttribute("aria-label") ?? document.activeElement!.textContent,
  );
const press = async (page: Page, ...keys: string[]) => {
  for (const key of keys) await page.keyboard.press(key);
  return focused(page);
};
const link = (page: Page, name: string) => page.getByRole("link", { name, exact: true });

describe("columns", () => {
  for (const { name, options, height, size, iconSize, first, one, two, plain } of [
    {
      name: "desktop",
      options: DESKTOP,
      height: 32,
      size: "13px",
      iconSize: 12,
      first: { icon: 10, title: 32 },
      one: { chevron: 10, icon: 30, title: 48 },
      two: { chevron: 30, icon: 46, title: 64 },
      plain: { one: { chevron: 30, title: 48 }, two: { chevron: 46, title: 64 } },
    },
    {
      name: "phone",
      options: PHONE,
      height: 44,
      size: "12px",
      iconSize: 16,
      first: { icon: 12, title: 40 },
      one: { chevron: 12, icon: 32, title: 56 },
      two: { chevron: 32, icon: 48, title: 72 },
      plain: { one: { chevron: 32, title: 56 }, two: { chevron: 48, title: 72 } },
    },
  ]) {
    test(name, () =>
      open(options, async (page) => {
        await page.getByRole("button", { name: "Open Branch" }).click();
        expect(await measure(page, "Top")).toMatchObject({
          chevron: null,
          ...first,
          height,
          size,
          iconSize,
        });
        expect(await measure(page, "Branch")).toMatchObject({ ...one, height, size, iconSize });
        expect(await measure(page, "Child")).toMatchObject({ icon: null, title: two.title });
        expect(await measure(page, "Folder")).toMatchObject({ ...two, height });
        // Without an icon the chevron stands where the icon would.
        await page.getByRole("button", { name: "Plain" }).click();
        expect(await measure(page, "Plain")).toMatchObject({ icon: null, ...plain.one });
        expect(await measure(page, "Inner")).toMatchObject({ icon: null, ...plain.two });
      }),
    );
  }
});

for (const [name, options, [level0, level1]] of [
  [
    "desktop",
    DESKTOP,
    [
      { icon: 10, title: 32 },
      { icon: 30, title: 48 },
    ],
  ],
  [
    "a wide touch screen",
    TOUCH,
    [
      { icon: 10, title: 32 },
      { icon: 30, title: 48 },
    ],
  ],
  [
    "a phone",
    PHONE,
    [
      { icon: 12, title: 40 },
      { icon: 32, title: 56 },
    ],
  ],
] as const) {
  test(`a row without an item around it keeps its columns on ${name}`, () =>
    open(
      options,
      async (page) => {
        for (const [level, { icon, title }] of [level0, level1].entries()) {
          const at = (label: string) => measure(page, `${label} ${level}`);
          expect(await at("Icon")).toMatchObject({ chevron: null, icon, title });
          expect(await at("Bare")).toMatchObject({ chevron: icon, icon: null, title });
          // The first level's column is the furthest out.
          expect(await at("Both")).toMatchObject({ chevron: level0.icon, icon, title });
        }
        if (options === DESKTOP) return;
        for (const label of ["Bare 0", "Bare 1", "Both 1"]) {
          const button = (await page.getByRole("button", { name: `Open ${label}` }).boundingBox())!;
          expect(button.width, label).toBe(44);
          expect(button.x, label).toBeGreaterThanOrEqual(
            (await link(page, label).boundingBox())!.x,
          );
        }
      },
      true,
    ));
}

test("the line down a branch's side runs in the column of its icon, or of its bare arrow", () =>
  open(DESKTOP, async (page) => {
    await page.getByRole("button", { name: "Open Branch" }).click();
    await page.getByRole("button", { name: "Folder" }).click();
    await page.getByRole("button", { name: "Plain" }).click();
    const line = (name: string) =>
      link(page, name).evaluate((stop) => getComputedStyle(stop.closest("li")!, "::before").left);
    expect(await line("Child")).toBe("36px");
    expect(await line("Deep")).toBe("52px");
    expect(await line("Inner")).toBe("36px");
  }));

for (const [name, options] of [
  ["a phone", PHONE],
  ["a wide touch screen", TOUCH],
] as const) {
  test(`an arrow on ${name} takes 44px, and no more than 4px of the title`, () =>
    open(options, async (page) => {
      await page.getByRole("button", { name: "Plain" }).click();
      for (const label of ["Branch", "Inner"]) {
        const button = (await page.getByRole("button", { name: `Open ${label}` }).boundingBox())!;
        const row = (await link(page, label).boundingBox())!;
        expect(button.width).toBe(44);
        expect(button.x).toBeGreaterThanOrEqual(row.x);
        const { title } = await measure(page, label);
        expect(button.x + button.width - row.x - title).toBeLessThanOrEqual(4);
      }
    }));
}

test("labels start where the rail beside the list says", () =>
  open(DESKTOP, async (page) => {
    const starts = async (content: string) => {
      await page.evaluate(
        (value) => document.body.style.setProperty("--sidebar-content-start", value),
        content,
      );
      const list = (await page.getByRole("navigation").boundingBox())!.x;
      const row = (await link(page, "Row 1").boundingBox())!.x - list;
      return { row, title: row + (await measure(page, "Row 1")).title };
    };
    expect(await starts("8px")).toEqual({ row: 0, title: 48 });
    expect(await starts("14px")).toEqual({ row: 6, title: 54 });
    // bb's framed macOS window leaves a pixel less: the row stays inside the clip.
    expect(await starts("7px")).toEqual({ row: 0, title: 47 });
  }));

test("a wide touch screen gets 44px rows in the desktop's columns", () =>
  open(TOUCH, async (page) => {
    expect(await measure(page, "Branch")).toMatchObject({ height: 44, icon: 30, title: 48 });
  }));

test("rows keep a 4px gap and headers a label 8px in", () =>
  open(DESKTOP, async (page) => {
    const top = async (name: string) => (await link(page, name).boundingBox())!.y;
    expect((await top("Row 1")) - (await top("Row 0"))).toBe(36);
    const header = page.getByRole("button", { name: "First" });
    const label = header.getByText("First");
    const box = (await header.boundingBox())!;
    expect(box.height).toBe(32);
    const text = await label.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect().left;
    });
    expect(text - box.x).toBe(8);
  }));

test("arrows, Home and End go through headers and rows, and fold what they are on", () =>
  open(DESKTOP, async (page) => {
    await link(page, "Top").focus();
    expect(await press(page, "ArrowDown")).toBe("First");
    expect(await press(page, "ArrowDown")).toBe("Branch");
    // Right opens a row beside its page's link, then goes in; Left goes back out, then closes it.
    expect(await press(page, "ArrowRight")).toBe("Branch");
    expect(await press(page, "ArrowRight")).toBe("Child");
    expect(await press(page, "ArrowRight")).toBe("Child");
    expect(await press(page, "ArrowDown", "ArrowRight", "ArrowRight")).toBe("Deep");
    expect(await press(page, "ArrowLeft")).toBe("Folder");
    expect(await press(page, "ArrowLeft", "ArrowLeft")).toBe("Branch");
    expect(await press(page, "ArrowLeft")).toBe("Branch");
    await expectGone(page, "Child");
    expect(await press(page, "ArrowLeft")).toBe("First");
    expect(await press(page, "ArrowLeft", "ArrowDown")).toBe("Second");
    expect(await press(page, "End")).toBe("Row 29");
    expect(await press(page, "ArrowDown")).toBe("Row 29");
    expect(await press(page, "Home")).toBe("Top");
    expect(await press(page, "ArrowUp")).toBe("Top");
  }));

/** The middle of a row's chevron, and what the pointer meets there. */
const arrow = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true }).evaluate((stop) => {
    const glyph = stop.closest("[data-sidebar-row]")!.querySelector('[data-icon="ChevronDown"]')!;
    const box = glyph.getBoundingClientRect();
    const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
    return { x, y, cursor: getComputedStyle(document.elementFromPoint(x, y)!).cursor };
  });

for (const [how, options] of [
  ["click", DESKTOP],
  ["tap", PHONE],
] as const) {
  test(`a ${how} on the arrow of a row that only folds opens and closes it`, () =>
    open(options, async (page) => {
      await page.getByRole("button", { name: "Open Branch" }).click();
      for (const shown of [1, 0]) {
        const { x, y, cursor } = await arrow(page, "Folder");
        expect(cursor).toBe("pointer");
        if (how === "tap") await page.touchscreen.tap(x, y);
        else await page.mouse.click(x, y);
        await page.waitForFunction(
          (count) => document.querySelectorAll('[data-page="deep"]').length === count,
          shown,
          { timeout: 2000 },
        );
      }
    }));
}

test("a header ends where the rows under it end, with buttons or without", () =>
  open(DESKTOP, async (page) => {
    const right = async (role: "link" | "button", name: string) => {
      const box = (await page.getByRole(role, { name, exact: true }).boundingBox())!;
      return box.x + box.width;
    };
    const row = await right("link", "Row 0");
    expect(await right("button", "Second")).toBe(row);
    // An icon button keeps 4px at the end, as its hover fill is smaller than a row's.
    expect(await right("button", "Add")).toBe(row - 4);
  }));

const expectGone = async (page: Page, name: string) =>
  expect(await link(page, name).count()).toBe(0);

test("keys with a modifier and keys from a field pass through", () =>
  open(DESKTOP, async (page) => {
    await link(page, "Top").focus();
    expect(await press(page, "Shift+ArrowDown", "Control+End", "Alt+ArrowDown")).toBe("Top");
    await page.getByRole("textbox", { name: "Field" }).focus();
    expect(await press(page, "ArrowUp", "Home")).toBe("Field");
  }));

test("a row reached by key is ringed, and clear of the pinned header", () =>
  open(DESKTOP, async (page) => {
    await link(page, "Row 20").focus();
    for (let index = 0; index < 14; index++) await page.keyboard.press("ArrowUp");
    expect(await focused(page)).toBe("Row 6");
    const row = link(page, "Row 6");
    expect(await row.evaluate((element) => getComputedStyle(element).outline)).toContain(
      COLORS.ring,
    );
    const header = (await page.getByRole("button", { name: "Second" }).boundingBox())!;
    expect((await row.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height);
  }));

test("fills: hover and selected take the sidebar's tokens, a press takes none", () =>
  open(DESKTOP, async (page) => {
    await page.getByRole("button", { name: "Open Branch" }).click();
    const fill = (name: string) =>
      link(page, name).evaluate(
        (element) => getComputedStyle(element.parentElement!).backgroundColor,
      );
    expect(await fill("Child")).toBe(COLORS["surface-selected"]);
    await link(page, "Child").hover();
    expect(await fill("Child")).toBe(COLORS["surface-selected"]);
    await link(page, "Row 0").hover();
    expect(await fill("Row 0")).toBe(COLORS["sidebar-accent"]);
    await page.mouse.down();
    expect(await fill("Row 0")).toBe(COLORS["sidebar-accent"]);
    const own = await link(page, "Row 0").evaluate(
      (element) => getComputedStyle(element).backgroundColor,
    );
    expect(own).toBe("rgba(0, 0, 0, 0)");
  }));

test("a row that can't be used takes keys and its tooltip, but no hover fill", () =>
  open(DESKTOP, async (page) => {
    const off = page.getByRole("button", { name: "Off" });
    await off.hover();
    const look = await off.evaluate((element) => {
      const row = getComputedStyle(element.parentElement!);
      return {
        fill: row.backgroundColor,
        color: row.color,
        cursor: getComputedStyle(element).cursor,
      };
    });
    expect(look).toEqual({
      fill: "rgba(0, 0, 0, 0)",
      color: COLORS["muted-foreground"],
      cursor: "default",
    });
    await off.focus();
    expect(await press(page, "ArrowDown", "ArrowUp")).toBe("Off");
  }));

test("a row's own tooltip outlives its label being measured and resized", () =>
  open(DESKTOP, async (page) => {
    const row = page.getByRole("link", { name: /still$/ });
    // The other long label's tooltip says that measuring has run.
    await page.waitForFunction(() => document.querySelector('a[title^="A name"]') !== null);
    for (const width of ["900px", "320px"]) {
      await page.evaluate((next) => {
        document.getElementById("root")!.style.width = next;
        return new Promise((done) => requestAnimationFrame(() => setTimeout(done)));
      }, width);
      expect(await row.getAttribute("title")).toBe("Its own tooltip");
    }
    expect(await page.getByRole("button", { name: "Off" }).getAttribute("title")).toBe(
      "Not here yet",
    );
  }));

test("an action that shows on hover shows for keys too, and always on a touch screen", async () => {
  const shown = (page: Page) =>
    page
      .getByRole("button", { name: "Remove" })
      .evaluate((element) => getComputedStyle(element).opacity);
  await open(DESKTOP, async (page) => {
    expect(await shown(page)).toBe("0");
    await page.getByRole("link", { name: /still$/ }).hover();
    expect(await shown(page)).toBe("1");
    await page.mouse.move(0, 0);
    expect(await shown(page)).toBe("0");
    await page.getByRole("button", { name: "Remove" }).focus();
    expect(await shown(page)).toBe("1");
  });
  for (const options of [PHONE, TOUCH])
    await open(options, async (page) => expect(await shown(page)).toBe("1"));
});

test("a long label stays on one line, fades, and says itself in a tooltip", () =>
  open(DESKTOP, async (page) => {
    const long = page.getByRole("link", { name: /^A name.*size$/ });
    await page.waitForFunction(() => document.querySelector('a[title^="A name"]') !== null);
    expect(await long.getAttribute("title")).toMatch(/at every size$/);
    expect(await link(page, "Top").getAttribute("title")).toBeNull();
    const row = await long.evaluate((element) => {
      const label = element.parentElement!.querySelector<HTMLElement>("[data-overflowing]")!;
      return {
        height: element.parentElement!.offsetHeight,
        mask: getComputedStyle(label).maskImage,
        clear:
          label.getBoundingClientRect().right <=
          element.parentElement!.querySelector("[data-end]")!.getBoundingClientRect().left,
      };
    });
    expect(row).toMatchObject({ height: 32, clear: true });
    expect(row.mask).toContain("linear-gradient");
  }));

test("a phone's targets are 44px: rows, chevrons, headers, actions and Retry", () =>
  open(PHONE, async (page) => {
    // The controls' own boxes, inside their row or header: what scripts/phone-layout.ts reads.
    const hit = (role: "link" | "button", name: string) =>
      page.getByRole(role, { name, exact: true }).evaluate((element) => {
        const box = element.getBoundingClientRect();
        const row = element.closest("[data-sidebar-row]")?.getBoundingClientRect() ?? box;
        return [box.width, box.height, box.left - row.left];
      });
    await page.getByRole("button", { name: "Open Branch" }).click();
    for (const [role, name] of [
      ["link", "Top"],
      ["button", "Close Branch"],
      ["button", "Folder"],
      ["button", "First"],
      ["button", "Add"],
      ["button", "4 more"],
      ["button", "Retry"],
    ] as const) {
      const [width, height, inside] = await hit(role, name);
      expect(width, `${name} width`).toBeGreaterThanOrEqual(44);
      expect(height, `${name} height`).toBeGreaterThanOrEqual(44);
      expect(inside, `${name} starts in its row`).toBeGreaterThanOrEqual(0);
    }
  }));

test("a branch slides open and its chevron turns with it", () =>
  open({ ...DESKTOP, reducedMotion: "no-preference" }, async (page) => {
    const frames = await page.evaluate(async () => {
      const toggle = document.querySelector<HTMLElement>('[aria-label="Open Branch"]')!;
      toggle.click();
      const next = () => new Promise((resolve) => requestAnimationFrame(resolve));
      await next();
      const panel = document.getElementById(toggle.getAttribute("aria-controls")!)!;
      // The pinned headers' fades run on scroll, not on time.
      const timed = document
        .getAnimations()
        .filter((animation) => animation.timeline === document.timeline);
      const running = timed.map(
        (animation) => (animation.effect as KeyframeEffect).getTiming().duration as number,
      );
      await Promise.all(timed.map((animation) => animation.finished));
      await next();
      return { running, height: panel.getBoundingClientRect().height };
    });
    // The fade, the slide and the chevron's turn.
    expect([...frames.running].sort((a, b) => a - b)).toEqual([150, 170, 170]);
    expect(frames.height).toBe(72);
  }));

test("a pinned header lets no row show above it, beside the drawn thumb", () =>
  open(DESKTOP, async (page) => {
    await link(page, "Row 25").scrollIntoViewIfNeeded();
    const list = (await page.getByRole("navigation").boundingBox())!;
    const header = (await page.getByRole("button", { name: "Second" }).boundingBox())!;
    expect(header.y - list.y).toBe(8);
    // No native bar: the rows keep their width beside the drawn thumb.
    const scroller = await page.evaluate(() => {
      const element = document.querySelector<HTMLElement>(".overflow-y-auto")!;
      return element.offsetWidth - element.clientWidth;
    });
    expect(scroller).toBe(0);
    const thumb = page.locator('[data-overflow="true"] > *');
    await page.getByRole("navigation").hover();
    await page.waitForFunction(
      (element) => getComputedStyle(element).opacity === "1",
      await thumb.elementHandle(),
    );
  }));

test("Retry answers a click", () =>
  open(DESKTOP, async (page) => {
    await page.getByRole("button", { name: "Retry" }).click();
    await page.getByText("Asked again").waitFor({ timeout: 2000 });
    expect(await page.getByRole("button", { name: "Retry" }).count()).toBe(0);
  }));
