/**
 * Links in the rich editor (packages/markdown-editor/src/link-clicks.ts), with real input in real browsers: a plain click opens
 * one, and every way to select or edit its text leaves it closed.
 */
import { browserFixture } from "@bb-plugins/testing/browser";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import {
  chromium,
  firefox,
  type Browser,
  type BrowserContextOptions,
  type Page,
} from "playwright-core";

const NOTES = "https://example.com/notes";
const ENGINES = { chromium, firefox };
const browsers: Partial<Record<keyof typeof ENGINES, Browser>> = {};
let html: string;

beforeAll(async () => {
  const { script, css } = await browserFixture(
    new URL("./link-clicks.page.tsx", import.meta.url).pathname,
    { format: "es" },
  );
  html = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}
    body { margin: 20px; font: 16px/24px sans-serif; }</style><div id="root"></div>
    <script type="module">${script.replaceAll("</script", "<\\/script")}</script>`;
  for (const name of Object.keys(ENGINES) as (keyof typeof ENGINES)[])
    browsers[name] = await ENGINES[name].launch();
}, 120_000);
afterAll(async () => {
  await Promise.all(Object.values(browsers).map((browser) => browser.close()));
});

/** Runs `use` on the editor, then checks that the page itself went nowhere. */
async function inEditor(
  engine: keyof typeof ENGINES,
  use: (page: Page) => Promise<void>,
  { hash = "", ...options }: BrowserContextOptions & { hash?: string } = {},
) {
  const context = await browsers[engine]!.newContext(options);
  try {
    await context.route("**/*", (route) => route.fulfill({ contentType: "text/html", body: html }));
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const url = `https://bb.test/${hash}`;
    await page.goto(url);
    await link(page).waitFor();
    await use(page);
    await page.waitForTimeout(100);
    expect([page.url(), context.pages().length]).toEqual([url, 1]);
  } finally {
    await context.close();
  }
}
const link = (page: Page, name = "the release notes") => page.locator("a", { hasText: name });
const opened = (page: Page) => page.evaluate(() => window.opened);
const firstLine = (page: Page) => page.evaluate(() => window.markdown.split("\n")[0]);
const selected = (page: Page) => page.evaluate(() => getSelection()!.toString());
const box = async (page: Page, name?: string) => (await link(page, name).boundingBox())!;

for (const engine of Object.keys(ENGINES) as (keyof typeof ENGINES)[]) {
  describe(`links in ${engine}`, () => {
    for (const hash of ["", "#read-only"])
      test(`a click opens a link in ${hash ? "read-only" : "editable"} text`, async () => {
        await inEditor(
          engine,
          async (page) => {
            await link(page).click();
            await link(page, "tone").click();
            await link(page).click({ modifiers: ["Control"] });
            expect(await opened(page)).toEqual([
              [NOTES, false],
              ["references/tone.md", true],
              [NOTES, false],
            ]);
            await page.getByText("Plain words").click();
            expect((await opened(page)).length).toBe(3);
          },
          { hash },
        );
      }, 30_000);

    test("a Shift-click or a drag follows no link in read-only text", async () => {
      await inEditor(
        engine,
        async (page) => {
          await link(page, "tone").click({ modifiers: ["Shift"] });
          const { x, y, width, height } = await box(page);
          await page.mouse.move(x + 1, y + height / 2);
          await page.mouse.down();
          await page.mouse.move(x + width - 2, y + height / 2, { steps: 8 });
          await page.mouse.up();
          await page.waitForTimeout(300);
          expect(await opened(page)).toEqual([]);
        },
        { hash: "#read-only" },
      );
    }, 30_000);

    test("a key opens a focused link after a drag that ended without a click", async () => {
      await inEditor(
        engine,
        async (page) => {
          const { x, y, height } = await box(page);
          await page.mouse.move(x + 5, y + height / 2);
          await page.mouse.down();
          await page.mouse.move(x + 60, y + height / 2, { steps: 6 });
          await page.mouse.move(x + 60, y + 300, { steps: 3 });
          await page.mouse.up();
          expect(await opened(page)).toEqual([]);
          await link(page).focus();
          await page.keyboard.press("Enter");
          expect(await opened(page)).toEqual([[NOTES, false]]);
        },
        { hash: "#read-only" },
      );
    }, 30_000);

    test("a double click opens a link once", async () => {
      await inEditor(engine, async (page) => {
        await link(page).dblclick();
        expect(await opened(page)).toEqual([[NOTES, false]]);
        // Another click later opens it again.
        await page.waitForTimeout(700);
        await link(page).click();
        expect((await opened(page)).length).toBe(2);
      });
    }, 30_000);

    test("a click opens a link whose text was selected", async () => {
      await inEditor(engine, async (page) => {
        await page.getByText("Plain words").click();
        await page.keyboard.press("Control+a");
        expect(await selected(page)).toContain("release notes");
        await link(page).click();
        expect(await opened(page)).toEqual([[NOTES, false]]);
      });
    }, 30_000);

    test("a drag over a link selects it, wherever the drag ends", async () => {
      await inEditor(engine, async (page) => {
        const { x, y, width, height } = await box(page);
        const middle = y + height / 2;
        // Chromium selects nothing in an editable link, in any page, when the drag begins exactly
        // between two letters. Its first letter's left edge is clear of that.
        await page.mouse.move(x + 1, middle);
        await page.mouse.down();
        await page.mouse.move(x + width - 2, middle, { steps: 8 });
        await page.mouse.up();
        expect(await selected(page)).toBe("the release notes");
        // One letter, by the smallest move that selects it.
        await page.getByText("Plain words").click();
        await page.mouse.move(x + 1, middle);
        await page.mouse.down();
        for (let step = 1; step < 12 && !(await selected(page)); step++)
          await page.mouse.move(x + 1 + step, middle);
        await page.mouse.up();
        expect((await selected(page)).length).toBe(1);
        // There and back again, so nothing is selected at the end.
        await page.mouse.move(x + 20, middle);
        await page.mouse.down();
        await page.mouse.move(x + 60, middle, { steps: 4 });
        await page.keyboard.press("Shift");
        await page.mouse.move(x + 20, middle, { steps: 4 });
        await page.mouse.up();
        expect(await opened(page)).toEqual([]);
        // The next plain click opens it as ever.
        await page.mouse.click(x + 20, middle);
        expect(await opened(page)).toEqual([[NOTES, false]]);
      });
    }, 30_000);

    test("a Shift-click, a right-click and the arrow keys leave it closed and its text editable", async () => {
      await inEditor(engine, async (page) => {
        await page.getByText("Plain words").click();
        await link(page).click({ modifiers: ["Shift"], position: { x: 1, y: 7 } });
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("ArrowRight");
        await page.keyboard.type("X");
        expect(await firstLine(page)).toBe(`Read [theX release notes](${NOTES}) first.`);
        await page.keyboard.press("Backspace");
        await link(page).click({ button: "right" });
        await page.keyboard.press("Escape");
        await page.keyboard.press("Control+Home");
        for (let step = 0; step < "Read the".length; step++)
          await page.keyboard.press("ArrowRight");
        await page.keyboard.type(" new", { delay: 20 });
        expect(await opened(page)).toEqual([]);
        expect(await firstLine(page)).toBe(`Read [the new release notes](${NOTES}) first.`);
      });
    }, 30_000);
  });
}

describe("links by touch in chromium", () => {
  test("a tap opens a link; one beside it puts the caret in the text", async () => {
    await inEditor(
      "chromium",
      async (page) => {
        await link(page, "tone").tap();
        expect(await opened(page)).toEqual([["references/tone.md", true]]);
        await page.getByText("Plain words").tap();
        await page.keyboard.press("Control+Home");
        for (let step = 0; step < "Read the".length; step++)
          await page.keyboard.press("ArrowRight");
        await page.keyboard.type(" new", { delay: 20 });
        expect(await firstLine(page)).toBe(`Read [the new release notes](${NOTES}) first.`);
        expect((await opened(page)).length).toBe(1);
      },
      { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
    );
  }, 30_000);
});
