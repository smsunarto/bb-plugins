import { browserScript } from "@bb-plugins/testing/browser";
/**
 * What a question calls the thing it is about to delete, in Chromium at a phone's width: a finger
 * cannot hover for a cut name's tooltip, and jsdom cuts nothing.
 */
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { compile } from "tailwindcss";

const ORIGIN = "http://names.test/";
const NAME = "n".repeat(120);
let browser: Browser;
let script: string;
let tailwind: Awaited<ReturnType<typeof compile>>;

beforeAll(async () => {
  const file = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const loadStylesheet = async () => ({
    path: file,
    base: import.meta.dirname,
    content: readFileSync(file, "utf8"),
  });
  [script, tailwind, browser] = await Promise.all([
    browserScript(join(import.meta.dirname, "delete-names.page.tsx"), {
      format: "es",
      define: { "process.env.NODE_ENV": '"development"' },
    }),
    compile('@import "tailwindcss";', { loadStylesheet }),
    chromium.launch(),
  ]);
});
afterAll(() => browser?.close());

/** Gives the page Tailwind's rules for the classes it uses now. */
async function style(page: Page): Promise<void> {
  const classes = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[class]"), (element) => element.getAttribute("class")),
  );
  // Applied after the dialog opened, so it must not slide to its place.
  await page.addStyleTag({
    content: `${tailwind.build(classes.join(" ").split(/\s+/u))} * { transition: none !important }`,
  });
}

async function openPage(subPath: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.route(`${ORIGIN}**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: script })
      : route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><body><script type="module" src="page.js"></script>',
        }),
  );
  await page.goto(`${ORIGIN}#${subPath}`);
  return page;
}

for (const [what, subPath, ask] of [
  [
    "a skill deleted for good",
    "deleted",
    (page: Page) => page.getByRole("button", { name: `Delete ${NAME} for good` }).click(),
  ],
  [
    "a project's copy of a skill",
    "duplicates",
    (page: Page) => page.getByRole("button", { name: `Remove the copy of ${NAME}` }).click(),
  ],
  [
    "an MCP server",
    "mcp/long",
    async (page: Page) => {
      await page.getByRole("button", { name: "More" }).click();
      await page.getByText("Remove from bb").click();
    },
  ],
  [
    "unsaved edits",
    "rules/long",
    async (page: Page) => {
      await page.getByRole("textbox", { name: "What it says" }).fill("New text.");
      await page.evaluate(() => (location.hash = "rules"));
    },
  ],
] as const)
  test(`the whole name shows before a phone loses ${what}`, async () => {
    const page = await openPage(subPath);
    await ask(page);
    const dialog = page.locator('[role="alertdialog"], [role="dialog"]:not([inert])');
    await dialog.waitFor();
    await style(page);
    const seen = await dialog.evaluate((root, name) => {
      const text = [...root.querySelectorAll<HTMLElement>("*")].filter(
        (element) => element.children.length === 0 && element.textContent!.includes(name),
      );
      const range = document.createRange();
      return text.map((element) => {
        range.selectNodeContents(element);
        const box = range.getBoundingClientRect();
        const clip = getComputedStyle(element).overflowX !== "visible";
        return {
          cut: clip && element.scrollWidth > element.clientWidth,
          left: box.left >= 0,
          right: box.right <= innerWidth,
        };
      });
    }, NAME);
    expect(seen).toEqual([{ cut: false, left: true, right: true }]);
    // The title and the answers stay on one line each.
    for (const line of await dialog.locator("h2:not(.sr-only), button").all())
      expect((await line.boundingBox())!.height).toBeLessThanOrEqual(48);
    if (subPath === "deleted") {
      const [cancel, remove] = await Promise.all(
        ["Cancel", "Delete"].map((answer) =>
          dialog.getByRole("button", { name: answer, exact: true }).boundingBox(),
        ),
      );
      expect(remove!.y).toBe(cancel!.y);
      expect(remove!.x).toBeGreaterThan(cancel!.x);
      expect(remove!.x + remove!.width).toBeLessThanOrEqual(390);
    }
    await page.close();
  });

test("Cancel and Delete stay side by side for a short name", async () => {
  const page = await openPage("deleted");
  await page.getByRole("button", { name: "Delete release-checks for good" }).click();
  const dialog = page.locator('[role="dialog"]:not([inert])');
  await dialog.waitFor();
  await style(page);
  const [cancel, remove] = await Promise.all(
    ["Cancel", "Delete"].map((answer) =>
      dialog.getByRole("button", { name: answer, exact: true }).boundingBox(),
    ),
  );
  expect(remove!.y).toBe(cancel!.y);
  expect(remove!.x).toBeGreaterThan(cancel!.x);
  expect(remove!.x + remove!.width).toBeLessThanOrEqual(390);
  await page.close();
});
