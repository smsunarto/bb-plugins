import { browserScript } from "@bb-plugins/testing/browser";
/**
 * Menus, submenus, right-click menus, popovers and select lists in a window too short for them,
 * measured in Chromium with real Tailwind CSS and native scrollbars on: the box ends 8px inside the
 * window, its last row can be reached, and a box away from the edges does not move.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { compile } from "tailwindcss";
import { chromium, type Browser, type Page } from "playwright-core";

const WINDOW = { width: 1440, height: 300 };
const GAP = 8;
const overlays = ["menu", "submenu", "right-click menu", "popover", "select"];
/** The limits a test puts on an overlay as its caller. */
const CALLER_CLASSES = ["max-h-[120px]", "overflow-visible"];
const OVERLAY_SOURCES = [
  "../src/overlay-scroll.ts",
  "../src/overlay-trigger.ts",
  "../src/responsive-overlay.tsx",
  "../src/context-menu.tsx",
  "../src/dropdown-menu.tsx",
  "../src/popover.tsx",
  "../src/select.tsx",
  "../src/dialog.tsx",
  "../src/button.tsx",
  "./fixtures/overlay-scroll-entry.tsx",
];

let browser: Browser;
let markup: string;
const pages = new Map<string, Page>();

beforeAll(async () => {
  const script = await browserScript(
    new URL("./fixtures/overlay-scroll-entry.tsx", import.meta.url).pathname,
    {
      stub: { specifier: "./icon", source: "export const Icon = () => null;" },
    },
  );
  markup = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${await css()}</style><body><div id="root"></div><script type="module">${script.replaceAll("</script", "<\\/script")}</script></body>`;

  browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
}, 120_000);

afterAll(async () => {
  pages.clear();
  await browser?.close();
});

/** Tailwind for every class the overlay kit names. */
async function css(): Promise<string> {
  const names = new Set([...CALLER_CLASSES, "block", "h-8"]);
  for (const file of OVERLAY_SOURCES)
    for (const [name] of readFileSync(new URL(file, import.meta.url), "utf8").matchAll(
      /[^\s"'`]+/g,
    ))
      names.add(name);
  const path = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const compiler = await compile('@import "tailwindcss";', {
    loadStylesheet: async () => ({
      path,
      base: process.cwd(),
      content: readFileSync(path, "utf8"),
    }),
  });
  return compiler.build([...names]);
}

/** Reuses one page per fixture URL/viewport, opening and closing `overlay` around `run`. */
async function withOpen(
  overlay: string,
  options: {
    rows: number;
    at?: "top" | "middle" | "bottom";
    class?: string;
    padding?: number;
    viewport?: typeof WINDOW;
  },
  run: (page: Page) => Promise<void>,
) {
  const viewport = options.viewport ?? WINDOW;
  const query = new URLSearchParams({ rows: String(options.rows), at: options.at ?? "top" });
  if (options.class) query.set("class", options.class);
  if (options.padding !== undefined) query.set("padding", String(options.padding));
  const key = `${viewport.width}x${viewport.height}?${query}`;
  let page = pages.get(key);
  if (!page) {
    page = await browser.newPage({ viewport });
    await page.route("http://overlays.test/**", (route) =>
      route.fulfill({ contentType: "text/html", body: markup }),
    );
    await page.goto(`http://overlays.test/?${query}`);
    await page.getByRole("combobox").waitFor();
    pages.set(key, page);
  }
  const trigger =
    overlay === "select"
      ? page.getByRole("combobox")
      : page.getByText(overlay, { exact: true }).first();
  await trigger.click({ button: overlay === "right-click menu" ? "right" : "left" });
  if (overlay === "submenu") {
    await page.getByText("More").focus();
    await page.keyboard.press("ArrowRight");
  }
  await page.locator("[data-content]").waitFor();
  await settled(page);
  try {
    await run(page);
  } finally {
    if (viewport.width < 768) {
      await page.close();
      pages.delete(key);
    } else {
      for (let attempt = 0; attempt < 2; attempt++) {
        if ((await page.locator("[data-content]").count()) === 0) break;
        await page.keyboard.press("Escape");
        await page
          .locator("[data-content]")
          .waitFor({ state: "detached", timeout: 250 })
          .catch(() => {});
      }
      if ((await page.locator("[data-content]").count()) > 0) {
        await page.close();
        pages.delete(key);
      }
    }
  }
}

/** Two frames: Radix has placed the box. */
const settled = (page: Page) =>
  page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );

/** The open box, its last row and the width a native scrollbar takes from the rows. */
const measure = (page: Page) =>
  page.evaluate(() => {
    const box = document.querySelector<HTMLElement>("[data-content]")!;
    const scroller = box.querySelector<HTMLElement>("[data-radix-select-viewport]") ?? box;
    const rows = [...box.querySelectorAll("[role=menuitem], [role=option], button")];
    const edges = ({ top, right, bottom, height }: DOMRect) => ({ top, right, bottom, height });
    return {
      box: edges(box.getBoundingClientRect()),
      last: edges(rows.at(-1)!.getBoundingClientRect()),
      scrolls: scroller.scrollHeight > scroller.clientHeight,
      nativeBar: scroller.offsetWidth - scroller.clientWidth,
      overflow: getComputedStyle(box).overflow,
    };
  });

describe.each(overlays)("a long %s", (overlay) => {
  test.each(["top", "bottom"] as const)(
    "opened from the window's %s ends 8px inside it, and the wheel reaches its last row",
    async (at) => {
      await withOpen(overlay, { rows: 40, at }, async (page) => {
        const open = await measure(page);
        expect(open.box.top).toBeGreaterThanOrEqual(GAP);
        expect(open.box.bottom).toBeLessThanOrEqual(WINDOW.height - GAP);
        expect(open.scrolls).toBe(true);
        expect(open.nativeBar).toBe(0);
        expect(open.last.bottom).toBeGreaterThan(open.box.bottom);

        const { x, width } = (await page.locator("[data-content]").boundingBox())!;
        await page.mouse.move(x + width / 2, (open.box.top + open.box.bottom) / 2);
        await page.mouse.wheel(0, 5000);
        await page.waitForFunction(
          (bottom) => {
            const box = document.querySelector<HTMLElement>("[data-content]");
            const rows = box
              ? [...box.querySelectorAll("[role=menuitem], [role=option], button")]
              : [];
            const last = rows.at(-1);
            return last !== undefined && last.getBoundingClientRect().bottom <= bottom;
          },
          open.box.bottom,
          { timeout: 3_000 },
        );
        expect((await measure(page)).last.bottom).toBeLessThanOrEqual(open.box.bottom);
      });
    },
    30_000,
  );

  test("shows its last row to the keyboard", async () => {
    await withOpen(overlay, { rows: 40 }, async (page) => {
      if (overlay === "popover") await page.getByText("Row 39", { exact: true }).focus();
      await page.keyboard.press(overlay === "popover" ? "Tab" : "End");
      await page.waitForFunction(
        () => {
          if (document.activeElement?.textContent !== "Row 40") return false;
          const box = document.querySelector<HTMLElement>("[data-content]")!;
          const rows = [...box.querySelectorAll("[role=menuitem], [role=option], button")];
          return rows.at(-1)!.getBoundingClientRect().bottom <= box.getBoundingClientRect().bottom;
        },
        undefined,
        { timeout: 3_000 },
      );
      const { box, last } = await measure(page);
      expect(await page.evaluate(() => document.activeElement?.textContent)).toBe("Row 40");
      expect(last.bottom).toBeLessThanOrEqual(box.bottom);
    });
  }, 30_000);

  test("keeps a caller's own height", async () => {
    await withOpen(overlay, { rows: 40, class: "max-h-[120px]" }, async (page) => {
      expect((await measure(page)).box.height).toBe(120);
    });
  }, 30_000);
});

test("a right-click menu that fits ends 8px off the window's bottom", async () => {
  await withOpen("right-click menu", { rows: 3, at: "bottom" }, async (page) => {
    const { box, scrolls } = await measure(page);
    expect(scrolls).toBe(false);
    expect(box.bottom).toBe(WINDOW.height - GAP);
  });
}, 30_000);

test("a caller's own distance to the edge wins", async () => {
  await withOpen("right-click menu", { rows: 3, at: "bottom", padding: 4 }, async (page) => {
    expect((await measure(page)).box.bottom).toBe(WINDOW.height - 4);
  });
}, 30_000);

test.each(["menu", "right-click menu"])(
  "a %s away from the edges sits where it would without the 8px",
  async (overlay) => {
    const boxes: unknown[] = [];
    for (const padding of [undefined, 0])
      await withOpen(overlay, { rows: 3, at: "middle", padding }, async (page) => {
        boxes.push(await measure(page));
      });
    expect(boxes[0]).toEqual(boxes[1]);
  },
  30_000,
);

test.each([3, 40])(
  "a menu of %d rows stays against the window's side",
  async (rows) => {
    await withOpen("menu", { rows }, async (page) => {
      expect((await measure(page)).box.right).toBe(WINDOW.width);
    });
  },
  30_000,
);

test("a caller can draw outside the box", async () => {
  await withOpen("popover", { rows: 3, class: "overflow-visible" }, async (page) => {
    expect((await measure(page)).overflow).toBe("visible");
  });
}, 30_000);

test.each(["menu", "popover"])(
  "a phone's %s sheet takes no limit from here",
  async (overlay) => {
    const viewport = { width: 390, height: 844 };
    await withOpen(overlay, { rows: 3, viewport }, async (page) => {
      const sheet = await page.locator("[data-content]").evaluate((element) => ({
        maxHeight: getComputedStyle(element).maxHeight,
        floats: element.closest("[data-radix-popper-content-wrapper]") !== null,
      }));
      expect(sheet).toEqual({ maxHeight: "none", floats: false });
    });
  },
  30_000,
);
