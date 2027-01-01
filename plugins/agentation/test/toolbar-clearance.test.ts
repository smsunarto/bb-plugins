import { browserScript } from "@bb-plugins/testing/browser";
/** Opens the real toolbar over a composer in Chromium and measures that Send stays free. */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { clearanceShift } from "../lib/toolbar-clearance.ts";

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

type SettingsCase = { dragged?: { x: number; y: number }; draft?: number };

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

test("the open toolbar covers the action row without clearance", async () => {
  const page = await openPage(PHONE, { before: true });
  expect((await measure(page)).covered).toBeGreaterThan(0);
  await page.close();
});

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

describe.each([
  ["at its corner over the keyboard", KEYBOARD, {}],
  ["moved to the top by a tall draft", { width: 390, height: 300 }, { draft: 160 }],
  ["dragged up on a desktop", DESKTOP, { dragged: { x: 600, y: 200 } }],
])("the settings of a toolbar %s", (_name, size, { draft, ...options }: SettingsCase) => {
  test("stay in the window, scroll to their last control, and give Send back", async () => {
    const page = await openPage(size, options);
    if (draft) {
      await page.addStyleTag({ content: `.draft { height: ${draft}px !important; }` });
      await waitClear(page);
    }
    const open = page.getByRole("button", { name: /settings/i }).first();
    await open.click();
    const panelLocator = page.getByRole("group", { name: "Feedback settings" });
    await panelLocator.waitFor();
    await page.waitForFunction(
      (height) => {
        const root = document.querySelector("agentation-toolbar")?.shadowRoot;
        const p = root?.querySelector('[role="group"][aria-label="Feedback settings"]');
        if (!p) return false;
        const box = p.getBoundingClientRect();
        return box.height > 0 && box.top >= 8 && box.bottom <= height - 8;
      },
      size.height,
      { timeout: 3_000 },
    );
    const panel = (await panelLocator.boundingBox())!;
    expect(panel.x).toBeGreaterThanOrEqual(0);
    expect(panel.x + panel.width).toBeLessThanOrEqual(size.width);
    expect(panel.y).toBeGreaterThanOrEqual(8);
    expect(panel.y + panel.height).toBeLessThanOrEqual(size.height - 8);
    const bar = await measure(page);
    expect(panel.y + panel.height <= bar.top || panel.y >= bar.top + bar.height).toBe(true);

    const lastRow = page.getByRole("button", { name: "Manage MCP & Webhooks" });
    await lastRow.scrollIntoViewIfNeeded();
    const last = (await lastRow.boundingBox())!;
    expect(last.y).toBeGreaterThanOrEqual(panel.y);
    expect(last.y + last.height).toBeLessThanOrEqual(panel.y + panel.height);

    await page.keyboard.press("Escape");
    await panelLocator.waitFor({ state: "detached" });
    await waitClear(page);
    expect((await measure(page)).covered).toBe(0);
    await page.locator("[data-promptbox-submit-action]").click({ trial: true, timeout: 2000 });
    await page.close();
  });
});

test("a spot the user chose is kept where it covers no controls", async () => {
  // The box is 337px wide with the 297px bar at its right.
  const page = await openPage(DESKTOP, { dragged: { x: 600, y: 200 } });
  expect(await measure(page)).toMatchObject({ covered: 0, left: 640, top: 200 });
  await page.close();
});

test("a spot over the controls is given back once they move away", async () => {
  const page = await openPage(DESKTOP, { dragged: { x: 600, y: 790 } });
  expect((await measure(page)).covered).toBe(0);
  expect((await measure(page)).top).toBeLessThan(700);
  await page.evaluate(() => document.querySelector("#main")!.remove());
  await waitClear(page, { expectedTop: 790 });
  expect(await measure(page)).toMatchObject({ left: 640, top: 790 });
  await page.close();
});

test("a drag starts where the toolbar is drawn, and a drop on Send ends above the composer", async () => {
  const page = await openPage(DESKTOP);
  const drawn = await measure(page);
  // The bar's own edge, beside its buttons.
  const grab = { x: drawn.left + 3, y: drawn.top + 22 };
  await page.mouse.move(grab.x, grab.y);
  await page.mouse.down();
  await page.mouse.move(grab.x - 200, grab.y - 100, { steps: 5 });
  expect(await measure(page)).toMatchObject({ left: drawn.left - 200, top: drawn.top - 100 });

  const send = (await page.locator("[data-promptbox-submit-action]").boundingBox())!;
  await page.mouse.move(send.x - 200, send.y + 10, { steps: 5 });
  await page.mouse.up();
  await waitClear(page);
  expect(await measure(page)).toMatchObject({ covered: 0, inWindow: true });
  await page.close();
});

test("a drag never paints a jump, also while the page's animations are paused", async () => {
  const page = await openPage(DESKTOP);
  for (const paused of [false, true]) {
    if (paused) await page.keyboard.press("p");
    const drawn = await measure(page);
    const grab = { x: drawn.left + 3, y: drawn.top + 22 };
    // Every painted frame of the drag: the bar moves up with the pointer, never down.
    await page.evaluate(() => {
      const state = window as unknown as {
        seen: IntersectionObserverEntry[];
        __agentation_freeze?: { origRAF: typeof requestAnimationFrame };
      };
      const nextFrame = state.__agentation_freeze?.origRAF ?? requestAnimationFrame;
      const bar = document
        .querySelector("agentation-toolbar")!
        .shadowRoot!.querySelector("[data-agentation-toolbar]")!;
      const seen: IntersectionObserverEntry[] = (state.seen = []);
      // An intersection is measured as its frame is painted, after every other frame callback.
      const sample = () => {
        if (state.seen !== seen) return;
        new IntersectionObserver(([entry], observer) => {
          seen.push(entry!);
          observer.disconnect();
        }).observe(bar);
        nextFrame(sample);
      };
      nextFrame(sample);
    });
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    await page.mouse.move(grab.x, grab.y - 150, { steps: 30 });
    const tops = await page.evaluate(() => {
      const state = window as unknown as { seen: IntersectionObserverEntry[] };
      const { seen } = state;
      state.seen = [];
      // Two frames' observers can report in either order.
      return seen
        .sort((one, other) => one.time - other.time)
        .map((entry) => entry.boundingClientRect.top);
    });
    expect(tops.length).toBeGreaterThan(5);
    expect(Math.max(...tops)).toBeLessThanOrEqual(drawn.top);
    expect(tops).toEqual([...tops].sort((one, other) => other - one));

    const send = (await page.locator("[data-promptbox-submit-action]").boundingBox())!;
    await page.mouse.move(send.x - 200, send.y + 10, { steps: 5 });
    await page.mouse.up();
    await waitClear(page);
    expect((await measure(page)).covered).toBe(0);
  }
  await page.close();
});

test("stopping takes back everything it drew and nothing of the toolbar's own", async () => {
  const styles = (page: Page) =>
    page.evaluate(() => {
      const root = document.querySelector("agentation-toolbar")!.shadowRoot!;
      return {
        sheets: root.adoptedStyleSheets.length,
        inline: ["[data-agentation-toolbar]", "[data-agentation-settings-panel]"].map((selector) =>
          root.querySelector(selector)!.getAttribute("style"),
        ),
      };
    });
  const dragged = { x: 600, y: 790 };
  const before = await openPage(DESKTOP, { dragged, before: true, still: false });
  const page = await openPage(DESKTOP, { dragged, still: false });
  expect((await measure(page)).covered).toBe(0);
  await page.evaluate(() => dispatchEvent(new Event("stop-clearance")));
  expect(await styles(page)).toEqual({ ...(await styles(before)), sheets: 0 });
  expect(await measure(page)).toEqual(await measure(before));
  await Promise.all([page.close(), before.close()]);
});

test("two composers in one column are both left free", () => {
  const box = (top: number, bottom: number) => ({ left: 0, right: 400, top, bottom });
  const home = { left: 100, right: 380, top: 720, bottom: 764 };
  const shift = clearanceShift(home, [
    { controls: box(720, 768), composer: box(650, 776) },
    { controls: box(590, 638), composer: box(520, 646) },
  ]);
  expect(home.top + shift).toBe(520 - 8 - 44);
  expect(clearanceShift(home, [])).toBe(0);
});
