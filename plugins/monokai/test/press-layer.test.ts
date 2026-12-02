/**
 * The press layer under real input: a held mouse button, a touch held through
 * CDP before release, a touch that turns into a scroll, and reduced motion.
 * Nothing here forces :active. The page runs the real theme, t3-composer's
 * stylesheet, and the bundled app/press-state.ts content script.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  chromium,
  type Browser,
  type BrowserContextOptions,
  type CDPSession,
  type Page,
} from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
const t3Css = await readFile(new URL("../../t3-composer/app.css", import.meta.url), "utf8");

// The tsconfig types only bun:test, so name the one Bun global this file uses.
const { Bun: bun } = globalThis as unknown as {
  Bun: { Transpiler: new (options: { loader: "ts" }) => { transformSync(code: string): string } };
};

/** The content script as a page script: types stripped, exports dropped. */
async function bundlePressState(): Promise<string> {
  const source = await readFile(new URL("../app/press-state.ts", import.meta.url), "utf8");
  const outputText = new bun.Transpiler({ loader: "ts" }).transformSync(source);
  return `${outputText.replace(/^export /gm, "")}
window.__pressAbort = new AbortController();
mountPressState({ signal: window.__pressAbort.signal, document });`;
}
const pressScript = await bundlePressState();

// bb's own light tokens (apps/app theme.css at b0ddaad731); Dark takes the theme's.
const BB_TOKENS = `:root {
  --ink: oklch(0.3211 0 0);
  --background: oklch(1 0 0);
  --foreground: var(--ink);
  --state-hover: color-mix(in oklab, var(--ink) 5.9%, transparent);
  --state-active: color-mix(in oklab, var(--ink) 11.8%, transparent);
}`;

// Host-like fills bb and the kit put on :active, in a layer as Tailwind emits them.
const HOST_CSS = `@layer utilities {
  .host-press { transition: background-color 150ms; }
  .host-press:active { background-color: var(--state-active); }
  .host-fade { opacity: 0.7; transition: opacity 2s; }
  .host-fade:hover { opacity: 1; }
  .host-fill-fade { transition: background-color 150ms; }
}`;

const BOX = "display: block; width: 160px; height: 32px; margin: 4px 0;";

function fixtureHtml(htmlClass: string, htmlAttrs = ""): string {
  return `<!doctype html>
<html class="${htmlClass}" ${htmlAttrs}>
<head><meta name="viewport" content="width=device-width, initial-scale=1" /><style>${BB_TOKENS}</style><style>${HOST_CSS}</style><style>${themeCss}</style><style>${t3Css}</style>
<style>body { margin: 0; padding: 8px; background: var(--background); }</style></head>
<body>
  <button id="ghost" type="button" style="${BOX}">Ghost</button>
  <button id="open" type="button" data-state="open" style="${BOX}">Open trigger</button>
  <button id="disabled" type="button" disabled style="${BOX}">Disabled</button>
  <button id="aria-disabled" type="button" aria-disabled="true" style="${BOX}">Aria disabled</button>
  <button id="switch" type="button" role="switch" aria-checked="false" style="${BOX}">Switch</button>
  <button id="kit-ghost" type="button" data-bb-control="ghost" style="${BOX}">Kit ghost</button>
  <div role="tablist"><button id="tab" type="button" role="tab" style="${BOX}">Tab</button></div>
  <div role="menu">
    <div id="menu-item" role="menuitem" class="host-press" style="${BOX}">Item</div>
    <div id="menu-item-disabled" role="menuitem" data-disabled="" style="${BOX}">Disabled item</div>
  </div>
  <div role="listbox">
    <div id="option" role="option" data-disabled="false" style="${BOX}">Enabled cmdk option</div>
    <div id="option-disabled" role="option" data-disabled="true" style="${BOX}">Disabled cmdk option</div>
  </div>
  <div aria-label="Project" data-bb-portaled-overlay="">
    <div id="picker-option" cmdk-item="" role="option" data-selected="true" data-disabled="false" style="${BOX}">t3 project picker row</div>
  </div>
  <div data-sidebar="panel"><a id="nav-row" href="#settings" style="${BOX}">Settings row</a></div>
  <div style="position: relative; ${BOX}"><a id="thread-row" href="#thread" data-sidebar-thread-id="thr_1" style="position: absolute; inset: 0"></a></div>
  <div style="position: relative; ${BOX}"><button id="row-hit" type="button" aria-label="Open task" style="position: absolute; inset: 0"></button></div>
  <header style="position: relative; ${BOX}"><button id="scroll-top" type="button" aria-label="Scroll to top" style="position: absolute; inset: 0"></button></header>
  <div data-t3-prompt-stack-card=""><button id="banner" type="button" style="${BOX}">Banner action</button></div>
  <div data-promptbox-shell=""><div><section><button id="banner-bare" type="button" style="${BOX}">Unmarked banner action</button></section></div></div>
  <div data-t3-composer="" data-promptbox="">
    <button id="voice" type="button" data-t3-composer-voice="" style="display: block">Mic</button>
    <button id="mic-disc" type="button" data-t3-composer-voice="" data-promptbox-submit-action="" style="display: block">Compact mic</button>
    <div data-t3-composer-controls=""><button id="model-pill" type="button" style="display: block">Opus 5.5</button></div>
  </div>
  <button id="outline-on" type="button" data-bb-control="outline" data-state="on" aria-pressed="true" class="border-input" style="${BOX}">Blink</button>
  <button id="outline-on-key" type="button" data-bb-control="outline" data-state="on" aria-pressed="true" class="border-input host-fill-fade" style="${BOX}">Blink (keyboard)</button>
  <button id="fade-close" type="button" class="host-fade" style="${BOX}">Close</button>
  <div data-testid="app-sidebar-trigger-overlay" data-panel-shelf="closed"><button id="toggle" type="button" data-sidebar="trigger" style="${BOX}">Toggle</button></div>
  <div data-split-pane-id="pane-1"><header id="thread-header" style="position: relative; height: 48px"></header></div>
</body>
</html>`;
}

const PRESSED = [
  "ghost",
  "open",
  "tab",
  "option",
  "picker-option",
  "nav-row",
  "thread-row",
  "row-hit",
  "voice",
  "model-pill",
] as const;
const UNPRESSED = [
  "disabled",
  "aria-disabled",
  "switch",
  "menu-item-disabled",
  "option-disabled",
  "scroll-top",
] as const;

const DESKTOP: BrowserContextOptions = { viewport: { width: 1440, height: 900 } };
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true,
};

// Each held touch waits 350 ms, and a test holds a dozen controls.
setDefaultTimeout(30_000);

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

async function withPage<T>(
  options: BrowserContextOptions,
  html: string,
  run: (page: Page, cdp: CDPSession) => Promise<T>,
) {
  const ctx = await browser.newContext(options);
  const page = await ctx.newPage();
  try {
    await page.setContent(html);
    await page.addScriptTag({ content: pressScript, type: "module" });
    await page.waitForFunction(() => "__pressAbort" in window);
    const cdp = await ctx.newCDPSession(page);
    return await run(page, cdp);
  } finally {
    await ctx.close();
  }
}

function fill(page: Page, id: string) {
  return page.evaluate((id) => {
    const el = document.getElementById(id)!;
    const cs = getComputedStyle(el);
    return {
      image: cs.backgroundImage,
      blend: cs.backgroundBlendMode,
      bg: cs.backgroundColor,
      transition: cs.transitionDuration,
      opacity: cs.opacity,
      animations: el.getAnimations().length,
    };
  }, id);
}

async function centre(page: Page, id: string) {
  await page.locator(`#${id}`).scrollIntoViewIfNeeded();
  const box = (await page.locator(`#${id}`).boundingBox())!;
  return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
}

/** The press layer's image for the --state-active the element resolves. */
function pressImage(page: Page, id: string) {
  return page.evaluate((id) => {
    const probe = document.createElement("div");
    probe.style.backgroundColor = "var(--state-active)";
    document.getElementById(id)!.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return `linear-gradient(${colour}, ${colour})`;
  }, id);
}

async function mouseHeld(page: Page, id: string) {
  const { x, y } = await centre(page, id);
  await page.mouse.move(x, y);
  const rest = await fill(page, id);
  await page.mouse.down();
  await page.waitForTimeout(50);
  const held = await fill(page, id);
  await page.mouse.move(1400, 880);
  await page.mouse.up();
  return { rest, held };
}

/** A real touch through CDP, held before release; the browser decides :active. */
async function touch(cdp: CDPSession, type: "touchStart" | "touchMove" | "touchEnd", x = 0, y = 0) {
  await cdp.send("Input.dispatchTouchEvent", {
    type,
    touchPoints: type === "touchEnd" ? [] : [{ x, y }],
  });
}

/** Chrome's gesture path, which also sets :active as a finger's press would. */
async function gestureTouch(
  cdp: CDPSession,
  type: "mousePressed" | "mouseReleased",
  { x, y }: { x: number; y: number },
) {
  await cdp.send("Input.emulateTouchFromMouseEvent", {
    type,
    x,
    y,
    button: "left",
    clickCount: 1,
  });
}

describe("bb Monokai press layer", () => {
  for (const scheme of ["dark", "light"] as const) {
    test(`${scheme}: a held mouse press fills every pressable and nothing else`, async () => {
      await withPage(DESKTOP, fixtureHtml(scheme === "dark" ? "dark" : ""), async (page) => {
        for (const id of [...PRESSED, "menu-item", "kit-ghost"]) {
          const { rest, held } = await mouseHeld(page, id);
          expect(rest.image, `${scheme} ${id} at rest`).toBe("none");
          expect(held.image, `${scheme} ${id} held`).toBe(await pressImage(page, id));
          expect(held.blend, `${scheme} ${id} blend`).toBe(scheme === "dark" ? "screen" : "normal");
        }
        for (const id of UNPRESSED) {
          const { held } = await mouseHeld(page, id);
          expect(held.image, `${scheme} ${id} held`).toBe("none");
        }
      });
    });
  }

  test("the press layer leaves the control's own fill underneath", async () => {
    await withPage(DESKTOP, fixtureHtml("dark"), async (page) => {
      const { rest, held } = await mouseHeld(page, "open");
      expect(held.bg).toBe(rest.bg);
    });
  });

  test("a touch fills the control while held, before release, and a scroll cancels it", async () => {
    await withPage(PHONE, fixtureHtml("dark"), async (page, cdp) => {
      for (const id of [...PRESSED, "menu-item"]) {
        const { x, y } = await centre(page, id);
        await touch(cdp, "touchStart", x, y);
        await page.waitForTimeout(350);
        expect((await fill(page, id)).image, `${id} held 350ms`).toBe(await pressImage(page, id));
        // The finger slides off: a scroll or swipe, no longer a press.
        await touch(cdp, "touchMove", x, y + 30);
        expect((await fill(page, id)).image, `${id} after a 30px slide`).toBe("none");
        await touch(cdp, "touchEnd");
      }
      const { x, y } = await centre(page, "ghost");
      await touch(cdp, "touchStart", x, y);
      await touch(cdp, "touchEnd");
      expect(await page.locator("[data-monokai-pressed]").count(), "cleared on lift").toBe(0);
    });
  });

  test("a held touch on bb's transparent sidebar toggle presses the theme's copy", async () => {
    await withPage(PHONE, fixtureHtml("dark", "data-monokai-thread"), async (page, cdp) => {
      const copy = () =>
        page.evaluate(
          () =>
            getComputedStyle(document.getElementById("thread-header")!, "::before").backgroundImage,
        );
      expect(await copy()).toBe("none");
      const { x, y } = await centre(page, "toggle");
      await touch(cdp, "touchStart", x, y);
      await page.waitForTimeout(350);
      expect(await copy()).toMatch(/^linear-gradient/);
      await touch(cdp, "touchEnd");
      expect(await copy()).toBe("none");
    });
  });

  test("Light keeps prompt-stack banner presses from darkening; Dark lightens them", async () => {
    await withPage(DESKTOP, fixtureHtml(""), async (page) => {
      for (const id of ["banner", "banner-bare"]) {
        expect((await mouseHeld(page, id)).held.image, id).toBe("none");
      }
    });
    await withPage(DESKTOP, fixtureHtml("dark"), async (page) => {
      for (const id of ["banner", "banner-bare"]) {
        const { held } = await mouseHeld(page, id);
        expect(held.image, id).toMatch(/^linear-gradient/);
        expect(held.blend, id).toBe("screen");
      }
    });
  });

  for (const scheme of ["dark", "light"] as const) {
    test(`${scheme}: t3-composer's filled mic disc dims past its hover when held`, async () => {
      const html = fixtureHtml(scheme === "dark" ? "dark" : "");
      await withPage(DESKTOP, html, async (page) => {
        const { held } = await mouseHeld(page, "mic-disc");
        expect(held.opacity, "mouse").toBe("0.55");
      });
      await withPage(PHONE, html, async (page, cdp) => {
        const { x, y } = await centre(page, "mic-disc");
        expect((await fill(page, "mic-disc")).opacity).toBe("1");
        await touch(cdp, "touchStart", x, y);
        await page.waitForTimeout(350);
        expect((await fill(page, "mic-disc")).opacity, "touch held").toBe("0.55");
        await touch(cdp, "touchEnd");
      });
    });
  }

  test("a toggled-on outline presses past its selected fill, by mouse and from touchdown", async () => {
    await withPage(DESKTOP, fixtureHtml("dark"), async (page) => {
      const { rest, held } = await mouseHeld(page, "outline-on");
      expect(held.bg).not.toBe(rest.bg);
      expect(held.bg).toBe("rgba(235, 235, 236, 0.2)");
    });
    await withPage(PHONE, fixtureHtml("dark"), async (page, cdp) => {
      const rest = await fill(page, "outline-on");
      const { x, y } = await centre(page, "outline-on");
      await touch(cdp, "touchStart", x, y);
      await page.waitForTimeout(350);
      const held = await fill(page, "outline-on");
      expect(held.bg).not.toBe(rest.bg);
      expect(held.bg).toBe("rgba(235, 235, 236, 0.2)");
      await touch(cdp, "touchEnd");
    });
  });

  test("under reduced motion a filled disc dims and recovers at once", async () => {
    await withPage({ ...DESKTOP, reducedMotion: "reduce" }, fixtureHtml("dark"), async (page) => {
      const { x, y } = await centre(page, "mic-disc");
      await page.mouse.move(x, y);
      await page.mouse.down();
      const held = await fill(page, "mic-disc");
      expect(held.opacity).toBe("0.55");
      expect(held.animations).toBe(0);
      await page.mouse.up();
      const released = await fill(page, "mic-disc");
      expect(released.transition, "released").toBe("0s");
      expect(released.animations, "released").toBe(0);
    });
  });

  test("under reduced motion a keyboard press releases at once", async () => {
    await withPage({ ...DESKTOP, reducedMotion: "reduce" }, fixtureHtml("dark"), async (page) => {
      await page.mouse.move(1400, 880);
      await page.locator("#outline-on-key").focus();
      const rest = await fill(page, "outline-on-key");
      expect(rest.transition, "at rest the host fade stays").toBe("0.15s");
      await page.keyboard.down(" ");
      const held = await fill(page, "outline-on-key");
      expect(held.bg).toBe("rgba(235, 235, 236, 0.2)");
      expect(held.animations).toBe(0);
      await page.keyboard.up(" ");
      const released = await fill(page, "outline-on-key");
      expect(released.bg).toBe(rest.bg);
      expect(released.transition, "released").toBe("0s");
      expect(released.animations, "released").toBe(0);
    });
  });

  test("under reduced motion a hover outside a press keeps its transition", async () => {
    await withPage({ ...DESKTOP, reducedMotion: "reduce" }, fixtureHtml("dark"), async (page) => {
      const { x, y } = await centre(page, "fade-close");
      await page.mouse.move(x, y);
      const hovered = await fill(page, "fade-close");
      expect(hovered.transition).toBe("2s");
      expect(hovered.animations).toBe(1);
    });
  });

  test("under reduced motion a touch press runs no fill transition, in or out", async () => {
    await withPage(
      { ...PHONE, reducedMotion: "reduce" },
      fixtureHtml("dark"),
      async (page, cdp) => {
        const point = await centre(page, "menu-item");
        await gestureTouch(cdp, "mousePressed", point);
        await page.waitForFunction(() => document.getElementById("menu-item")!.matches(":active"));
        const held = await fill(page, "menu-item");
        expect(held.transition).toBe("0s");
        expect(held.animations).toBe(0);
        await gestureTouch(cdp, "mouseReleased", point);
        await page.waitForFunction(() => !document.getElementById("menu-item")!.matches(":active"));
        const released = await fill(page, "menu-item");
        expect(released.transition).toBe("0s");
        expect(released.animations).toBe(0);
      },
    );
  });

  test("on touch, :active hands kit controls and menu items to their own press", async () => {
    await withPage(PHONE, fixtureHtml("dark"), async (page, cdp) => {
      for (const id of ["kit-ghost", "menu-item"]) {
        const point = await centre(page, id);
        await gestureTouch(cdp, "mousePressed", point);
        await page.waitForFunction((id) => document.getElementById(id)!.matches(":active"), id);
        expect((await fill(page, id)).image, `${id} with :active`).toBe("none");
        await gestureTouch(cdp, "mouseReleased", point);
      }
    });
  });

  test("disposal clears a held press and stops marking new ones", async () => {
    await withPage(PHONE, fixtureHtml("dark"), async (page, cdp) => {
      const { x, y } = await centre(page, "ghost");
      await touch(cdp, "touchStart", x, y);
      expect(await page.locator("[data-monokai-pressed]").count()).toBe(1);
      await page.evaluate(() =>
        (window as unknown as { __pressAbort: AbortController }).__pressAbort.abort(),
      );
      expect(await page.locator("[data-monokai-pressed]").count()).toBe(0);
      await touch(cdp, "touchEnd");
      await touch(cdp, "touchStart", x, y);
      expect(await page.locator("[data-monokai-pressed]").count()).toBe(0);
      await touch(cdp, "touchEnd");
    });
  });
});
