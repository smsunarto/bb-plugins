import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// The press layer: the theme's 8% --state-hover ink, screened over the fill.
const PRESS = "linear-gradient(rgba(235, 235, 236, 0.08), rgba(235, 235, 236, 0.08))";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

function fixtureHtml(htmlClass: string): string {
  return `<!doctype html>
<html class="${htmlClass}">
<head><style>${themeCss}</style></head>
<body>
  <button id="ghost" type="button">Ghost</button>
  <button id="open" type="button" data-state="open">Open trigger</button>
  <button id="disabled" type="button" disabled>Disabled</button>
  <div style="position: relative; height: 48px"><button id="hit-area" type="button" aria-label="Scroll to top" style="position: absolute; inset: 0"></button></div>
  <button id="aria-disabled" type="button" aria-disabled="true">Aria disabled</button>
  <button id="switch" type="button" role="switch" aria-checked="false">Switch</button>
  <button id="kit-ghost" type="button" data-bb-control="ghost">Kit ghost</button>
  <button id="kit-outline" type="button" data-bb-control="outline">Kit outline</button>
  <div role="tablist"><button id="tab" type="button" role="tab">Tab</button></div>
  <div role="menu">
    <div id="menu-item" role="menuitem" tabindex="-1">Item</div>
    <div id="menu-item-disabled" role="menuitem" data-disabled="">Disabled item</div>
  </div>
  <div role="listbox"><div id="option" role="option">Option</div></div>
  <div data-sidebar="panel"><a id="nav-row" href="#settings">Settings row</a></div>
  <div><a id="thread-row" href="#thread" data-sidebar-thread-id="thr_1"></a></div>
  <p><a id="prose-link" href="#elsewhere">A link in text</a></p>
</body>
</html>`;
}

/** Each element's background image and blend mode at rest and while CDP holds :active on it. */
async function pressLayers(page: Page, ids: readonly string[]) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: -1 });
  const read = (id: string) =>
    page.evaluate((id) => {
      const cs = getComputedStyle(document.getElementById(id)!);
      return { image: cs.backgroundImage, blend: cs.backgroundBlendMode, bg: cs.backgroundColor };
    }, id);
  const out: Record<
    string,
    { rest: Awaited<ReturnType<typeof read>>; active: Awaited<ReturnType<typeof read>> }
  > = {};
  for (const id of ids) {
    const { nodeId } = await cdp.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector: `#${id}`,
    });
    const rest = await read(id);
    await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["active"] });
    const active = await read(id);
    await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
    out[id] = { rest, active };
  }
  await cdp.detach();
  return out;
}

const PRESSED = ["ghost", "open", "tab", "option", "nav-row", "thread-row"] as const;
const UNPRESSED = [
  "disabled",
  "hit-area",
  "aria-disabled",
  "switch",
  "kit-outline",
  "menu-item-disabled",
  "prose-link",
] as const;

async function withPage<T>(
  options: BrowserContextOptions,
  htmlClass: string,
  run: (page: Page) => Promise<T>,
) {
  const ctx = await browser.newContext(options);
  const page = await ctx.newPage();
  try {
    await page.setContent(fixtureHtml(htmlClass));
    return await run(page);
  } finally {
    await ctx.close();
  }
}

const DESKTOP: BrowserContextOptions = {
  viewport: { width: 1440, height: 900 },
  colorScheme: "dark",
};
const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true,
  colorScheme: "dark",
};

describe("bb Monokai press layer", () => {
  test("a mouse press screens the 8% ink over buttons, menu items, tabs, options, and sidebar rows", async () => {
    await withPage(DESKTOP, "dark", async (page) => {
      const layers = await pressLayers(page, [...PRESSED, "menu-item", "kit-ghost", ...UNPRESSED]);
      for (const id of [...PRESSED, "menu-item", "kit-ghost"]) {
        expect(layers[id]!.rest.image, `${id} at rest`).toBe("none");
        expect(layers[id]!.active.image, `${id} pressed`).toBe(PRESS);
        expect(layers[id]!.active.blend, `${id} pressed`).toBe("screen");
        // The control's own fill, such as an open trigger's, stays underneath.
        expect(layers[id]!.active.bg, `${id} keeps its fill`).toBe(layers[id]!.rest.bg);
      }
      for (const id of UNPRESSED) {
        expect(layers[id]!.active.image, `${id} pressed`).toBe("none");
      }
    });
  });

  test("on touch, kit controls and menu items keep their own press", async () => {
    await withPage(PHONE, "dark", async (page) => {
      const layers = await pressLayers(page, [...PRESSED, "menu-item", "kit-ghost"]);
      for (const id of PRESSED) expect(layers[id]!.active.image, `${id} pressed`).toBe(PRESS);
      expect(layers["menu-item"]!.active.image).toBe("none");
      expect(layers["kit-ghost"]!.active.image).toBe("none");
    });
  });

  test("light keeps bb's own states", async () => {
    await withPage({ ...DESKTOP, colorScheme: "light" }, "", async (page) => {
      const layers = await pressLayers(page, [...PRESSED, "menu-item"]);
      for (const id of [...PRESSED, "menu-item"]) {
        expect(layers[id]!.active.image, `${id} pressed`).toBe("none");
      }
    });
  });

  test("the press layer has no transition, so reduced motion needs no override", () => {
    const block = themeCss.slice(
      themeCss.indexOf("/* Press. A button"),
      themeCss.indexOf("/* Tooltips use"),
    );
    expect(block).toContain(
      "background-image: linear-gradient(var(--state-hover), var(--state-hover));",
    );
    expect(block.replace(/\/\*[\s\S]*?\*\//g, "")).not.toMatch(/transition|animation/);
  });
});
