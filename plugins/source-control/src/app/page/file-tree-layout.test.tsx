import { browserScript } from "@bb-plugins/testing/browser";
/** The file tree in Chromium: what a window of 2,000 files draws, and where its keys lead. */
import * as sdk from "@get-bb/plugin-sdk/app";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, test, vi } from "vite-plus/test";
import { compileCss } from "../../../test/compile-css.ts";

const at = (path: string) => new URL(path, import.meta.url);
// They wait for frames, which a busy machine draws slowly.
vi.setConfig({ testTimeout: 90_000 });
let browser: Browser;
let desktopPage: Page;
let animatedPage: Page;
let script: string;
let css: string;

beforeAll(async () => {
  const names = Object.keys(sdk).filter((name) => name !== "experimental_Icon");
  script = await browserScript(at("../../../test/file-tree-entry.tsx").pathname, {
    stub: {
      specifier: "@get-bb/plugin-sdk/app",
      source: `import { createElement } from "react";
              export const experimental_Icon = ({ name, className }) =>
                createElement("svg", { "data-icon": name, className });
              const none = undefined;
              export { ${names.map((name) => `none as ${name}`).join(", ")} };`,
    },
  });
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
  const desktopContext = await browser.newContext({
    viewport: { width: 1440, height: 800 },
    reducedMotion: "reduce",
  });
  desktopPage = await desktopContext.newPage();
  const animatedContext = await browser.newContext({
    viewport: { width: 1440, height: 800 },
    reducedMotion: "no-preference",
  });
  animatedPage = await animatedContext.newPage();
}, 60_000);
afterAll(() => browser?.close());

async function open(
  count: number,
  options: BrowserContextOptions,
  run: (page: Page) => Promise<void>,
  view: "tree" | "picker" = "tree",
) {
  const canReuseDesktop =
    !options.hasTouch &&
    !options.isMobile &&
    !options.viewport &&
    (options.reducedMotion === undefined || options.reducedMotion === "reduce");
  const canReuseAnimated =
    !options.hasTouch &&
    !options.isMobile &&
    !options.viewport &&
    options.reducedMotion === "no-preference";
  let page: Page;
  let tempContext: Awaited<ReturnType<Browser["newContext"]>> | null = null;
  if (canReuseDesktop) {
    page = desktopPage;
  } else if (canReuseAnimated) {
    page = animatedPage;
  } else {
    tempContext = await browser.newContext({
      viewport: { width: 1440, height: 800 },
      reducedMotion: "reduce",
      ...options,
    });
    page = await tempContext.newPage();
  }
  try {
    await page.setContent(
      `<!doctype html><meta name="viewport" content="width=device-width"><style>${css}</style><body data-files="${count}" data-view="${view}"><div id="root"></div>`,
    );
    await page.addScriptTag({ content: script });
    await page.getByRole(view === "tree" ? "tree" : "listbox").waitFor();
    await run(page);
  } finally {
    await tempContext?.close();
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
