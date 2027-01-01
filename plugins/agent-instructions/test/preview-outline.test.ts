import { browserScript } from "@bb-plugins/testing/browser";
/**
 * The outline beside the Preview's text, in Chromium: where a click stops, what the browser scrolls
 * by itself and when it says so are the whole subject, and jsdom has none of it.
 */
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { compile } from "tailwindcss";

const ORIGIN = "http://preview.test/";
const WIDE = { width: 1200, height: 500 };
let browser: Browser;
let script: string;
let tailwind: Awaited<ReturnType<typeof compile>>;
let cachedCss: string | null = null;

beforeAll(async () => {
  const file = createRequire(import.meta.url).resolve("tailwindcss/index.css");
  const loadStylesheet = async () => ({
    path: file,
    base: import.meta.dirname,
    content: readFileSync(file, "utf8"),
  });
  [script, tailwind, browser] = await Promise.all([
    browserScript(join(import.meta.dirname, "preview-outline.page.tsx"), {
      format: "es",
      define: { "process.env.NODE_ENV": '"development"' },
    }),
    compile('@import "tailwindcss";', { loadStylesheet }),
    chromium.launch(),
  ]);
});
afterAll(() => browser?.close());

/** Tailwind's rules for the classes this page uses, compiled once. */
async function styles(page: Page): Promise<string> {
  if (cachedCss !== null) return cachedCss;
  const classes = await page.evaluate(() =>
    Array.from(document.querySelectorAll("[class]"), (element) => element.getAttribute("class")),
  );
  cachedCss = tailwind.build(classes.join(" ").split(/\s+/u));
  return cachedCss;
}

async function open() {
  const page = await browser.newPage({ viewport: WIDE });
  await page.route(`${ORIGIN}**`, (route) =>
    route.request().url().endsWith(".js")
      ? route.fulfill({ contentType: "text/javascript", body: script })
      : route.fulfill({
          contentType: "text/html",
          body: '<!doctype html><body><script type="module" src="page.js"></script>',
        }),
  );
  await page.goto(ORIGIN);
  const outline = page.getByRole("navigation", { name: "Parts" });
  await outline.waitFor({ state: "attached" });
  // bb's own sidebar takes the left 260px.
  await page.addStyleTag({
    content: `${await styles(page)} html, body, body > div, div:has(> [data-ai-root]), [data-ai-root] { height: 100% } body { padding-left: 260px }`,
  });
  const row = (name: string) => outline.getByRole("button", { name, exact: true });
  /** Past the frames in which the browser scrolls, says so and reports new sizes. */
  const settled = () =>
    page.evaluate(async () => {
      const text = document.querySelector("nav[aria-label=Parts] + div")!;
      for (let still = 0, last = -1; still < 6; last = text.scrollTop) {
        await new Promise(requestAnimationFrame);
        still = text.scrollTop === last ? still + 1 : 0;
      }
    });
  /** The marked row, how far below the top its part starts, and whether the outline shows it. */
  const marked = async () => {
    await settled();
    return page.evaluate(() => {
      const nav = document.querySelector("nav[aria-label=Parts]")!;
      const [mark, ...more] = nav.querySelectorAll<HTMLElement>("[aria-current]");
      const text = nav.nextElementSibling!;
      const part = [...text.querySelectorAll<HTMLElement>("[data-part]")].find(
        ({ dataset }) => dataset["part"] === mark?.dataset["row"],
      );
      const [view, box] = [nav.getBoundingClientRect(), mark?.getBoundingClientRect()];
      return {
        row: more.length > 0 ? "several" : mark?.textContent,
        top: Math.round(part!.getBoundingClientRect().top - text.getBoundingClientRect().top),
        shown:
          mark?.checkVisibility() === true && box!.top >= view.top && box!.bottom <= view.bottom,
      };
    });
  };
  const wheel = async (by: number) => {
    await page.mouse.move(WIDE.width - 300, 300);
    await page.mouse.wheel(0, by);
  };
  return { page, row, marked, wheel };
}
const atTop = (row: string, top = 8) => ({ row, top, shown: true });

test("one click marks its row and brings its part to the top", async () => {
  const { page, row, marked } = await open();
  expect((await marked()).row).toBe("Tools");
  // Headings stop at 16px, other parts at 8px. The first and last rows are both headings.
  for (const [name, top] of [
    ["Search", 8],
    ["Rules", 16],
    ["Rule 12", 8],
    ["Ask", 8],
    ["Notes", 16],
    ["Tools", 16],
  ] as const) {
    await row(name).click();
    expect(await marked()).toEqual(atTop(name, top));
  }
  await row("Ask").click();
  await row("Rule 2").click();
  expect(await marked()).toEqual(atTop("Rule 2"));
  await row("Rule 2").click();
  expect(await marked()).toEqual(atTop("Rule 2"));
  await row("Rule 5").focus();
  await page.keyboard.press("Enter");
  expect(await marked()).toEqual(atTop("Rule 5"));
  await page.close();
});

test("scrolling the text moves the mark, and the outline follows it", async () => {
  const { page, row, marked, wheel } = await open();
  await row("Search").click();
  await wheel(500);
  expect(await marked()).toMatchObject({ row: "Long tool", shown: true });
  // Its heading is gone, but the text on screen is still that file's.
  await row("Long file").click();
  await wheel(300);
  expect(await marked()).toEqual(atTop("Long file", -284));
  await wheel(20_000);
  expect(await marked()).toMatchObject({ row: "Notes", shown: true });
  await wheel(-20_000);
  expect(await marked()).toMatchObject({ row: "Tools", shown: true });
  await page.close();
});

test("a clicked part stays through new sizes and another agent, until the text is scrolled", async () => {
  const { page, row, marked, wheel } = await open();
  // Reading the layout on resize, as other code on the page may, has the scroll announced first.
  await page.evaluate(() =>
    addEventListener("resize", () => void document.body.getBoundingClientRect()),
  );
  await row("Rule 12").click();
  // At 900px there is no room for the outline.
  for (const width of [1100, 1000, 900, WIDE.width]) {
    await page.setViewportSize({ ...WIDE, width });
    expect(await marked()).toMatchObject({ row: "Rule 12", top: 8, shown: width > 900 });
  }
  expect(await marked()).toEqual(atTop("Rule 12"));
  // The row is out of view in the outline when the agent changes.
  for (const agent of ["Codex", "Claude Code"]) {
    await page.evaluate(() => document.querySelector("nav[aria-label=Parts]")!.scrollTo(0, 0));
    await page.getByRole("combobox", { name: "Agent" }).click();
    await page.getByRole("option", { name: agent }).click();
    await row("Long tool").waitFor({ state: agent === "Codex" ? "detached" : "attached" });
    expect(await marked()).toEqual(atTop("Rule 12"));
  }
  await wheel(-3_000);
  const read = await marked();
  expect(read.row).not.toBe("Rule 12");
  await page.setViewportSize({ ...WIDE, height: 600 });
  expect((await marked()).top).toBe(read.top);
  await page.close();
});
