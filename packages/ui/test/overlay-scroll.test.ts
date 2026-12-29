/**
 * Menus, submenus, right-click menus, popovers and select lists in a window too short for them,
 * measured in Chromium with real Tailwind CSS and native scrollbars on: the box ends 8px inside the
 * window, its last row can be reached, and a box away from the edges does not move.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { build, Glob } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { compile } from "tailwindcss";
import { chromium, type Browser, type Page } from "playwright-core";

const WINDOW = { width: 1440, height: 300 };
const GAP = 8;
const overlays = ["menu", "submenu", "right-click menu", "popover", "select"];
/** The limits a test puts on an overlay as its caller. */
const CALLER_CLASSES = ["max-h-[120px]", "overflow-visible"];

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;

beforeAll(async () => {
  const built = await build({
    entrypoints: [new URL("./fixtures/overlay-scroll-entry.tsx", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        // bb's page supplies the icon set; the rows here have no use for it.
        name: "no-icons",
        setup(builder) {
          builder.onResolve({ filter: /^\.\/icon$/ }, () => ({ path: "icon", namespace: "stub" }));
          builder.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: "export const Icon = () => null;",
            loader: "js",
          }));
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, "overlay fixture build failed");
  const script = await built.outputs.find((output) => output.path.endsWith(".js"))!.text();
  const page = `<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><style>${await css()}</style><body><div id="root"></div><script type="module">${script.replaceAll("</script", "<\\/script")}</script></body>`;
  server = Bun.serve({
    port: 0,
    fetch: () => new Response(page, { headers: { "content-type": "text/html" } }),
  });
  browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  await server?.stop(true);
});

/** Tailwind for every class the kit names. */
async function css(): Promise<string> {
  const src = new URL("../src/", import.meta.url).pathname;
  const names = new Set([...CALLER_CLASSES, "block", "h-8"]);
  for (const file of new Glob("**/*.{ts,tsx}").scanSync(src))
    for (const [name] of readFileSync(src + file, "utf8").matchAll(/[^\s"'`]+/g)) names.add(name);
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

/** Opens `overlay` in a page of its own, which `run` then drives. */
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
  const page = await browser.newPage({ viewport: options.viewport ?? WINDOW });
  try {
    const query = new URLSearchParams({ rows: String(options.rows), at: options.at ?? "top" });
    if (options.class) query.set("class", options.class);
    if (options.padding !== undefined) query.set("padding", String(options.padding));
    await page.goto(`${server.url}?${query}`);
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
    await run(page);
  } finally {
    await page.close();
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
        // The wheel scrolls smoothly, over several frames.
        await page.waitForTimeout(300);
        expect((await measure(page)).last.bottom).toBeLessThanOrEqual(open.box.bottom);
      });
    },
    30_000,
  );

  test("shows its last row to the keyboard", async () => {
    await withOpen(overlay, { rows: 40 }, async (page) => {
      if (overlay === "popover") await page.getByText("Row 39", { exact: true }).focus();
      await page.keyboard.press(overlay === "popover" ? "Tab" : "End");
      await page.waitForTimeout(100);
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

test.each(["menu", "submenu", "right-click menu", "popover"])(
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
