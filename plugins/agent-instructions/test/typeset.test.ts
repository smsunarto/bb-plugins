/**
 * Item text in Chromium under bb Monokai, which has type rules of its own for Markdown editors:
 * its sizes and gaps are shadcn/typeset's, and nothing in it moves or scrolls the page.
 */
import { browserFixture } from "@bb-plugins/testing/browser";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";

let browser: Browser;
let html: string;

beforeAll(async () => {
  const { script, css } = await browserFixture(
    new URL("./typeset.page.tsx", import.meta.url).pathname,
    { format: "es" },
  );
  const theme = readFileSync(
    new URL("../../monokai/themes/bb-monokai.css", import.meta.url),
    "utf8",
  );
  html = `<!doctype html><html class="dark"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width"><style>
    @layer base { * { margin: 0; padding: 0; box-sizing: border-box; } }
    #root { padding-inline: 16px; }
    :root { --text-sm: 13px; --radius: 8px; } ${theme}</style><style>${css}</style>
    <div id="root"></div><script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
  browser = await chromium.launch();
}, 120_000);
afterAll(() => browser.close());

async function inText(options: BrowserContextOptions, use: (page: Page) => Promise<void>) {
  const context = await browser.newContext(options);
  try {
    await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    await page.goto("https://bb.test/");
    await page.locator(".tiptap > p").first().waitFor();
    await use(page);
  } finally {
    await context.close();
  }
}

/** Font size, weight, line height and the space above, in the text's own size. */
const type = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const root = document.querySelector(".tiptap")!;
    const style = getComputedStyle(root.querySelector(selector)!);
    const em = (value: string) =>
      Math.round((parseFloat(value) / parseFloat(getComputedStyle(root).fontSize)) * 1000) / 1000;
    return [
      em(style.fontSize),
      Number(style.fontWeight),
      Math.round((parseFloat(style.lineHeight) / parseFloat(style.fontSize)) * 100) / 100,
      em(style.marginTop),
    ];
  }, selector);
const size = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.querySelector(".tiptap")!).fontSize);
const show = async (page: Page, text: string) => {
  await page.evaluate((text) => window.show(text), text);
  await page.waitForFunction((text) => window.markdown === text, text);
};
const tops = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelector(".tiptap")!.children]
      .filter((block) => !block.classList.contains("ProseMirror-widget"))
      .map((block) => block.getBoundingClientRect().top),
  );

test("every block has Typeset's size, weight, line height and space above", async () => {
  await inText({ viewport: { width: 1200, height: 900 } }, async (page) => {
    expect(await size(page)).toBe("15px");
    for (const [selector, expected] of [
      // Typeset's own h1 is 1.75, which would outrank the page's title.
      ["h1", [1.5, 600, 1.3, 0]],
      ["h2", [1.25, 600, 1.4, 2.188]],
      ["h2 + h3", [1.125, 600, 1.45, 1.125]],
      ["h3 + p", [1, 400, 1.75, 1]],
      ["h4", [1, 600, 1.5, 1.25]],
      ["h6 + ul", [1, 400, 1.75, 1.25]],
      ["ul > li + li", [1, 400, 1.75, 0.5]],
      ["li > ul", [1, 400, 1.75, 0.5]],
      ["li > p", [1, 400, 1.75, 0]],
      ["[data-type=taskList] > li + li p", [1, 400, 1.75, 0]],
      ["blockquote", [1, 400, 1.75, 1.25]],
      ["blockquote p + p", [1, 400, 1.75, 1.25]],
      ["pre", [0.875, 400, 1.5, 1.25]],
      ["hr", [1, 400, 1.75, 3]],
      ["hr + h2", [1.25, 600, 1.4, 1.563]],
      [".tableWrapper", [1, 400, 1.75, 1.25]],
      ["th", [1, 500, 1.5, 0]],
      ["p > code", [0.85, 400, 1.75, 0]],
      ["strong", [1, 600, 1.75, 0]],
    ] as const)
      expect([selector, await type(page, selector)]).toEqual([selector, expected]);
  });
}, 30_000);

test("on a phone only a wide table or code block scrolls, and it draws no bar", async () => {
  const phone = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true };
  await inText(phone, async (page) => {
    expect(await size(page)).toBe("16.875px");
    expect(await type(page, "h1")).toEqual([1.75, 600, 1.3, 0]);
    expect(
      await page.evaluate(() => [
        document.documentElement.scrollWidth,
        ...[...document.querySelectorAll("pre, .tableWrapper")].map(
          (block) =>
            block.scrollWidth > block.clientWidth && getComputedStyle(block).scrollbarWidth,
        ),
      ]),
    ).toEqual([390, "none", "none"]);
  });
}, 30_000);

for (const [name, width] of [
  ["phone", 390],
  ["tablet", 1024],
] as const)
  test(`on a ${name} a task's box takes taps 44px each way, and its text takes its own`, async () => {
    const touch = { viewport: { width, height: 844 }, isMobile: true, hasTouch: true };
    await inText(touch, async (page) => {
      await show(page, "Before\n\n- [ ] open\n  - [ ] nested\n- [x] done\n\nAfter");
      // The points, one a pixel, at which each box is what a finger lands on.
      const targets = await page
        .locator("[data-type=taskList] > li > label")
        .evaluateAll((labels) =>
          labels.map((label) => {
            const box = label.querySelector("input")!.getBoundingClientRect();
            const x = box.x + box.width / 2;
            const y = box.y + box.height / 2;
            const hits = (at: (step: number) => [number, number]) =>
              Array.from({ length: 200 }, (_, step) => at(step - 100)).filter(
                (point) => document.elementFromPoint(...point)?.closest("label") === label,
              ).length;
            return [hits((step) => [x + step, y]), hits((step) => [x, y + step])];
          }),
        );
      expect(targets.length).toBe(3);
      // Each point counts for one box only, so the targets don't overlap either.
      expect(Math.min(...targets.flat())).toBeGreaterThanOrEqual(44);
      const task = page.locator("[data-type=taskList] > li").first();
      const box = (await task.locator("input").first().boundingBox())!;
      const ticked = () => page.evaluate(() => window.markdown.includes("- [x] open"));
      await page.touchscreen.tap(box.x - 20, box.y + box.height + 12);
      expect(await ticked()).toBe(true);
      const text = (await task.locator("p").first().boundingBox())!;
      await page.touchscreen.tap(text.x + 1, text.y + text.height / 2);
      expect(await ticked()).toBe(true);
    });
  }, 30_000);

test("a tablet's text is never under the 16px at which iOS zooms in", async () => {
  await inText(
    { viewport: { width: 1024, height: 768 }, isMobile: true, hasTouch: true },
    async (page) => expect(await size(page)).toBe("16px"),
  );
}, 30_000);

test("the caret moves nothing, in text or before a table, a rule or a picture", async () => {
  await inText({ viewport: { width: 1200, height: 900 } }, async (page) => {
    for (const text of [
      "One\n\n## Two\n\n- three",
      "| a | b |\n| --- | --- |\n| c | d |\n\nEnd",
      "---\n\nEnd",
      "![x](https://x.test/x.png)\n\nEnd",
    ]) {
      await show(page, text);
      await page.locator(".tiptap").evaluate((root) => (root as HTMLElement).blur());
      const before = await tops(page);
      await page.locator(".tiptap").click({ position: { x: 4, y: 4 } });
      expect([text, await tops(page)]).toEqual([text, before]);
      await page.keyboard.press("Control+Home");
      await page.keyboard.press("ArrowLeft");
      expect([text, await tops(page)]).toEqual([text, before]);
    }
  });
}, 30_000);

test("an empty text shows its placeholder on the caret's line, and typing makes headings and lists", async () => {
  await inText({ viewport: { width: 1200, height: 900 } }, async (page) => {
    await show(page, "");
    await page.locator(".tiptap").click();
    expect(
      await page.evaluate(() => {
        const line = document.querySelector(".tiptap > p")!;
        return [getComputedStyle(line, "::before").content, line.getBoundingClientRect().height];
      }),
    ).toEqual(['"Write here"', 26.25]);
    await page.keyboard.type("## Title");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- item");
    expect(await page.evaluate(() => window.markdown)).toBe("## Title\n\n- item");
    expect(await type(page, "h2")).toEqual([1.25, 600, 1.4, 0]);
  });
}, 30_000);
