/**
 * A tab's ring is the browser's :focus-visible (tabs.tsx). Radix focuses a trigger from script on
 * a primary mousedown, which Chromium counts as :focus-visible, so the kit takes that focus first
 * with focusVisible: false. Real Chromium, real gestures: a click or tap draws no ring, and keyboard
 * focus after any gesture, including ones that focus nothing, draws it.
 */
import { build } from "bun";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type CDPSession,
  type Page,
} from "playwright";

let browser: Browser;
let script: string;

beforeAll(async () => {
  const built = await build({
    entrypoints: [new URL("./fixtures/tabs-focus-entry.tsx", import.meta.url).pathname],
    target: "browser",
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (!built.success) throw new AggregateError(built.logs, "tabs fixture build failed");
  const js = built.outputs.find((output) => output.path.endsWith(".js"))!;
  script = await js.text();
  browser = await chromium.launch();
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

async function open(
  touch: boolean,
): Promise<{ context: BrowserContext; page: Page; cdp: CDPSession }> {
  const context = await browser.newContext(
    touch ? { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true } : {},
  );
  const page = await context.newPage();
  await page.setContent(
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><body><div id="root"></div></body>',
  );
  await page.addScriptTag({ content: script });
  await page.locator("[data-kit-tab=Labels]").waitFor();
  return { context, page, cdp: await context.newCDPSession(page) };
}

const centre = async (page: Page, selector: string) => {
  const box = (await page.locator(selector).boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
};

/** The focused tab and whether it shows the keyboard ring. */
const focused = (page: Page) =>
  page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    return {
      tab: el?.dataset.kitTab ?? el?.dataset.radixTab ?? null,
      ring: el?.matches(":focus-visible") ?? false,
    };
  });

const kit = (name: string) => `[data-kit-tab=${name}]`;

/** Waits (the machine may be loaded) until `tab` holds focus, then reports it. */
async function focusedOn(page: Page, tab: string) {
  await page
    .waitForFunction(
      (name) => {
        const el = document.activeElement as HTMLElement | null;
        return (el?.dataset.kitTab ?? el?.dataset.radixTab) === name;
      },
      tab,
      { timeout: 5000 },
    )
    .catch(() => {});
  return focused(page);
}

describe("tab focus ring", () => {
  test("Radix's own trigger shows the keyboard ring after a mouse click (why tabs.tsx focuses first)", async () => {
    const { context, page } = await open(false);
    try {
      await page.click("[data-radix-tab=Presets]");
      expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
    } finally {
      await context.close();
    }
  }, 30_000);

  test("a mouse click focuses a kit tab without the ring; ArrowRight shows it", async () => {
    const { context, page } = await open(false);
    try {
      await page.click(kit("Labels"));
      expect(await focusedOn(page, "Labels")).toEqual({ tab: "Labels", ring: false });
      await page.keyboard.press("ArrowRight");
      expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
    } finally {
      await context.close();
    }
  }, 30_000);

  for (const [name, gesture] of [
    [
      "a middle-click",
      async (page: Page) => {
        const { x, y } = await centre(page, kit("Folders"));
        await page.mouse.move(x, y);
        await page.mouse.down({ button: "middle" });
        await page.mouse.up({ button: "middle" });
      },
    ],
    ["a Ctrl-click", (page: Page) => page.click(kit("Folders"), { modifiers: ["Control"] })],
  ] as const) {
    test(`${name} focuses nothing, and ArrowRight after it shows the ring`, async () => {
      const { context, page } = await open(false);
      try {
        await page.click(kit("Labels"));
        await page.keyboard.press("ArrowRight");
        await gesture(page);
        expect((await focused(page)).tab).toBe("Presets");
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Folders")).toEqual({ tab: "Folders", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);
  }

  test("a touch tap focuses a kit tab without the ring", async () => {
    const { context, page } = await open(true);
    try {
      await page.tap(kit("Labels"));
      expect(await focusedOn(page, "Labels")).toEqual({ tab: "Labels", ring: false });
    } finally {
      await context.close();
    }
  }, 30_000);

  for (const [name, gesture] of [
    [
      "a touch drag of 36px",
      async (page: Page, cdp: CDPSession) => {
        const { x, y } = await centre(page, kit("Folders"));
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        for (let step = 1; step <= 4; step++)
          await cdp.send("Input.dispatchTouchEvent", {
            type: "touchMove",
            touchPoints: [{ x: x + step * 9, y }],
          });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      },
    ],
    [
      "a two-finger tap",
      async (page: Page, cdp: CDPSession) => {
        const { x, y } = await centre(page, kit("Folders"));
        const points = [
          { x, y, id: 1 },
          { x: x + 4, y, id: 2 },
        ];
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: points });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      },
    ],
  ] as const) {
    test(`${name} focuses nothing, and ArrowRight after it shows the ring`, async () => {
      const { context, page, cdp } = await open(true);
      try {
        await page.tap(kit("Labels"));
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Presets")).toEqual({ tab: "Presets", ring: true });
        await gesture(page, cdp);
        await page.waitForTimeout(400);
        expect((await focused(page)).tab).toBe("Presets");
        await page.keyboard.press("ArrowRight");
        expect(await focusedOn(page, "Folders")).toEqual({ tab: "Folders", ring: true });
      } finally {
        await context.close();
      }
    }, 30_000);
  }
});
