import { browserScript } from "@bb-plugins/testing/browser";
/** Opens the real toolbar over a composer in Chromium and measures that Send stays free. */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";

const APP_CSS = readFileSync(new URL("../app.css", import.meta.url), "utf8");

let browser: Browser;
let script: string;
beforeAll(async () => {
  script = await browserScript(new URL("./toolbar-clearance-page.tsx", import.meta.url).pathname);
  browser = await chromium.launch();
});
afterAll(() => browser.close());

/** A thread's composer at the bottom of its pane, as bb 0.52.1 lays it out. */
const composer = (id: string) => `
  <form id="${id}" data-promptbox>
    <div class="draft">Draft</div>
    <div class="row" data-promptbox-action-row>
      <button type="button">+</button>
      <button type="button" data-promptbox-submit-action>Send</button>
    </div>
  </form>`;
const CSS = `
  * { box-sizing: border-box; margin: 0; }
  body { font: 14px/20px sans-serif; }
  .pane { position: fixed; inset: 0 0 0 280px; display: flex; flex-direction: column; justify-content: flex-end;
    align-items: center; padding: 0 16px 40px; }
  @media (max-width: 767px) { .pane { left: 0; padding-bottom: 24px; } }
  form { width: 100%; max-width: 760px; padding: 8px; border: 1px solid #999; border-radius: 12px; }
  .draft { height: 56px; }
  .row { display: flex; justify-content: space-between; height: 48px; }`;

const PHONE = { width: 390, height: 844 };
const KEYBOARD = { width: 390, height: 480 };
const DESKTOP = { width: 1440, height: 900 };

async function openPage(
  size: { width: number; height: number },
  {
    dragged,
    before = false,
    still = true,
  }: { dragged?: { x: number; y: number }; before?: boolean; still?: boolean } = {},
) {
  const page = await browser.newPage({ viewport: size, hasTouch: size.width < 768 });
  await page.route("http://bb.test/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><style>${CSS}\n${APP_CSS}</style><div class="pane">${composer("main")}</div><div id="toolbar"></div>`,
    }),
  );
  await page.goto(`http://bb.test/${before ? "#before" : ""}`);
  if (dragged) {
    await page.evaluate(
      (at) => localStorage.setItem("feedback-toolbar-position", JSON.stringify(at)),
      dragged,
    );
  }
  await page.addScriptTag({ content: script, type: "module" });
  await page.getByRole("group", { name: "Feedback controls" }).waitFor();
  if (still) {
    // End the vendored toolbar's 0.5s entrance animation immediately without affecting clearance logic.
    await page.evaluate(() => {
      const root = document.querySelector("agentation-toolbar")?.shadowRoot;
      if (!root) return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync("*, *::before, *::after { animation-duration: 0s !important; }");
      root.adoptedStyleSheets = [sheet, ...root.adoptedStyleSheets];
      for (const anim of root.getAnimations()) anim.finish();
    });
  }
  if (before) {
    await waitClear(page, { before: true });
  } else {
    await waitClear(page);
  }
  return page;
}

/** Waits for the toolbar to finish its clearance check instead of sleeping 700 ms. */
async function waitClear(
  page: Page,
  { before = false, expectedTop }: { before?: boolean; expectedTop?: number } = {},
) {
  await page.waitForFunction(
    ({ before, expectedTop }) => {
      const root = document.querySelector("agentation-toolbar")?.shadowRoot;
      const bar = root?.querySelector("[data-agentation-toolbar]")?.firstElementChild;
      if (!bar) return false;
      const box = bar.getBoundingClientRect();
      if (Math.round(box.height) !== 44) return false;
      if (before) return true;
      if (expectedTop !== undefined) return Math.round(box.top) === expectedTop;
      const covered = [
        ...document.querySelectorAll("[data-promptbox-action-row], [data-promptbox-submit-action]"),
      ].some((element) => {
        const other = element.getBoundingClientRect();
        return (
          box.left < other.right &&
          other.left < box.right &&
          box.top < other.bottom &&
          other.top < box.bottom
        );
      });
      return (
        !covered &&
        box.top >= 0 &&
        box.left >= 0 &&
        box.right <= innerWidth &&
        box.bottom <= innerHeight
      );
    },
    { before, expectedTop },
    { timeout: 3_000 },
  );
}

async function measure(page: Page) {
  return page.evaluate(() => {
    const bar = document
      .querySelector("agentation-toolbar")!
      .shadowRoot!.querySelector("[data-agentation-toolbar]")!.firstElementChild!;
    const box = bar.getBoundingClientRect();
    const covered = [
      ...document.querySelectorAll("[data-promptbox-action-row], [data-promptbox-submit-action]"),
    ].filter((element) => {
      const other = element.getBoundingClientRect();
      return (
        box.left < other.right &&
        other.left < box.right &&
        box.top < other.bottom &&
        other.top < box.bottom
      );
    }).length;
    const inWindow =
      box.top >= 0 && box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight;
    return {
      covered,
      inWindow,
      left: Math.round(box.left),
      top: Math.round(box.top),
      height: Math.round(box.height),
    };
  });
}

describe.each([
  ["a phone", PHONE],
  ["a phone with its keyboard open", KEYBOARD],
  ["a desktop", DESKTOP],
])("the open toolbar on %s", (_name, size) => {
  test("leaves Send free and follows the composer as its draft grows and the window shrinks", async () => {
    const page = await openPage(size);
    expect(await measure(page)).toMatchObject({ covered: 0, inWindow: true, height: 44 });
    await page.addStyleTag({ content: ".draft { height: 160px !important; }" });
    await waitClear(page);
    expect(await measure(page)).toMatchObject({ covered: 0, inWindow: true });
    await page.setViewportSize({ width: size.width, height: 300 });
    await waitClear(page);
    expect(await measure(page)).toMatchObject({ covered: 0, inWindow: true });
    await page.close();
  });
});
