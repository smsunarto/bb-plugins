/** The file tree in Chromium: what a window of 2,000 files draws, and where its keys lead. */
import { build } from "bun";
import * as sdk from "@get-bb/plugin-sdk/app";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, test } from "vitest";
import { compileCss } from "../../../test/compile-css.ts";

const at = (path: string) => new URL(path, import.meta.url);
let browser: Browser;
let script: string;
let css: string;

beforeAll(async () => {
  const names = Object.keys(sdk).filter((name) => name !== "experimental_Icon");
  const built = await build({
    entrypoints: [at("../../../test/file-tree-entry.tsx").pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "bb-sdk",
        setup(builder) {
          // The tree reads nothing from bb but its icons, and any glyph measures the same.
          builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({
            path: "sdk",
            namespace: "bb",
          }));
          builder.onLoad({ filter: /.*/, namespace: "bb" }, () => ({
            contents: `import { createElement } from "react";
              export const experimental_Icon = ({ name, className }) =>
                createElement("svg", { "data-icon": name, className });
              const none = undefined;
              export { ${names.map((name) => `none as ${name}`).join(", ")} };`,
            loader: "js",
            resolveDir: at(".").pathname,
          }));
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, "file tree fixture build failed");
  script = await built.outputs.find((output) => output.path.endsWith(".js"))!.text();
  const list = "../../../../../packages/ui/src/sidebar-list";
  const source = ["./file-tree.tsx", "./jump-list.tsx", "../file-cards.tsx", `${list}.tsx`]
    .map((path) => readFileSync(at(path), "utf8"))
    .join("\n");
  const classes = [...new Set(source.match(/[\w:[\]./()-]+/gu))].join(" ");
  css = `${await compileCss(`class="${classes}"`)}
    ${readFileSync(at(`${list}.css`), "utf8")}
    :root { --radius: 8px; --radius-lg: 8px; --text-sm: 13px; --text-xs: 12px; }
    body { display: flex; height: 800px; } #root { display: flex; min-height: 0; }`;
  browser = await chromium.launch();
}, 60_000);
afterAll(() => browser?.close());

async function open(
  count: number,
  options: BrowserContextOptions,
  run: (page: Page) => Promise<void>,
  view: "tree" | "picker" = "tree",
) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 800 },
    reducedMotion: "reduce",
    ...options,
  });
  try {
    const page = await context.newPage();
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><body data-files="${count}" data-view="${view}"><div id="root"></div>`,
    );
    await page.addScriptTag({ content: script });
    await page.getByRole(view === "tree" ? "tree" : "listbox").waitFor();
    await run(page);
  } finally {
    await context.close();
  }
}

const item = (page: Page, name: RegExp | string) =>
  page.getByRole("treeitem", typeof name === "string" ? { name, exact: true } : { name });
const focused = (page: Page) =>
  page.evaluate(() => document.activeElement?.getAttribute("data-tree-key") ?? null);
/** Settles after a scroll or a focus: one frame to hear of it, one to draw. */
const settle = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((done) =>
        requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done))),
      ),
  );
const press = async (page: Page, key: string) => {
  await page.keyboard.press(key);
  await settle(page);
  return focused(page);
};
const scroll = async (page: Page, top: number) => {
  await page.evaluate((to) => {
    document.querySelector(".overflow-y-auto")!.scrollTop = to;
  }, top);
  await settle(page);
};
/** The rows in the view, top to bottom, and whether they leave a hole. */
const inView = (page: Page) =>
  page.evaluate(() => {
    const view = document.querySelector(".overflow-y-auto")!.getBoundingClientRect();
    const rows = [...document.querySelectorAll("[role=treeitem], [role=option]")];
    const boxes = rows
      .map((element) => element.getBoundingClientRect())
      .filter((box) => box.bottom > view.top && box.top < view.bottom);
    return {
      rows: boxes.length,
      even: boxes.every((box, index) => index === 0 || box.top === boxes[index - 1]!.bottom),
      height: boxes[0]!.height,
      mounted: rows.length,
    };
  });
/** No hole: rows meet, and fill the view but for the list's own room at either end. */
const expectFilled = async (page: Page, when: string) => {
  const { rows, even, height } = await inView(page);
  const view = await page.evaluate(() => document.querySelector(".overflow-y-auto")!.clientHeight);
  expect(even, `a hole ${when}`).toBe(true);
  expect(rows * height, `the view ${when}`).toBeGreaterThanOrEqual(view - 24);
};

test("2,000 files draw only the rows near the view, with no hole at any scroll", () =>
  open(2000, {}, async (page) => {
    const height = await page.evaluate(
      () => document.querySelector(".overflow-y-auto")!.scrollHeight,
    );
    // The files, the folder around the packages, and each package's two folders, in 24px of room.
    expect(height).toBe((2001 + 1 + 20 * 2) * 28 + 24);
    for (const top of [0, 5_000, 30_001, height]) {
      await scroll(page, top);
      const { rows, even, height: row, mounted } = await inView(page);
      expect(even, `a hole at ${top}`).toBe(true);
      expect(rows * row, `the view at ${top}`).toBeGreaterThanOrEqual(780);
      expect(mounted).toBeLessThan(75);
    }
  }));

test("keys reach every row, drawn or not, and the tab stop survives a scroll", () =>
  open(2000, {}, async (page) => {
    await item(page, "packages").focus();
    expect(await press(page, "End")).toBe("file:README.md");
    expect(await press(page, "ArrowUp")).toBe("file:packages/p19/src/file-1999.ts");
    // Left goes to the folder that holds the row, 60 rows up.
    expect(await press(page, "ArrowLeft")).toBe("folder:packages/p19/src");
    expect(await press(page, "Home")).toBe("folder:packages");
    expect(await press(page, "ArrowDown")).toBe("folder:packages/p00/src");
    await scroll(page, 30_000);
    expect(await focused(page)).toBe("folder:packages/p00/src");
    expect(await page.getByRole("treeitem").and(page.locator('[tabindex="0"]')).count()).toBe(1);
    expect(await press(page, "ArrowDown")).toBe("folder:packages/p00/src/parts");
    // Closing a folder with the keys, then opening it and going in.
    expect(await press(page, "ArrowLeft")).toBe("folder:packages/p00/src/parts");
    expect(await press(page, "ArrowDown")).toBe("file:packages/p00/src/file-0001.ts");
    await press(page, "ArrowUp");
    await press(page, "ArrowRight");
    expect(await press(page, "ArrowRight")).toBe("file:packages/p00/src/parts/file-0000.ts");
  }));

test("a folder above the view closes and opens without leaving a hole", () =>
  open(2000, {}, async (page) => {
    // The tab stop stays drawn, so a key still reaches it from far below.
    await item(page, "packages").focus();
    await press(page, "ArrowDown");
    for (const [key, shown] of [
      ["ArrowLeft", "false"],
      ["ArrowRight", "true"],
    ] as const) {
      await scroll(page, 20_000);
      await expectFilled(page, `before ${key}`);
      await page.evaluate(() => {
        // Without the scroll that focus would bring, to change what is above the view.
        const tree = document.querySelector<HTMLElement>("[role=tree]")!;
        tree.querySelector<HTMLElement>('[tabindex="0"]')!.click();
      });
      await settle(page);
      expect(await item(page, "p00/src").first().getAttribute("aria-expanded")).toBe(shown);
      await expectFilled(page, `after ${key}`);
    }
  }));

/** Clicks a folder, and says how much of the view no row covered in each frame until it is still. */
const foldFrames = (page: Page, key: string) =>
  page.evaluate(async (at) => {
    const view = document.querySelector<HTMLElement>(".overflow-y-auto")!;
    const bare = () => {
      const { top, bottom } = view.getBoundingClientRect();
      const boxes: [number, number][] = [];
      // A closing folder's rows are a copy without the rows' own marks.
      const copies = "[inert] li > div:first-child";
      for (const row of view.querySelectorAll(`[data-sidebar-row], ${copies}`)) {
        let { top: from, bottom: to } = row.getBoundingClientRect();
        for (let panel = row.closest("[data-sidebar-disclosure]"); panel;) {
          const box = panel.getBoundingClientRect();
          from = Math.max(from, box.top);
          to = Math.min(to, box.bottom);
          panel = panel.parentElement!.closest("[data-sidebar-disclosure]");
        }
        boxes.push([Math.max(from, top), Math.min(to, bottom)]);
      }
      let hole = 0;
      let reached = top;
      for (const [from, to] of boxes.filter(([a, b]) => b > a).sort(([a], [b]) => a - b)) {
        hole += Math.max(0, from - reached);
        reached = Math.max(reached, to);
      }
      return Math.round(hole + bottom - reached);
    };
    const frames: number[] = [];
    document.querySelector<HTMLElement>(`[data-tree-key="${at}"]`)!.click();
    for (let frame = 0; frame < 30; frame++) {
      await new Promise(requestAnimationFrame);
      frames.push(bare());
    }
    return frames;
  }, key);

test("no frame of a fold shows a hole, in the view or above it", async () => {
  for (const reducedMotion of ["no-preference", "reduce"] as const)
    await open(2000, { reducedMotion }, async (page) => {
      const folder = "folder:packages/p00/src";
      await item(page, "packages").focus();
      await press(page, "ArrowDown");
      const last = await page.evaluate(
        () => document.querySelector(".overflow-y-auto")!.scrollHeight,
      );
      for (const top of [0, 1_000, 20_000, last]) {
        for (const what of ["close", "open"]) {
          await scroll(page, top);
          const frames = await foldFrames(page, folder);
          // The list has 8px of room above its rows, and 16px below them.
          expect(Math.max(...frames), `${what} from ${top}: ${frames.join(" ")}`).toBeLessThan(17);
        }
      }
    });
});

test("a taller or shorter pane is filled again", () =>
  open(2000, {}, async (page) => {
    await scroll(page, 20_000);
    for (const height of [1400, 300, 900]) {
      await page.evaluate((to) => {
        document.body.style.height = `${to}px`;
      }, height);
      await settle(page);
      await expectFilled(page, `at ${height}px`);
    }
  }));

test("a fast wheel and a dragged thumb end on a full view", () =>
  open(2000, {}, async (page) => {
    await page.mouse.move(100, 400);
    for (const step of [1200, -700, 5000, -20_000]) {
      for (let turn = 0; turn < 10; turn++) await page.mouse.wheel(0, step);
      await settle(page);
      await expectFilled(page, `after wheeling by ${step}`);
    }
    // What a dragged thumb does: a new place in every frame.
    await page.evaluate(async () => {
      const view = document.querySelector(".overflow-y-auto")!;
      for (let turn = 1; turn <= 30; turn++) {
        view.scrollTop = (turn % 2 ? 0.95 : 0.4) * view.scrollHeight;
        await new Promise(requestAnimationFrame);
      }
    });
    await settle(page);
    await expectFilled(page, "after a drag");
  }));

test("the file picker stays full while its list shrinks and grows under a scroll", () =>
  open(
    2000,
    {},
    async (page) => {
      const field = page.getByRole("combobox");
      const options = page.getByRole("option");
      const total = async () => Number(await options.first().getAttribute("aria-setsize"));
      await field.focus();
      // Up from the first row goes to the last, and typing starts over from the first.
      await press(page, "ArrowUp");
      expect(await options.last().getAttribute("aria-selected")).toBe("true");
      await expectFilled(page, "at the last file");
      for (const [typed, count] of [
        ["p1", 1000],
        ["9/", 100],
        ["src/parts", 33],
      ] as const) {
        await scroll(page, 30_000);
        await page.keyboard.type(typed);
        await settle(page);
        expect(await total()).toBe(count);
        expect(await options.first().getAttribute("aria-selected")).toBe("true");
        await expectFilled(page, `after typing ${typed}`);
      }
      await field.fill("");
      await settle(page);
      expect(await total()).toBe(2001);
      await expectFilled(page, "with every file back");
    },
    "picker",
  ));

test("the tree follows the file being read", () =>
  open(2000, {}, async (page) => {
    await page.getByRole("button", { name: "Read a far file" }).click();
    await settle(page);
    const row = item(page, /^file-1999\.ts/);
    expect(await row.getAttribute("aria-selected")).toBe("true");
    const box = (await row.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  }));

test("following a file into a closed folder waits for the folder to slide open", () =>
  open(2000, { reducedMotion: "no-preference" }, async (page) => {
    await item(page, "packages").click();
    await page.waitForFunction(() => document.getAnimations().length === 0);
    await page.getByRole("button", { name: "Read a far file" }).click();
    const row = item(page, /^file-1999\.ts/);
    await row.waitFor({ timeout: 3000 });
    await page.waitForFunction(() => document.getAnimations().length === 0);
    await settle(page);
    const box = (await row.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(800);
  }));

test("rows start their arrows and names where the sidebar's do, and fit a finger", async () => {
  const measure = (page: Page, key: string) =>
    page.locator(`[data-tree-key="${key}"]`).evaluate((stop) => {
      const row = stop.closest("[data-sidebar-row]")!;
      const box = row.getBoundingClientRect();
      const glyph = row.querySelector("svg")!.getBoundingClientRect();
      return {
        height: box.height,
        glyph: glyph.left + glyph.width / 2 - box.left,
        name: row.querySelector("[data-titled]")!.getBoundingClientRect().left - box.left,
      };
    });
  const touch = { hasTouch: true, isMobile: true };
  for (const [options, height, column] of [
    [{}, 28, 16],
    [touch, 44, 16],
    [{ ...touch, viewport: { width: 390, height: 800 } }, 44, 20],
  ] as const) {
    await open(6, options, async (page) => {
      const step = 12;
      // The folders above the first two files read as one row.
      expect(await measure(page, "folder:packages/p00/src")).toEqual({
        height,
        glyph: column,
        name: 2 * column,
      });
      expect(await measure(page, "folder:packages/p00/src/parts")).toEqual({
        height,
        glyph: column + step,
        name: 2 * column + step,
      });
      // A file's kind stands 4px nearer its name, as every icon under a branch does.
      expect(await measure(page, "file:packages/p00/src/file-0001.ts")).toEqual({
        height,
        glyph: column + step + 4,
        name: 2 * column + step,
      });
    });
  }
});

test("a folder slides open and shut as a sidebar branch does", () =>
  open(6, { reducedMotion: "no-preference" }, async (page) => {
    const folder = item(page, "parts");
    for (const shown of ["false", "true"]) {
      await folder.click();
      expect(await folder.getAttribute("aria-expanded")).toBe(shown);
      const running = await page.evaluate(() =>
        document
          .getAnimations()
          .map((animation) => (animation.effect as KeyframeEffect).getTiming().duration as number)
          .sort((a, b) => a - b),
      );
      // The arrow's turn, then the fade and the slide.
      expect(running).toEqual([150, 170, 170]);
      await page.waitForFunction(() => document.getAnimations().length === 0);
    }
    expect(await page.getByRole("treeitem").count()).toBe(9);
  }));
