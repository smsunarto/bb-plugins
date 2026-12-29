import {
  BB_SIDEBAR_FOOTER_CSS,
  type BbFooterItem,
  bbSidebarFooter,
  layOutBbFooter,
} from "@bb-plugins/testing/bb-sidebar-footer";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { type Browser, chromium, type Page } from "playwright-core";
import { chipText, isMarked } from "../src/app/chip-text.ts";
import { footerCss } from "../src/app/footer-text.ts";
import type { ChipState } from "../src/app/chip-state.ts";
import type { ResetView } from "../src/app/reset-store.ts";

type ChipKind = ChipState["kind"];

const theme = await readFile(
  new URL("../../monokai/themes/bb-monokai.css", import.meta.url),
  "utf8",
);
const KEY = "plugin:usage-bar/codex-reset";

/** What reset-chip.tsx renders, with what its utility classes do. */
const chip = (long: string, short: string, isMarked: boolean) => `
  <span data-bb-plugin="usage-bar" data-usage-bar-reset="" class="chip">
    <svg class="glyph" style="${isMarked ? "" : "display: var(--usage-bar-reset-glyph, block)"}"></svg>
    <span class="long" style="display: var(--usage-bar-reset-long, none)">${long}</span>
    <span class="short" style="display: var(--usage-bar-reset-short, none)">${short}</span>
  </span>`;
const CHIP_CSS = `
  @layer utilities {
    .chip { display: flex; width: 100%; height: 100%; min-width: 0; align-items: center; justify-content: center; gap: 4px; }
    .glyph { flex-shrink: 0; width: 16px; height: 16px; }
    .long, .short { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: monospace; }
    /* 7px a character on any machine, as wide as SF Pro's widest label at 12px. */
    .long { font-size: 11.6px; line-height: 16px; } .short { max-width: 100%; font-size: 10px; line-height: 14px; }
  }
`;
const plain = (key: string): BbFooterItem => ({ key, icon: "<svg></svg>" });
/** bb puts a new item last, so the chip follows two others here, as on a bb that has some. */
function items(view: ResetView): BbFooterItem[] {
  const text = chipText(view)!;
  return [
    plain("builtin:mobile"),
    plain("plugin:a/x"),
    { key: KEY, icon: chip(text.long, text.short, isMarked(view)) },
    ...["b", "c", "d", "e", "f"].map((id) => plain(`plugin:${id}/x`)),
  ];
}
const saying = (value: string, isOld = false, kind: ChipKind = "countdown"): ResetView => ({
  status: "ready",
  reading: {} as never,
  readAt: 0,
  at: 0,
  chip: { kind, value, changesAt: Infinity, promise: null },
  isOld,
  isFailed: false,
});
const COUNTDOWN = saying("21h");
const VIEWS: [string, ResetView][] = [
  ["a countdown", COUNTDOWN],
  ["the last minutes", saying("59m")],
  ["due", saying("due")],
  ["the largest chance", saying("100%")],
  ["a confirmed reset", saying("2h ago")],
  ["a reset minutes ago", saying("59m ago")],
  ["an old reading", saying("59m ago", true)],
  ["no reading", { status: "unread" }],
];

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function footer(
  sidebar: number,
  { themed = false, touch = false, css = footerCss(COUNTDOWN) } = {},
): Promise<Page> {
  const page = await browser.newPage({
    viewport: { width: touch ? 390 : 1440, height: 844 },
    hasTouch: touch,
    isMobile: touch,
  });
  const style = (text: string) => `<style>${text}</style>`;
  await page.setContent(
    `<html class="dark"><head><meta name="viewport" content="width=device-width">${style(BB_SIDEBAR_FOOTER_CSS)}${style(CHIP_CSS)}${
      themed ? style(theme) : ""
    }${style(css)}</head><body>${bbSidebarFooter(sidebar)}</body></html>`,
  );
  expect(
    await page.evaluate(() => matchMedia("(max-width: 767px) and (pointer: coarse)").matches),
  ).toBe(touch);
  return page;
}

const measure = (page: Page) =>
  page.evaluate((key) => {
    const box = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const long = document.querySelector<HTMLElement>(".long");
    const last = box("#more")!;
    return {
      chip: box(`[data-footer-item="${key}"] button`)?.toJSON() as DOMRect | undefined,
      icon: box('[data-footer-item="builtin:mobile"] button')?.toJSON() as DOMRect | undefined,
      long: long?.offsetWidth,
      short: document.querySelector<HTMLElement>(".short")?.offsetWidth,
      isCut: long ? long.scrollWidth > long.clientWidth : false,
      end: last.right,
      badge: box("#updates-badge")!.left,
    };
  }, KEY);

describe("in bb's footer row", () => {
  test("holds its text on one line beside bb's icons, at bb's icon height", async () => {
    const page = await footer(320);
    await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { chip, icon, long, short, isCut } = await measure(page);
    expect([chip!.top, chip!.height]).toEqual([icon!.top, icon!.height]);
    expect(long).toBeGreaterThan(40);
    expect([short, isCut]).toEqual([0, false]);
    // As wide as its text: words and padding.
    expect(chip!.width).toBeCloseTo(long! + 10, 0);
    await page.close();
  });

  test.each(VIEWS)(
    "for %s it never flickers, is cut, or runs into bb's update badge, at any sidebar width",
    async (_, view) => {
      const page = await footer(240, { css: footerCss(view) });
      for (let sidebar = 240; sidebar <= 460; sidebar += 4) {
        await page.evaluate((width) => {
          document.querySelector<HTMLElement>('[data-sidebar="panel"]')!.style.width = `${width}px`;
        }, sidebar);
        const shown = await page.evaluate(layOutBbFooter, items(view));
        const { end, badge, isCut } = await measure(page);
        // At the narrowest widths bb's update badge takes the chip's place in the row.
        if (sidebar >= 320) expect(shown).toContain(KEY);
        expect(end).toBeLessThanOrEqual(badge);
        expect(isCut).toBe(false);
      }
      await page.close();
    },
  );

  test.each(VIEWS.slice(0, 4))("for %s it fits bb's narrowest sidebar", async (_, view) => {
    const page = await footer(240, { css: footerCss(view) });
    await page.evaluate(() => document.querySelector("#updates-badge")!.remove());
    expect(await page.evaluate(layOutBbFooter, items(view))).toContain(KEY);
    await page.close();
  });

  test("the same holds on a touch screen without a theme", async () => {
    const page = await footer(335, { touch: true });
    const shown = await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { end, badge, isCut } = await measure(page);
    expect(shown).toContain(KEY);
    expect(end).toBeLessThanOrEqual(badge);
    expect(isCut).toBe(false);
    await page.close();
  });

  test("without these rules, a plain icon is left", async () => {
    const page = await footer(320, { css: "" });
    await page.evaluate(layOutBbFooter, items(COUNTDOWN));
    const { chip, icon, long, short } = await measure(page);
    expect([chip!.width, chip!.height]).toEqual([icon!.width, icon!.height]);
    expect([long, short]).toEqual([0, 0]);
    await page.close();
  });
});

describe("in Monokai's phone column", () => {
  test("is a 44px tile with the short form, stacked with bb's icons", async () => {
    // The widest a tile says of a reading.
    const view = saying("5h ago", false, "confirmed");
    const page = await footer(335, { themed: true, touch: true, css: footerCss(view) });
    const all = items(view);
    const shown = await page.evaluate(layOutBbFooter, all);
    const { chip, icon, long: wide, short } = await measure(page);
    expect([chip!.width, chip!.height, chip!.left]).toEqual([44, 44, icon!.left]);
    expect(chip!.top).toBeGreaterThanOrEqual(icon!.bottom);
    expect(wide).toBe(0);
    expect(short).toBeGreaterThan(20);
    const isInside = await page.evaluate(() => {
      const tile = document.querySelector(".chip")!.closest("button")!.getBoundingClientRect();
      return [".glyph", ".short"].every((part) => {
        const box = document.querySelector(`.chip ${part}`)!.getBoundingClientRect();
        return (
          box.top >= tile.top &&
          box.bottom <= tile.bottom &&
          box.left >= tile.left &&
          box.right <= tile.right
        );
      });
    });
    expect(isInside).toBe(true);
    expect(
      await page.evaluate(() => {
        const text = document.querySelector(".chip .short")!;
        return text.scrollWidth > text.clientWidth;
      }),
    ).toBe(false);
    // A text longer than any the chip has ends in an ellipsis inside the tile.
    const long = await page.evaluate(() => {
      const text = document.querySelector<HTMLElement>(".chip .short")!;
      const button = text.closest("button")!;
      text.textContent = "1234567890 ago";
      const [box, tile] = [text.getBoundingClientRect(), button.getBoundingClientRect()];
      return {
        isInside: box.left >= tile.left && box.right <= tile.right,
        isCut: text.scrollWidth > text.clientWidth,
        spills: button.scrollWidth > button.clientWidth,
      };
    });
    expect(long).toEqual({ isInside: true, isCut: true, spills: false });
    // Monokai's column fits 8 items; the room this chip takes in a row must not shrink that.
    expect(shown).toHaveLength(all.length);
    await page.close();
  });
});
