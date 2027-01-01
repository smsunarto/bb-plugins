// Where a dragged rail icon's gap opens, in Chromium: dnd-kit picks it from measured rectangles,
// which jsdom has none of. What a move saves and what ends a drag is in rail-reorder.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { chromium, type Browser, type Page } from "playwright-core";
import { browserScript } from "@bb-plugins/testing/browser";

let browser: Browser;
let script: string;
const css = readFileSync(join(import.meta.dirname, "../app.css"), "utf8");

beforeAll(async () => {
  script = await browserScript(join(import.meta.dirname, "rail-drag.page.tsx"), {
    stub: {
      specifier: "@get-bb/plugin-sdk/app",
      source: "export const experimental_SidebarNavigationIcon = () => null, useSdk = null;",
    },
  });
  browser = await chromium.launch();
});
afterAll(() => browser?.close());

/** A rail of twelve icons, 36px apart. */
async function open({ height, scrolled }: { height: number; scrolled: number }) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  await page.setContent(`<!doctype html><style>${css}
    body { margin: 0 } nav { width: 48px; height: ${height}px }
    .column { display: flex; flex-direction: column; align-items: center; gap: 4px }</style>`);
  await page.addScriptTag({ content: script });
  await page.locator("[data-id]").first().waitFor();
  await page.locator(".gtd-rail-scroll").evaluate((rail, top) => (rail.scrollTop = top), scrolled);
  return page;
}

/** The middle of each icon from the top of the page, in the rail's order. */
const middles = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll("[data-id]")].map((icon) => {
      const { top, height } = icon.getBoundingClientRect();
      return top + height / 2;
    }),
  );
const order = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>("[data-id]")].map((icon) => icon.dataset["id"]),
  );

/** Presses the icon at `index` and has the mouse at each of `moves`, in px from the press. */
type Drag = (page: Page, index: number, from: number, moves: readonly number[]) => Promise<void>;
const drags: Record<string, Drag> = {
  /** The browser can deliver several moves before React draws the first. */
  "moves in one task": (page, index, from, moves) =>
    page.evaluate(
      ([index, from, moves]) => {
        const at = (y: number) => ({
          bubbles: true,
          isPrimary: true,
          pointerId: 1,
          pointerType: "mouse",
          ctrlKey: true,
          metaKey: true,
          clientX: 24,
          clientY: from + y,
        });
        const icon = document.querySelectorAll("[data-id]")[index]!;
        icon.dispatchEvent(new PointerEvent("pointerdown", at(0)));
        for (const y of moves) document.dispatchEvent(new PointerEvent("pointermove", at(y)));
      },
      [index, from, moves] as const,
    ),
  "a quick mouse": async (page, _index, from, moves) => {
    await page.mouse.move(24, from);
    await page.keyboard.down("ControlOrMeta");
    await page.mouse.down();
    for (const y of moves) await page.mouse.move(24, from + y);
  },
};

describe("the gap while a rail icon is dragged", () => {
  for (const [rail, setup] of Object.entries({
    "a rail that fits": { height: 600, scrolled: 0 },
    // Far enough from both edges that the rail does not scroll by itself.
    "a scrolled rail": { height: 320, scrolled: 90 },
  }))
    for (const [how, drag] of Object.entries(drags))
      it(`opens at the slot nearest the lifted icon, which the drop saves: ${how} on ${rail}`, async () => {
        const page = await open(setup);
        try {
          const slots = await middles(page);
          const index = slots.findIndex((slot) => slot > 140);
          // Past each half-way mark and short of it, down and up, from off the icon's middle too.
          for (const [by, grab] of [
            [45, 0],
            [-45, 0],
            [60, 10],
            [-60, -10],
            [17, 0],
            [-30, 0],
          ] as const) {
            const before = await order(page);
            const start = Math.sign(by) * 12;
            await drag(page, index, slots[index]! + grab, [start, by]);
            const end = slots[index]! + by;
            await expect
              .poll(() =>
                page.evaluate(() => {
                  const box = document.querySelector(".gtd-rail-lifted")?.getBoundingClientRect();
                  return box && box.top + box.height / 2;
                }),
              )
              .toBeCloseTo(end);
            // A wrong slot shows within a frame or two of the last move and then stays.
            await page.waitForTimeout(100);
            const gap = await page.evaluate(() => {
              const { transform } = document.querySelector<HTMLElement>("[data-gtd-lifted]")!.style;
              return transform ? new DOMMatrix(transform).m42 : 0;
            });
            const away = (slot: number) => Math.abs(slot - end);
            const to = slots.findIndex((slot) => away(slot) === Math.min(...slots.map(away)));
            expect(slots[index]! + gap, `the gap after ${by}px`).toBeCloseTo(slots[to]!);

            await page.evaluate(() => document.dispatchEvent(new PointerEvent("pointerup")));
            await page.mouse.up();
            await page.keyboard.up("ControlOrMeta");
            await page.locator(".gtd-rail-lifted").waitFor({ state: "detached" });
            const after = [...before];
            after.splice(to, 0, ...after.splice(index, 1));
            expect(await order(page), `saved after ${by}px`).toEqual(after);
            expect(await middles(page)).toEqual(slots);
          }
        } finally {
          await page.close();
        }
      });

  it("scrolls the rail while the icon is held at its edge, and lands where it then hangs", async () => {
    const page = await open({ height: 320, scrolled: 0 });
    try {
      const before = await order(page);
      const [first] = await middles(page);
      await drags["a quick mouse"]!(page, 0, first!, [12, 200, 310 - first!]);
      const end = () =>
        page
          .locator(".gtd-rail-scroll")
          .evaluate(
            (rail) =>
              rail.scrollTop > 0 && rail.scrollTop + rail.clientHeight >= rail.scrollHeight - 1,
          );
      await expect.poll(end).toBe(true);
      await page.waitForTimeout(100);
      await page.mouse.up();
      await page.keyboard.up("ControlOrMeta");
      await page.locator(".gtd-rail-lifted").waitFor({ state: "detached" });
      const away = (await middles(page)).map((slot) => Math.abs(slot - 310));
      const to = away.indexOf(Math.min(...away));
      expect(to).toBeGreaterThan(9);
      const after = [...before];
      after.splice(to, 0, ...after.splice(0, 1));
      expect(await order(page)).toEqual(after);
    } finally {
      await page.close();
    }
  });
});
