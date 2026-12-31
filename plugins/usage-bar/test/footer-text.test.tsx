import { browserScript } from "@bb-plugins/testing/browser";
import { resolve } from "node:path";
import { installDom } from "@bb-plugins/testing";
import {
  BB_SIDEBAR_FOOTER_CSS,
  type BbFooterItem,
  bbSidebarFooter,
  layOutBbFooter,
} from "@bb-plugins/testing/bb-sidebar-footer";
import { pageCss } from "@bb-plugins/testing/page-css";
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { type Browser, chromium, type Page } from "playwright-core";
import { footerCss } from "../src/app/footer-text.ts";
import type { ResetStore, ResetView } from "../src/app/reset-store.ts";
import { parseForecast } from "../src/server/lib/codex-reset.ts";
import feed from "./fixtures/codex-reset-forecast.json";

installDom();
const { cleanup } = await import("@testing-library/react");
const { renderSlot } = await import("@get-bb/plugin-sdk/testing/app");
const { createResetChip } = await import("../src/app/reset-chip.tsx");

const theme = await readFile(
  new URL("../../monokai/themes/bb-monokai.css", import.meta.url),
  "utf8",
);
const KEY = "plugin:usage-bar/codex-reset";
const CELL = `[data-footer-item="${KEY}"]`;

const saying = (value: string, isOld = false): ResetView => ({
  status: "countdown",
  reading: {} as never,
  readAt: 0,
  at: 0,
  countdown: { value, changesAt: Infinity, promise: {} as never },
  isOld,
  isFailed: false,
});
const COUNTDOWN = saying("21h");
const NONE: ResetView = { status: "none" };

/** What the chip really renders for `view`. */
function chip(view: ResetView): string {
  const store = { subscribe: () => () => {}, getView: () => view } as unknown as ResetStore;
  const html = renderSlot({ component: createResetChip(store, () => () => {}) }, {}).container
    .innerHTML;
  cleanup();
  // The SDK's test icon is an empty span; bb draws this.
  return html.replaceAll(
    /<span [^>]*(data-icon="\w+")><\/span>/g,
    '<svg $1 data-icon-root="" viewBox="0 0 24 24"></svg>',
  );
}
/**
 * Characters about as wide as SF Pro's widest here, on any machine: 0.577em
 * for "Reset 59m", and 0.728em for "59m" alone.
 */
const textCss = (isShort: boolean) =>
  `[data-slot="badge"] { font-family: monospace; letter-spacing: ${isShort ? 0.13 : -0.02}em; }`;
const CHIP_CSS = await pageCss(chip(COUNTDOWN));

const plain = (key: string): BbFooterItem => ({ key, icon: "<svg></svg>" });
const OTHERS = ["builtin:mobile", ...["a", "b", "c", "d", "e", "f"].map((id) => `plugin:${id}/x`)];
/** bb puts a new item last, so the chip follows two others here, as on a bb that has some. */
function items(view: ResetView): BbFooterItem[] {
  const all = OTHERS.map(plain);
  all.splice(2, 0, { key: KEY, icon: chip(view) });
  return all;
}

let browser: Browser;
let desktopPage: Page;
let touchPage: Page;
beforeAll(async () => {
  browser = await chromium.launch();
  desktopPage = await browser.newPage({ viewport: { width: 1440, height: 844 } });
  touchPage = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
});
afterAll(async () => {
  await browser?.close();
});

async function footer(
  sidebar: number,
  { themed = false, touch = false, css = footerCss(COUNTDOWN) } = {},
): Promise<Page> {
  const page = touch ? touchPage : desktopPage;
  const style = (text: string) => `<style>${text}</style>`;
  await page.setContent(
    `<html class="dark"><head><meta name="viewport" content="width=device-width">${style(CHIP_CSS)}${style(BB_SIDEBAR_FOOTER_CSS)}${style(textCss(themed))}${
      themed ? style(theme) : ""
    }${style(css)}<script>window.__layOutBbFooter = ${layOutBbFooter.toString()};</script></head><body>${bbSidebarFooter(sidebar)}</body></html>`,
  );
  expect(
    await page.evaluate(() => matchMedia("(max-width: 767px) and (pointer: coarse)").matches),
  ).toBe(touch);
  return page;
}

const setWidth = (page: Page, sidebar: number) =>
  page.evaluate((width) => {
    document.querySelector<HTMLElement>('[data-sidebar="panel"]')!.style.width = `${width}px`;
  }, sidebar);

const measure = (page: Page) =>
  page.evaluate((cell) => {
    const box = (selector: string) =>
      document.querySelector(selector)?.getBoundingClientRect().toJSON() as DOMRect | undefined;
    const words = document.querySelector<HTMLElement>(`${cell} [data-slot="badge"] > :last-child`);
    const button = document.querySelector(`${cell} button`);
    const target = button && getComputedStyle(button, "::after");
    return {
      button: box(`${cell} button`),
      badge: box(`${cell} [data-slot="badge"]`),
      glyph: box(`${cell} [data-slot="badge"] > [data-icon]`),
      words: box(`${cell} [data-slot="badge"] > :last-child`),
      text: words?.innerText,
      lines: words?.getClientRects().length,
      icon: box('[data-footer-item="builtin:mobile"] button')!,
      isCut: words ? words.scrollWidth > words.clientWidth : false,
      target: [target?.width, target?.height].map((size) => Math.round(Number.parseFloat(size!))),
      end: box("#more")!.right,
      updates: box("#updates-badge")!.left,
    };
  }, CELL);
const middle = (box: DOMRect) => box.top + box.height / 2;

describe("in bb's footer row", () => {
  test("the badge's edge holds glyph and words on one line, centred on bb's icons", async () => {
    const page = await footer(320);
    await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { button, badge, glyph, words, text, icon, isCut, target } = await measure(page);
    expect([text, isCut]).toEqual(["Reset 21h", false]);
    expect(badge!.height).toBe(16);
    expect(middle(badge!)).toBeCloseTo(middle(icon), 0);
    expect([glyph!.width, glyph!.height]).toEqual([10, 10]);
    expect(glyph!.left).toBeGreaterThan(badge!.left);
    expect(words!.left).toBeGreaterThanOrEqual(glyph!.right);
    expect(words!.right).toBeLessThan(badge!.right);
    // bb's button is the badge's size, so bb's hover fill and focus ring follow its edge.
    expect(button).toEqual(badge!);
    // Its hit area is as tall as an icon's.
    expect(target).toEqual([Math.round(badge!.width), icon.height]);
    const at = [badge!.left + 9, middle(badge!) - icon.height / 2 + 1] as const;
    const hit = await page.evaluate(
      ([x, y]) => document.elementFromPoint(x, y)?.closest("[data-footer-item]")?.outerHTML,
      at,
    );
    expect(hit).toContain(KEY);
  });

  test.each([
    ["a countdown", COUNTDOWN],
    ["an old reading", saying("59m", true)],
  ])(
    "for %s it never flickers, is cut, or runs into bb's update badge, at any sidebar width",
    async (_, view) => {
      const page = await footer(240, { css: footerCss(view) });
      const failures = await page.evaluate(
        ({ all, key, cell }) => {
          const layOut = (globalThis as unknown as { __layOutBbFooter: typeof layOutBbFooter })
            .__layOutBbFooter;
          const panel = document.querySelector<HTMLElement>('[data-sidebar="panel"]')!;
          const bad: string[] = [];
          for (let sidebar = 240; sidebar <= 460; sidebar += 4) {
            panel.style.width = `${sidebar}px`;
            const shown = layOut(all);
            const words = document.querySelector<HTMLElement>(
              `${cell} [data-slot="badge"] > :last-child`,
            );
            const end = document.querySelector("#more")!.getBoundingClientRect().right;
            const updates = document.querySelector("#updates-badge")!.getBoundingClientRect().left;
            if (sidebar >= 320 && !shown.includes(key)) bad.push(`missing at ${sidebar}`);
            if (end > updates) bad.push(`overlap at ${sidebar}: ${end} > ${updates}`);
            if (words && words.scrollWidth > words.clientWidth) bad.push(`cut at ${sidebar}`);
          }
          return bad;
        },
        { all: items(view), key: KEY, cell: CELL },
      );
      expect(failures).toEqual([]);
      await setWidth(page, 240);
      await page.evaluate(() => document.querySelector("#updates-badge")!.remove());
      expect(await page.evaluate(layOutBbFooter, items(view))).toContain(KEY);
    },
  );

  test("with no countdown the row is the one it would be without the item", async () => {
    const page = await footer(240, { css: footerCss(NONE) });
    const without = OTHERS.map(plain);
    const mismatches = await page.evaluate(
      ({ withNone, withoutItem, key }) => {
        const layOut = (globalThis as unknown as { __layOutBbFooter: typeof layOutBbFooter })
          .__layOutBbFooter;
        const panel = document.querySelector<HTMLElement>('[data-sidebar="panel"]')!;
        const boxes = () =>
          [...document.querySelectorAll("#items > li")]
            .map((cell) => [cell.getAttribute("data-footer-item"), cell.getBoundingClientRect().x])
            .filter(([, x]) => x !== 0);
        const bad: string[] = [];
        for (const step of [4, -4]) {
          for (
            let sidebar = step > 0 ? 200 : 460;
            sidebar >= 200 && sidebar <= 460;
            sidebar += step
          ) {
            panel.style.width = `${sidebar}px`;
            const shown = layOut(withNone).filter((k) => k !== key);
            const row = boxes();
            const control = layOut(withoutItem);
            const controlRow = boxes();
            if (JSON.stringify(shown) !== JSON.stringify(control))
              bad.push(`shown@${sidebar}/${step}`);
            if (JSON.stringify(row) !== JSON.stringify(controlRow))
              bad.push(`boxes@${sidebar}/${step}`);
          }
        }
        return bad;
      },
      {
        withNone: items(NONE),
        withoutItem: without,
        key: KEY,
      },
    );
    expect(mismatches).toEqual([]);
  });

  test("the same holds on a touch screen without a theme, with a 44px target", async () => {
    const page = await footer(335, { touch: true });
    const shown = await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { end, updates, isCut, target } = await measure(page);
    expect(shown).toContain(KEY);
    expect(end).toBeLessThanOrEqual(updates);
    expect(isCut).toBe(false);
    expect(Math.min(...target)).toBeGreaterThanOrEqual(44);
    const empty = await footer(335, { touch: true, css: footerCss(NONE) });
    const kept = await empty.evaluate(layOutBbFooter, items(NONE));
    const control = await empty.evaluate(layOutBbFooter, OTHERS.map(plain));
    expect(kept.filter((key) => key !== KEY)).toEqual(control);
  });

  test("without these rules, a plain icon is left", async () => {
    const page = await footer(320, { css: "" });
    await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { button, icon, badge } = await measure(page);
    expect([button!.width, button!.height]).toEqual([icon.width, icon.height]);
    expect(badge!.width).toBe(0);
  });
});

describe("in Monokai's phone column", () => {
  const phone = (view: ResetView) =>
    footer(335, { themed: true, touch: true, css: footerCss(view) });

  test.each(["21h", "59m"])("%s is a chip in a 44px tile", async (value) => {
    const view = saying(value);
    const page = await phone(view);
    const all = items(view);
    const shown = await page.evaluate(layOutBbFooter, all);
    const { button, badge, glyph, words, text, icon, isCut, target } = await measure(page);
    const rail = await page.evaluate(
      () => document.querySelector(".rail")!.getBoundingClientRect().width,
    );
    expect([text, isCut]).toEqual([value, false]);
    expect(button).toEqual(badge!);
    expect(words!.left).toBeGreaterThanOrEqual(glyph!.right);
    // Centred over bb's icons, and inside the rail.
    expect(badge!.left + badge!.width / 2).toBeCloseTo(icon.left + icon.width / 2, 0);
    expect(glyph!.width).toBe(10);
    expect(words!.width).toBeGreaterThan(value.length * 7);
    expect(badge!.left).toBeGreaterThanOrEqual(1);
    expect(badge!.right).toBeLessThanOrEqual(rail - 1);
    expect(Math.min(...target)).toBeGreaterThanOrEqual(44);
    // Its target ends before the icons' above and below.
    expect(middle(badge!) - 22).toBeGreaterThanOrEqual(icon.bottom);
    // Monokai's column fits 8 items; the room this chip takes in a row must not shrink that.
    expect(shown).toHaveLength(all.length);
  });

  test("with no countdown the column is the one it would be without the item", async () => {
    const page = await phone(NONE);
    const others = [...OTHERS, "plugin:g/x", "plugin:h/x"].map(plain);
    const column = () =>
      page.evaluate(() =>
        [...document.querySelectorAll("#items > li > button")]
          .map((button) => button.getBoundingClientRect())
          .filter(({ width }) => width > 0)
          .map(({ x, y }) => [x, y]),
      );
    await page.evaluate(layOutBbFooter, others.toSpliced(2, 0, { key: KEY, icon: chip(NONE) }));
    const shown = await column();
    await page.evaluate(layOutBbFooter, others);
    expect(shown).toEqual(await column());
  });
});

describe("when the reset's time comes", () => {
  const NOW = Date.parse("2026-12-30T07:58:30Z");
  const TARGET = Date.parse("2026-12-30T07:59:59.999Z");
  const PAGE_URL = "http://bb.test/";
  let script: string;
  beforeAll(async () => {
    script = await browserScript(resolve(import.meta.dirname, "fixtures/footer-page.tsx"), {
      alias: { "@get-bb/plugin-sdk/app": resolve(import.meta.dirname, "fixtures/sdk-app.tsx") },
    });
  });

  const answer = (reading: object = {}, failed = true) => ({
    ok: true,
    result: {
      enabled: true,
      reading: { ...parseForecast(feed), updatedAt: NOW, ...reading },
      ageMs: 0,
      failed,
      pending: false,
    },
  });
  async function open({ folded = false, phone = false } = {}) {
    const page = await browser.newPage(
      phone ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } : {},
    );
    let asked = 0;
    let next: Promise<object> | object = answer();
    await page.clock.install({ time: NOW });
    await page.route(`${PAGE_URL}**`, async (route) => {
      if (route.request().method() === "GET")
        return route.fulfill({
          contentType: "text/html",
          body: `<!doctype html><meta name="viewport" content="width=device-width"><div id="root"></div><script>${script.replaceAll("</script", "<\\/script")}</script>`,
        });
      asked++;
      await route.fulfill({ json: await next });
    });
    await page.goto(folded ? `${PAGE_URL}?folded` : PAGE_URL);
    await page.waitForFunction(() =>
      document.querySelector("[data-usage-bar-footer]")?.textContent?.includes("reset-chip"),
    );
    const focused = () =>
      page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
    return {
      page,
      focused,
      asked: () => asked,
      answerNext: (value: Promise<object>) => {
        next = value;
      },
      openDetails: async () => {
        if (folded) await page.click("#sidebar-footer-more");
        await page.click(folded ? "#entry" : "#chip");
        await page.waitForSelector("[data-usage-bar-details]");
      },
      end: async () => {
        await page.clock.pauseAt(TARGET - 1_000);
        expect(await page.locator("#chip").count()).toBe(folded ? 0 : 1);
        if (!folded) expect(await page.locator("#chip").isVisible()).toBe(true);
        await page.clock.runFor(1_001);
        await page.waitForSelector("#details", { state: "detached" });
      },
    };
  }

  test("the chip leaves by itself, with no new read, for Tab and screen readers too", async () => {
    const { page, end, focused, asked } = await open();
    await page.focus("#composer");
    await page.keyboard.press("Tab");
    expect(await focused()).toBe("chip");
    await page.focus("#composer");
    const button = page.getByRole("button", { name: "Codex reset" });
    expect(await button.count()).toBe(1);
    await end();
    expect([await page.locator("#chip").isVisible(), await button.count(), asked()]).toEqual([
      false,
      0,
      1,
    ]);
    expect(await focused()).toBe("composer");
    await page.keyboard.press("Tab");
    expect(await focused()).toBe("sidebar-footer-more");
    await page.close();
  });

  test("focus on the chip, or inside its open details, goes to More", async () => {
    for (const where of ["#chip", "[data-usage-bar-details] button"]) {
      const { page, openDetails, end, focused } = await open();
      await openDetails();
      await page.focus(where);
      await end();
      expect([where, await focused()]).toEqual([where, "sidebar-footer-more"]);
      await page.close();
    }
  });

  test("focus elsewhere stays there, with the chip in the row or folded into More", async () => {
    for (const folded of [false, true]) {
      const { page, openDetails, end, focused } = await open({ folded });
      await openDetails();
      await page.focus("#composer");
      await end();
      expect([folded, await focused()]).toEqual([folded, "composer"]);
      await page.close();
    }
  });

  test("focus on the entry in the More menu stays in the menu, or in its drawer on a phone", async () => {
    for (const phone of [false, true]) {
      const { page, end, focused } = await open({ folded: true, phone });
      await page.focus("#sidebar-footer-more");
      await page.keyboard.press("Enter");
      await page.focus("#entry");
      await end();
      const menu = page.locator(phone ? "[data-persistent-drawer-content]" : '[role="menu"]');
      expect(await page.locator("#entry").isVisible()).toBe(false);
      expect(await menu.evaluate((element) => element.contains(document.activeElement))).toBe(true);
      // The menu still answers the keyboard.
      await page.keyboard.press(phone ? "Tab" : "ArrowDown");
      expect(await focused()).toBe("customize");
      await page.close();
    }
  });

  test("Tab in a phone's More drawer passes over the entry while there is no countdown", async () => {
    const { page, focused, answerNext } = await open({ folded: true, phone: true });
    answerNext(Promise.resolve(answer({ promise: null }, false)));
    await page.reload();
    await page.waitForSelector("#sidebar-footer-more");
    await page.focus("#sidebar-footer-more");
    await page.keyboard.press("Enter");
    await page.locator("#customize").waitFor();
    expect(await page.locator("#entry").isVisible()).toBe(false);
    const press = async (key: string) => {
      await page.locator("[data-persistent-drawer-content]").focus();
      await page.keyboard.press(key);
      return focused();
    };
    expect([await press("Tab"), await press("Shift+Tab")]).toEqual(["customize", "customize"]);
    // The content script ends while the drawer and its icon stay: the entry is bb's again.
    await page.evaluate(() => (globalThis as unknown as { stopScript(): void }).stopScript());
    expect(await page.locator("#entry").isVisible()).toBe(true);
    expect([await press("Tab"), await press("Shift+Tab")]).toEqual(["entry", "customize"]);
    await page.close();
  });

  describe("Retry", () => {
    async function retry() {
      const opened = await open();
      const { page, openDetails, answerNext, asked } = opened;
      await openDetails();
      const button = page.locator("[data-usage-bar-details] button");
      await button.focus();
      const answers = Promise.withResolvers<object>();
      answerNext(answers.promise);
      await page.keyboard.press("Enter");
      await page.waitForSelector('[data-usage-bar-details] button[aria-disabled="true"]');
      expect(await button.evaluate((element) => element === document.activeElement)).toBe(true);
      // A second press, by key or pointer, asks nobody.
      await page.keyboard.press("Enter");
      await button.click({ force: true });
      expect(asked()).toBe(2);
      return { ...opened, button, resolve: answers.resolve };
    }
    const isInDetails = (page: Page) =>
      page.evaluate(() => !!document.activeElement?.closest("[data-usage-bar-details]"));

    test("hands its focus to More when the answer has no countdown", async () => {
      const { page, resolve, focused } = await retry();
      resolve(answer({ promise: null }, false));
      await page.waitForSelector("#details", { state: "detached" });
      expect(await focused()).toBe("sidebar-footer-more");
      await page.close();
    });

    test("leaves its focus in the details when the read works, and keeps it when that fails", async () => {
      for (const failed of [false, true]) {
        const { page, resolve, button } = await retry();
        resolve(answer({}, failed));
        await page.waitForFunction(
          () => !document.querySelector('[data-usage-bar-details] button[aria-disabled="true"]'),
        );
        expect([failed, await button.count(), await isInDetails(page)]).toEqual([
          failed,
          failed ? 1 : 0,
          true,
        ]);
        if (failed)
          expect(await button.evaluate((element) => element === document.activeElement)).toBe(true);
        await page.close();
      }
    });
  });

  test("a window in the background has lost it when it is shown again", async () => {
    const { page } = await open();
    const setState = (state: string) =>
      page.evaluate((value) => {
        Object.defineProperty(document, "visibilityState", { value, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
        return document.querySelector("#chip")!.checkVisibility();
      }, state);
    expect(await setState("hidden")).toBe(true);
    await page.clock.runFor(3 * 60 * 60_000);
    expect(await setState("visible")).toBe(false);
    await page.close();
  });
});
