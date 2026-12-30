/**
 * A press paints nothing (CONTRACT.md). bb's own active: utilities and focus:ring
 * buttons sit outside Monokai's control, so the theme holds them: a held mouse
 * press keeps the hover under it, a held touch keeps rest, an open trigger keeps
 * its open fill, a mouse click draws no ring, and the keyboard ring stays.
 */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// Utility class names built at runtime so `bb plugin build` never scans them into dist/app.css.
const cls = (...parts: string[]) => parts.join("");
const HOVER = cls("hover", ":bg-state-hover");
const ACTIVE = cls("active", ":bg-state-active");
const ACTIVE_INK = cls("active", ":text-foreground");
const OPEN = cls("data-[state=open]", ":bg-state-active");
const FOCUS_RING = cls("focus", ":ring-1");
const esc = (name: string) => name.replace(/[:[\]=/]/g, (c) => `\\${c}`);

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

function fixture(dark: boolean) {
  return `<!doctype html>
<html class="${dark ? "dark" : "light"}">
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    :root { --state-hover: rgb(0 0 0 / 0.06); --state-active: rgb(0 0 0 / 0.12); --press: rgb(200 0 0 / 0.5); --foreground: rgb(30 30 30); --muted: rgb(120 120 120); --ring: rgb(0 0 200); }
    @layer base {
      button, input { all: unset; display: block; width: 160px; height: 36px; color: var(--muted); transition: background-color 150ms, color 150ms; }
    }
    /* bb's utilities: hover: waits for a hovering pointer, active: does not. The press colour is distinct from the
       open fill, so a press showing through can never pass for the open state. */
    @layer utilities {
      @media (hover: hover) { .${esc(HOVER)}:hover { background-color: var(--state-hover); } }
      .${esc(ACTIVE)}:active { background-color: var(--press); }
      .${esc(ACTIVE_INK)}:active { color: var(--foreground); }
      /* bb's sheet emits data-[state=open]: after active:, so an open trigger shows its open fill under a press. */
      .${esc(OPEN)}[data-state="open"] { background-color: var(--state-active); }
      .${esc(FOCUS_RING)}:focus {
        --tw-ring-shadow: 0 0 0 1px rgb(0 0 200);
        box-shadow: var(--tw-ring-offset-shadow, 0 0 #0000), var(--tw-ring-shadow, 0 0 #0000);
      }
    }
    body { margin: 0; padding: 24px; display: flex; flex-direction: column; gap: 16px; }
  </style>
  <style>${themeCss}</style>
</head>
<body>
  <button id="row" class="${HOVER} ${ACTIVE} ${ACTIVE_INK}">Row</button>
  <button id="trigger" class="${HOVER} ${ACTIVE} ${OPEN}">Menu</button>
  <button id="ring" class="${HOVER} ${FOCUS_RING}">New tab</button>
  <input id="field" class="${FOCUS_RING}" />
  <button id="after">After</button>
</body>
</html>`;
}

const look = (page: Page, id: string) =>
  page.evaluate((target) => {
    const style = getComputedStyle(document.getElementById(target)!);
    return { fill: style.backgroundColor, ink: style.color, ring: style.boxShadow };
  }, id);

async function centre(page: Page, id: string) {
  const box = (await page.locator(`#${id}`).boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

for (const dark of [true, false]) {
  const appearance = dark ? "Dark" : "Light";
  describe(`bb Monokai ${appearance}: no press`, () => {
    test("a held mouse press keeps the hover under it, and an open trigger shows its open fill", async () => {
      const context = await browser.newContext({ viewport: { width: 600, height: 400 } });
      const page = await context.newPage();
      try {
        await page.setContent(fixture(dark));
        const { x, y } = await centre(page, "row");
        await page.mouse.move(x, y);
        await page.waitForTimeout(250);
        const hover = await look(page, "row");
        await page.mouse.down();
        await page.waitForTimeout(250);
        expect(await look(page, "row")).toEqual(hover);
        await page.mouse.up();
        await page.waitForTimeout(250);
        expect(await look(page, "row")).toEqual(hover);

        // A trigger that opens on pointerdown takes its open fill while still held, and keeps it on release.
        const trigger = await centre(page, "trigger");
        await page.mouse.move(trigger.x, trigger.y);
        await page.waitForTimeout(250);
        const closedHover = await look(page, "trigger");
        const setOpen = (open: boolean) =>
          page.evaluate((open) => {
            const element = document.getElementById("trigger")!;
            if (open) element.dataset.state = "open";
            else delete element.dataset.state;
          }, open);
        await setOpen(true);
        await page.waitForTimeout(250);
        const openReference = await look(page, "trigger");
        await setOpen(false);
        await page.waitForTimeout(250);
        expect(openReference.fill).not.toBe(closedHover.fill);
        await page.evaluate(() =>
          document.getElementById("trigger")!.addEventListener("pointerdown", (event) => {
            (event.currentTarget as HTMLElement).dataset.state = "open";
          }),
        );
        await page.mouse.down();
        await page.waitForTimeout(250);
        expect(await look(page, "trigger")).toEqual(openReference);
        await page.mouse.up();
        await page.waitForTimeout(250);
        expect(await look(page, "trigger")).toEqual(openReference);
      } finally {
        await context.close();
      }
    }, 30_000);

    test("a held touch keeps rest", async () => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      try {
        await page.setContent(fixture(dark));
        const rest = await look(page, "row");
        const { x, y } = await centre(page, "row");
        const press = (type: "mousePressed" | "mouseReleased") =>
          cdp.send("Input.emulateTouchFromMouseEvent", {
            type,
            x: Math.round(x),
            y: Math.round(y),
            button: "left",
            clickCount: 1,
          });
        await press("mousePressed");
        await page.waitForFunction(
          () => document.getElementById("row")!.matches(":active"),
          undefined,
          {
            timeout: 5000,
          },
        );
        await page.waitForTimeout(250);
        expect(await look(page, "row")).toEqual(rest);
        await press("mouseReleased");
      } finally {
        await context.close();
      }
    }, 30_000);

    test("a mouse click draws no focus ring; the keyboard and a text field keep theirs", async () => {
      const context = await browser.newContext({ viewport: { width: 600, height: 400 } });
      const page = await context.newPage();
      try {
        await page.setContent(fixture(dark));
        await page.click("#ring");
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("ring");
        expect((await look(page, "ring")).ring).not.toContain("rgb(0, 0, 200)");

        await page.click("#field");
        expect((await look(page, "field")).ring).toContain("rgb(0, 0, 200)");

        await page.focus("#row");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        expect(await page.evaluate(() => document.activeElement?.id)).toBe("ring");
        expect((await look(page, "ring")).ring).toContain("rgb(0, 0, 200)");
      } finally {
        await context.close();
      }
    }, 30_000);
  });
}
