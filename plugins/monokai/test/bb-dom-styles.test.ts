import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { installDom } from "@bb-plugins/testing";
import { chromium, type Browser } from "playwright-core";
import { mountBbDomStyles } from "../app/bb-dom-styles.ts";
import { FRAME_BORDER_CSS } from "../app/frame-border.ts";

installDom();

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

test("mounts one marked stylesheet, hides framed edges, and restores host styles on disposal", () => {
  const hostCss = document.createElement("style");
  hostCss.textContent = `
    [data-sidebar="inset"] {
      padding-inline: 1px;
      padding-bottom: 1px;
    }
    [data-sidebar="inset-edge"] {
      display: block;
      border: 1px solid rgb(57, 57, 58);
    }
  `;
  const fixture = document.createElement("div");
  fixture.innerHTML = `
    <div data-framed="">
      <main data-sidebar="inset"><span data-sidebar="inset-edge"></span></main>
    </div>
    <div data-unframed="">
      <main data-sidebar="inset"><span data-sidebar="inset-edge"></span></main>
    </div>
  `;
  document.head.append(hostCss);
  document.body.append(fixture);

  const framedInset = fixture.querySelector<HTMLElement>('[data-framed] [data-sidebar="inset"]')!;
  const framedEdge = fixture.querySelector<HTMLElement>(
    '[data-framed] [data-sidebar="inset-edge"]',
  )!;
  const unframedInset = fixture.querySelector<HTMLElement>(
    '[data-unframed] [data-sidebar="inset"]',
  )!;
  const unframedEdge = fixture.querySelector<HTMLElement>(
    '[data-unframed] [data-sidebar="inset-edge"]',
  )!;

  const controller = new window.AbortController();
  const selector = "style[data-monokai-bb-dom-styles]";
  try {
    expect(window.getComputedStyle(framedEdge).display).toBe("block");
    expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("1px");
    expect(window.getComputedStyle(framedInset).paddingBottom).toBe("1px");

    const dispose = mountBbDomStyles({ signal: controller.signal, document });
    try {
      const [style] = document.querySelectorAll(selector);
      expect(document.querySelectorAll(selector)).toHaveLength(1);
      expect(style?.textContent).toContain("[data-t3-model-search]");
      expect(style?.textContent).toContain('[aria-label="Recent"]');
      expect(style?.textContent).toContain('[data-bb-plugin="side-chat"]');
      expect(window.getComputedStyle(framedEdge).display).toBe("none");
      expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("0px");
      expect(window.getComputedStyle(framedInset).paddingBottom).toBe("0px");
      expect(window.getComputedStyle(unframedEdge).display).toBe("block");
      expect(window.getComputedStyle(unframedInset).getPropertyValue("padding-inline")).toBe("1px");
    } finally {
      controller.abort();
      dispose();
    }

    expect(document.querySelector(selector)).toBeNull();
    expect(window.getComputedStyle(framedEdge).display).toBe("block");
    expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("1px");
    expect(window.getComputedStyle(framedInset).paddingBottom).toBe("1px");
    mountBbDomStyles({ signal: controller.signal, document });
    expect(document.querySelector(selector)).toBeNull();
  } finally {
    hostCss.remove();
    fixture.remove();
  }
});

test("clears framed border, title-bar seam, and 1px reservations in a real browser across palettes", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.setContent(`
      <style>
        @layer utilities {
          :root { --bb-window-title-bar-height: 40px; }
          [data-sidebar="inset"] {
            position: relative;
            height: 400px;
            padding-inline: 1px;
            padding-bottom: 1px;
          }
          [data-sidebar="inset"]::after {
            content: "";
            position: absolute;
            top: 0;
            left: 0;
            width: 1px;
            height: var(--bb-window-title-bar-height);
            background-color: rgb(57, 57, 58);
          }
          [data-sidebar="inset-edge"] {
            position: absolute;
            inset: var(--bb-window-title-bar-height) 0 0 0;
            border: 1px solid rgb(57, 57, 58);
          }
          aside[data-surface-tone="sidebar"] {
            position: relative;
          }
          aside[data-surface-tone="sidebar"]::before {
            content: "";
            position: absolute;
            inset-inline: 0;
            bottom: 0;
            top: calc(var(--bb-window-title-bar-height) + 1px);
            background-color: rgb(9, 9, 10);
          }
        }
      </style>
      <div data-testid="app-layout-root" data-framed="">
        <main data-sidebar="inset">
          <div data-app-content-shell="">
            <aside data-surface-tone="sidebar"></aside>
          </div>
          <span data-sidebar="inset-edge"></span>
        </main>
      </div>
    `);

    const read = () =>
      page.evaluate(() => {
        const inset = document.querySelector('[data-sidebar="inset"]')!;
        const edge = document.querySelector('[data-sidebar="inset-edge"]')!;
        const panel = document.querySelector('aside[data-surface-tone="sidebar"]')!;
        const insetStyle = getComputedStyle(inset);
        const seam = getComputedStyle(inset, "::after");
        return {
          edgeDisplay: getComputedStyle(edge).display,
          seamPainted: seam.display !== "none" && parseFloat(seam.height) > 0,
          paddingLeft: insetStyle.paddingLeft,
          paddingRight: insetStyle.paddingRight,
          paddingBottom: insetStyle.paddingBottom,
          panelBeforeTop: getComputedStyle(panel, "::before").top,
        };
      });

    // Host baseline: all framed border pieces and 1px reservations are active.
    expect(await read()).toEqual({
      edgeDisplay: "block",
      seamPainted: true,
      paddingLeft: "1px",
      paddingRight: "1px",
      paddingBottom: "1px",
      panelBeforeTop: "41px",
    });

    // Under Default Light / Default Dark (palette-independent FRAME_BORDER_CSS only):
    const style = await page.addStyleTag({ content: FRAME_BORDER_CSS });
    expect(await read()).toEqual({
      edgeDisplay: "none",
      seamPainted: false,
      paddingLeft: "0px",
      paddingRight: "0px",
      paddingBottom: "0px",
      panelBeforeTop: "40px",
    });

    // Removing the injected style restores host defaults.
    await style.evaluate((node) => (node as Element).remove());
    expect(await read()).toEqual({
      edgeDisplay: "block",
      seamPainted: true,
      paddingLeft: "1px",
      paddingRight: "1px",
      paddingBottom: "1px",
      panelBeforeTop: "41px",
    });

    // Under bb Monokai dark theme + FRAME_BORDER_CSS (single owner of framed border removal):
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.addStyleTag({ content: themeCss });
    await page.addStyleTag({ content: FRAME_BORDER_CSS });
    expect(await read()).toEqual({
      edgeDisplay: "none",
      seamPainted: false,
      paddingLeft: "0px",
      paddingRight: "0px",
      paddingBottom: "0px",
      panelBeforeTop: "40px",
    });
  } finally {
    await page.close();
  }
});
// workaround:monokai/provider-picker-touch begin
test("the SDK provider strip scrolls before it squeezes a touch target", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await page.setContent(`<style>
      [role=group] { display: flex; width: 300px; height: 36px; }
      button { width: 32px; height: 24px; }
    </style>
    <div data-bb-portaled-overlay>
      <div role="group" aria-label="Providers">${"<button></button>".repeat(11)}</div>
      <div><span><button aria-controls="error">Show details</button></span></div>
      <div role="listbox" aria-label="Models"><button aria-controls="details">Details</button></div>
    </div>
    <button>Unrelated</button>`);
    await page.addStyleTag({ content: themeCss });
    const strip = page.locator('[aria-label="Providers"]');
    expect(await strip.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await strip.evaluate((node) => getComputedStyle(node).overflowX)).toBe("auto");
    for (const width of [390, 844]) {
      await page.setViewportSize({ width, height: 844 });
      expect(
        await page.locator("[data-bb-portaled-overlay] button").evaluateAll((buttons) =>
          buttons.every((button) => {
            const { width, height } = button.getBoundingClientRect();
            return width >= 44 && height >= 44;
          }),
        ),
      ).toBe(true);
    }
    expect((await page.locator("body > button").boundingBox())?.height).toBe(24);
  } finally {
    await page.close();
  }
});
// workaround:monokai/provider-picker-touch end

const CLS_TOUCH_NONE = ["touch", "none"].join("-");
const CLS_SELECT_TEXT = ["select", "text"].join("-");
const touchFeelHtml = `<!doctype html><html class="dark"><head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    @layer utilities { .${CLS_TOUCH_NONE} { touch-action: none; } .${CLS_SELECT_TEXT} { user-select: text; -webkit-user-select: text; } }
  </style><style>${themeCss}</style>
</head><body>
  <button id="plain-btn" type="button">Action</button>
  <button id="selectable-btn" type="button" class="${CLS_SELECT_TEXT}">Selectable button</button>
  <button id="drag-handle" type="button" class="${CLS_TOUCH_NONE}">Handle</button>
  <div role="tablist"><button id="tab-item" type="button" role="tab">Tab</button></div>
  <div role="menu"><button id="menu-item" type="button" role="menuitem">Item</button></div>
  <div data-message-column="">
    <div data-markdown-preview=""><p id="prose-p">Text</p><pre><code id="code-el">x</code></pre></div>
    <div class="bb-markdown-prose"><ul><li id="checklist-item" role="checkbox" aria-checked="false">Item</li></ul></div>
  </div>
  <input id="text-input" type="text" value="Editable" />
  <textarea id="composer-textarea">Editable</textarea>
  <div id="editable-div" contenteditable="true">Rich text</div>
</body></html>`;

test("applies tap highlight and layered touch-action/user-select on coarse pointer only", async () => {
  const touchCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  try {
    const touchPage = await touchCtx.newPage();
    await touchPage.setContent(touchFeelHtml);
    const touch = await touchPage.evaluate(() => {
      const cs = (id: string) => getComputedStyle(document.getElementById(id)!);
      return {
        isCoarse: matchMedia("(pointer: coarse)").matches,
        tapHighlight: getComputedStyle(document.documentElement).getPropertyValue(
          "-webkit-tap-highlight-color",
        ),
        htmlTouchAction: getComputedStyle(document.documentElement).touchAction,
        dragHandleTouch: cs("drag-handle").touchAction,
        btnSelect: cs("plain-btn").userSelect,
        tabSelect: cs("tab-item").userSelect,
        menuSelect: cs("menu-item").userSelect,
        selectableBtnSelect: cs("selectable-btn").userSelect,
        checklistSelect: cs("checklist-item").userSelect,
        proseSelect: cs("prose-p").userSelect,
        codeSelect: cs("code-el").userSelect,
        inputSelect: cs("text-input").userSelect,
        textareaSelect: cs("composer-textarea").userSelect,
        editableSelect: cs("editable-div").userSelect,
      };
    });
    expect(touch).toEqual({
      isCoarse: true,
      tapHighlight: "rgba(0, 0, 0, 0)",
      htmlTouchAction: "manipulation",
      dragHandleTouch: "none",
      btnSelect: "none",
      tabSelect: "none",
      menuSelect: "none",
      selectableBtnSelect: "text",
      checklistSelect: "auto",
      proseSelect: "auto",
      codeSelect: "auto",
      inputSelect: "auto",
      textareaSelect: "auto",
      editableSelect: "auto",
    });

    const desktopPage = await desktopCtx.newPage();
    await desktopPage.setContent(touchFeelHtml);
    expect(
      await desktopPage.evaluate(() => ({
        isCoarse: matchMedia("(pointer: coarse)").matches,
        isFine: matchMedia("(pointer: fine)").matches,
        btnSelect: getComputedStyle(document.getElementById("plain-btn")!).userSelect,
      })),
    ).toEqual({ isCoarse: false, isFine: true, btnSelect: "auto" });
  } finally {
    await Promise.all([touchCtx.close(), desktopCtx.close()]);
  }
});
