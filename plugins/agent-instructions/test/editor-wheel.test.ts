/**
 * The wheel over the shared Markdown editor's stylesheet in Chromium: a box with nothing more to
 * show lets the page scroll, also when the wheel is a little slanted, as a trackpad's is. Here
 * because the editor's own package has no browser tests.
 */
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";

const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const css = ["prose.css", "editor.css"]
  .map((file) => read(`../../../packages/markdown-editor/src/${file}`).replace(/^@import.*$/mu, ""))
  .join("\n");
const themes = { "its own styles": "", "bb Monokai": read("../../monokai/themes/bb-monokai.css") };
const editor = (html: string, over = "") =>
  `<div class="bb-markdown-editor"><div class="bb-markdown-editor-surface" ${over}><div class="tiptap bb-markdown-prose">${html}</div></div></div>`;
const table = (width: number) =>
  editor(
    `<div class="tableWrapper" data-over><table><tr><td style="min-width:${width}px">cell</td></tr></table></div>`,
  );
const code = (text: string) => editor(`<pre data-over>${text}</pre>`);

let browser: Browser;
let page: Page;
beforeAll(async () => {
  // Without the glide, a wheel has moved everything it will by the next frame.
  browser = await chromium.launch({ args: ["--disable-smooth-scrolling"] });
  page = await browser.newPage({ viewport: { width: 400, height: 600 } });
});
afterAll(() => browser?.close());

describe.each(Object.keys(themes) as (keyof typeof themes)[])("under %s", (theme) => {
  const show = (html: string) =>
    page.setContent(
      `<!doctype html><html class="${themes[theme] && "dark"}"><style>${css}</style><style>${themes[theme]}</style>
      <body style="margin:0;overflow:visible"><div style="height:900px"></div>${html}<div style="height:900px"></div>`,
    );
  /** Scrolls over the middle of `[data-over]`, and says how far the page and that box went. */
  async function wheel(x: number, y: number) {
    const at = await page.evaluate(() => {
      const box = document.querySelector("[data-over]")!;
      box.scrollIntoView({ block: "center" });
      const { top, height } = box.getBoundingClientRect();
      return { y: top + height / 2, page: scrollY, box: box.scrollLeft };
    });
    await page.mouse.move(200, at.y);
    await page.mouse.wheel(x, y);
    return page.evaluate(async (from) => {
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return {
        page: scrollY - from.page,
        box: document.querySelector("[data-over]")!.scrollLeft - from.box,
      };
    }, at);
  }

  test.each([
    ["a narrow table", table(50)],
    ["a short code block", code("code")],
    ["an editor as tall as its text", editor("<p>text</p>", "data-over")],
  ])("a slanted wheel scrolls the page over %s", async (_, html) => {
    await show(html);
    for (const x of [1, -1])
      for (const y of [120, -120]) expect(await wheel(x, y)).toEqual({ page: y, box: 0 });
  });

  test.each([
    ["table", table(900)],
    ["code block", code("code ".repeat(99))],
  ])("a wide %s scrolls sideways, and the page up and down", async (_, html) => {
    await show(html);
    expect(await wheel(100, 0)).toEqual({ page: 0, box: 100 });
    // A pixel and a half too tall for its box, which it must not scroll by.
    const spare = await page.evaluate(() => {
      const box = document.querySelector<HTMLElement>("[data-over]")!;
      box.style.boxSizing = "border-box";
      box.style.height = `${box.getBoundingClientRect().height - 1.5}px`;
      return box.scrollHeight - box.clientHeight;
    });
    expect(spare).toBeGreaterThan(0);
    for (const y of [120, -120]) expect(await wheel(0, y)).toEqual({ page: y, box: 0 });
  });

  test.each([
    ["table", table(900)],
    ["code block", code("code ".repeat(99))],
    ["editor", editor('<p style="width:900px">text</p>', "data-over")],
  ])("a swipe past a wide %s's edge does not go back a page", async (_, html) => {
    await show(html);
    const held = await page.evaluate(async () => {
      // The box's own scroll timeline, which says that it overflows, starts with the next frame.
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return getComputedStyle(document.querySelector("[data-over]")!).overscrollBehaviorX;
    });
    expect(held).toBe("contain");
  });
});
