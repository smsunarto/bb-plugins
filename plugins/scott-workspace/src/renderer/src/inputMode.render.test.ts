// Focus rings and popover entrances as Chromium draws them: the generated stylesheets with inputMode.ts running in a
// real page, clicked and typed into through Playwright.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const css = ["styles.css", "layers/QuickAdd.css", "Prose.css"]
  .map((f) => readFileSync(here(f), "utf8"))
  .join("\n");
const script = buildSync({
  stdin: {
    contents:
      'import { installInputMode } from "./inputMode"; installInputMode(document.getElementById("root"));',
    resolveDir: here("."),
    loader: "ts",
  },
  bundle: true,
  format: "iife",
  write: false,
}).outputFiles[0].text;

const html = `<!doctype html><html><head><style>
:root { --ring: rgb(255, 0, 0); --dur-fast: 150ms; }
${css}
</style></head><body>
<button id="outside">bb</button>
<div id="root" data-bb-plugin="scott-workspace" class="ws-page">
  <button id="reset" class="qpicker-reset">Reset</button>
  <button id="plain">Plain</button>
  <div id="slot"></div>
  <div id="notes" class="docs-prose" contenteditable="true"><p>Notes</p>
    <ul data-type="taskList"><li><label contenteditable="false"><input type="checkbox" id="cb"></label><div><p>Item</p></div></li></ul>
  </div>
</div>
<script>${script}</script>
</body></html>`;

let browser: Browser, page: Page;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});
beforeEach(async () => {
  page = await browser.newPage();
  await page.setContent(html);
});

const shadow = (id: string) => page.$eval(`#${id}`, (el) => getComputedStyle(el).boxShadow);

/** Mounts a dropdown picker like Menu.tsx's and reports whether its entrance animation is still running. */
const openPicker = () =>
  page.$eval("#slot", (slot) => {
    slot.innerHTML = '<div id="pop" class="pop ck drop"><input id="search"></div>';
  });
const running = () =>
  page.$eval("#pop", (el) => el.getAnimations().some((a) => a.playState === "running"));

/** Two frames: a person's click comes later than the frame that starts the entrance. */
const frames = () =>
  page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

describe("focus rings", () => {
  it("draws no ring on a clicked control after a hotkey, and one after Tab", async () => {
    await page.click("#plain");
    await page.keyboard.press("Shift");
    expect(await shadow("plain")).toBe("none");
    await page.focus("#reset");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("plain");
    expect(await shadow("plain")).toContain("rgb(255, 0, 0)");
  });

  it("rings the first control a Tab from bb's chrome reaches", async () => {
    await page.click("#plain");
    await page.click("#outside");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("reset");
    await page.keyboard.press("Tab");
    expect(await shadow("plain")).toContain("rgb(255, 0, 0)");
  });

  it("treats a click right after a modifier as a click", async () => {
    await page.focus("#reset");
    await page.keyboard.down("Shift");
    await page.click("#plain");
    await page.keyboard.up("Shift");
    await page.keyboard.press("Shift");
    expect(await shadow("plain")).toBe("none");
  });

  it("rings a checklist checkbox Tab reaches from the notes text, after a click into them", async () => {
    await page.click("#notes p");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("notes");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("cb");
    expect(await shadow("cb")).toContain("rgb(255, 0, 0)");
  });

  it("leaves a control's own focus rule in charge", async () => {
    await page.focus("#outside");
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.id)).toBe("reset");
    expect(await shadow("reset")).toBe("none");
  });
});

describe("popover entrance", () => {
  it("skips the entrance when the keyboard opened it, and a click inside doesn't replay it", async () => {
    await page.focus("#plain");
    await page.keyboard.press("j");
    await openPicker();
    expect(await running()).toBe(false);
    await frames();
    await page.click("#search");
    expect(await running()).toBe(false);
  });

  it("skips the entrance for a shortcut typed with nothing focused", async () => {
    await page.click("#plain");
    await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    await page.keyboard.press("Shift+F");
    await openPicker();
    expect(await running()).toBe(false);
  });

  it("plays once when a click opened it, and a key then a click inside doesn't replay it", async () => {
    await page.click("#plain");
    await openPicker();
    expect(await running()).toBe(true);
    await page.waitForTimeout(250);
    await page.focus("#search");
    await page.keyboard.press("a");
    await page.click("#search");
    expect(await running()).toBe(false);
  });
});
