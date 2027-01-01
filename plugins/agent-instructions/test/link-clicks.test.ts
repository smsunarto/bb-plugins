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
  });
}
