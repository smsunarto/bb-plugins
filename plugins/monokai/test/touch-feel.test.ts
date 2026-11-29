import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
});

function fixtureHtml(): string {
  return `<!doctype html>
<html class="dark">
<head>
  <style>
    @layer theme, base, components, utilities;
    @layer base {
      button { background-color: transparent; }
    }
    @layer utilities {
      .touch-none { touch-action: none; }
      .size-5 { width: 20px; height: 20px; }
      .h-4 { height: 16px; }
      .w-7 { width: 28px; }
      .h-7 { height: 28px; }
      .h-8 { height: 32px; }
      .h-9 { height: 36px; }
      .h-10 { height: 40px; }
      .absolute { position: absolute; }
      .relative { position: relative; }
      .flex { display: flex; }
      .items-center { align-items: center; }
      .overflow-hidden { overflow: hidden; }
      .bg-primary { background-color: var(--primary); }
      .bg-selected { background-color: var(--surface-selected); }
      .border-input { border: 1px solid var(--input); }
    }
    [data-app-composer][data-t3-composer-host][data-t3-composer-host] > [data-new-thread-footer] button[data-state] {
      height: 40px;
      min-height: 40px;
    }
    [data-gtd-new-thread-fab] {
      background-color: var(--foreground);
      color: var(--background);
    }
    .bbui-a8a9ac207d5f-banner-hover {
      background-color: var(--card);
    }
    [data-tab-pill-close] {
      position: absolute;
      left: 4px;
      top: 0;
      width: 36px;
      height: 36px;
    }
    [data-testid="mobile-panel-tab-viewport"] [data-tab-pill] > button:not([data-tab-pill-close]) {
      height: 36px;
      padding-left: 40px;
      padding-right: 14px;
    }
  </style>
  <style>${themeCss}</style>
</head>
<body>
  <div data-sidebar="panel">
    <aside data-sidebar="sidebar">
      <input id="sidebar-rename-input" type="text" value="Rename thread" />
      <div data-gtd-row="thr_1">
        <div data-gtd-menu-row="thr_1" class="relative flex items-center">
          <a id="sidebar-row-link" data-sidebar-thread-id="thr_1" href="#" class="absolute" style="inset:0">Row</a>
          <span>Row</span>
        </div>
      </div>
      <button id="fab-btn" type="button" data-gtd-new-thread-fab="" class="bbui-a8a9ac207d5f-ghost">New</button>
      <div data-sidebar="footer">
        <button id="footer-btn" type="button" data-sidebar="menu-button" class="h-9" style="width:36px;height:36px">Settings</button>
      </div>
    </aside>
  </div>

  <div data-split-pane-id="pane-1">
    <header>
      <input id="header-input" type="text" value="Header rename" />
      <div data-testid="app-page-header-content-row">
        <div><span>Title</span></div>
        <div><button id="header-action" type="button">Action</button></div>
      </div>
    </header>
  </div>

  <div data-message-column="">
    <div data-markdown-preview="">
      <p id="prose-p">Selectable message text</p>
      <pre id="code-pre"><code id="code-el">const x = 1;</code></pre>
    </div>
    <div class="relative">
      <div class="absolute top-0">
        <div class="flex max-w-full items-center gap-2 overflow-hidden">
          <button id="msg-action" type="button" class="size-5">Copy</button>
        </div>
      </div>
    </div>
  </div>

  <div data-testid="mobile-panel-tab-pager">
    <div data-testid="mobile-panel-tab-viewport">
      <div data-tab-pill="">
        <button id="tab-chip" type="button" aria-pressed="false">New tab</button>
        <button id="tab-close" type="button" data-tab-pill-close="true">x</button>
      </div>
    </div>
  </div>

  <div role="tablist">
    <button id="aria-tab" type="button" role="tab" aria-selected="false">Tab A</button>
    <button id="aria-tab-selected" type="button" role="tab" aria-selected="true" class="bg-selected">Tab B</button>
  </div>

  <div role="menu">
    <button id="menu-item" type="button" role="menuitem" class="h-9">Item</button>
  </div>

  <div data-bb-portaled-overlay="">
    <div id="cmdk-item" cmdk-item="" role="option" class="h-9">Project A</div>
  </div>

  <div data-control-placement="inline">
    <button id="settings-select" type="button" class="h-7 border-input">Monokai</button>
    <button id="settings-switch" type="button" role="switch" class="h-4 w-7">Switch</button>
  </div>

  <div data-app-composer="" data-t3-composer-host="">
    <div data-new-thread-footer="">
      <button id="project-btn" type="button" data-state="closed">No project</button>
    </div>
  </div>

  <button id="ghost-btn" type="button" class="bbui-a8a9ac207d5f-ghost">Ghost</button>
  <button id="primary-btn" type="button" class="bg-primary">Send</button>
  <button id="banner-btn" type="button" class="bbui-a8a9ac207d5f-banner-hover">Banner</button>
  <button id="drag-handle" type="button" class="touch-none">Handle</button>
  <textarea id="composer-textarea">Editable</textarea>
  <div id="editable-div" contenteditable="true">Rich text</div>
</body>
</html>`;
}

async function readActiveStyle(page: Page, selector: string) {
  const cdp = await page.context().newCDPSession(page);
  const read = () =>
    page.locator(selector).evaluate((el) => {
      const cs = getComputedStyle(el);
      return {
        bg: cs.backgroundColor,
        color: cs.color,
        scale: cs.scale,
      };
    });
  const rest = await read();
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  await cdp.send("DOM.getDocument", { depth: 0 });
  const evalRes = await cdp.send("Runtime.evaluate", {
    expression: `document.querySelector(${JSON.stringify(selector)})`,
  });
  const nodeRes = await cdp.send("DOM.requestNode", { objectId: evalRes.result.objectId! });
  await cdp.send("CSS.forcePseudoState", {
    nodeId: nodeRes.nodeId,
    forcedPseudoClasses: ["active"],
  });
  const active = await read();
  await cdp.send("CSS.forcePseudoState", { nodeId: nodeRes.nodeId, forcedPseudoClasses: [] });
  await cdp.detach();
  return { rest, active };
}

function parseRgbaAlpha(color: string): number {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(color);
  if (!m) return 0;
  return m[4] === undefined ? 1 : Number(m[4]);
}

describe("bb Monokai touch feel (coarse pointer)", () => {
  test("applies tap highlight suppression, touch-action, non-selectable chrome, 44px targets, and lightening pressed states under coarse pointer", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    try {
      await page.setContent(fixtureHtml());

      const checks = await page.evaluate(() => {
        const cs = (id: string, pseudo?: string) =>
          getComputedStyle(document.getElementById(id)!, pseudo);
        const rect = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        return {
          isCoarse: matchMedia("(pointer: coarse)").matches,
          tapHighlight: getComputedStyle(document.documentElement).getPropertyValue(
            "-webkit-tap-highlight-color",
          ),
          // touch-action
          menuItemTouch: cs("menu-item").touchAction,
          tabTouch: cs("aria-tab").touchAction,
          switchTouch: cs("settings-switch").touchAction,
          cmdkTouch: cs("cmdk-item").touchAction,
          dragHandleTouch: cs("drag-handle").touchAction,
          // user-select: chrome non-selectable, content/inputs selectable
          btnSelect: cs("ghost-btn").userSelect,
          tabSelect: cs("aria-tab").userSelect,
          menuSelect: cs("menu-item").userSelect,
          sidebarRowSelect: cs("sidebar-row-link").userSelect,
          sidebarInputSelect: cs("sidebar-rename-input").userSelect,
          headerInputSelect: cs("header-input").userSelect,
          proseSelect: cs("prose-p").userSelect,
          codeSelect: cs("code-el").userSelect,
          textareaSelect: cs("composer-textarea").userSelect,
          editableSelect: cs("editable-div").userSelect,
          // 44px hit targets
          projectRect: rect("project-btn"),
          sidebarRowRect: rect("sidebar-row-link"),
          footerBtnRect: rect("footer-btn"),
          msgActionRect: rect("msg-action"),
          settingsSelectRect: rect("settings-select"),
          menuItemRect: rect("menu-item"),
          cmdkRect: rect("cmdk-item"),
          switchRect: rect("settings-switch"),
          switchAfter: {
            content: cs("settings-switch", "::after").content,
            width: Number.parseFloat(cs("settings-switch", "::after").width),
            height: Number.parseFloat(cs("settings-switch", "::after").height),
          },
          tabClosePos: cs("tab-close").position,
          tabCloseAfter: {
            width: Number.parseFloat(cs("tab-close", "::after").width),
            height: Number.parseFloat(cs("tab-close", "::after").height),
          },
          tabChipAfter: {
            height: Number.parseFloat(cs("tab-chip", "::after").height),
          },
        };
      });

      expect(checks.isCoarse).toBe(true);
      expect(checks.tapHighlight).toBe("rgba(0, 0, 0, 0)");

      expect(checks.menuItemTouch).toBe("manipulation");
      expect(checks.tabTouch).toBe("manipulation");
      expect(checks.switchTouch).toBe("manipulation");
      expect(checks.cmdkTouch).toBe("manipulation");
      // Utility touch-none must beat @layer base touch-action: manipulation.
      expect(checks.dragHandleTouch).toBe("none");

      expect(checks.btnSelect).toBe("none");
      expect(checks.tabSelect).toBe("none");
      expect(checks.menuSelect).toBe("none");
      expect(checks.sidebarRowSelect).toBe("none");
      expect(checks.sidebarInputSelect).toBe("text");
      expect(checks.headerInputSelect).toBe("text");
      expect(checks.proseSelect).toBe("auto");
      expect(checks.codeSelect).toBe("auto");
      expect(checks.textareaSelect).toBe("auto");
      expect(checks.editableSelect).toBe("auto");

      expect(checks.projectRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.sidebarRowRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.footerBtnRect.width).toBeGreaterThanOrEqual(44);
      expect(checks.footerBtnRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.msgActionRect.width).toBeGreaterThanOrEqual(44);
      expect(checks.msgActionRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.settingsSelectRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.menuItemRect.height).toBeGreaterThanOrEqual(44);
      expect(checks.cmdkRect.height).toBeGreaterThanOrEqual(44);

      // Compact visual controls stay visually compact while exposing 44x44 pseudo hit areas.
      expect(checks.switchRect.width).toBe(28);
      expect(checks.switchRect.height).toBe(16);
      expect(checks.switchAfter.width).toBe(44);
      expect(checks.switchAfter.height).toBe(44);
      expect(checks.tabClosePos).toBe("absolute");
      expect(checks.tabCloseAfter.width).toBe(44);
      expect(checks.tabCloseAfter.height).toBe(44);
      expect(checks.tabChipAfter.height).toBe(44);

      // Pressed (:active) feedback: lightens from rest (higher light-ink alpha), never darkens.
      for (const selector of [
        "#sidebar-row-link",
        "#menu-item",
        "#ghost-btn",
        "#header-action",
        "#aria-tab",
        "#aria-tab-selected",
        "#settings-select",
        "#primary-btn",
        "#banner-btn",
      ]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).not.toBe(rest.bg);
        expect(parseRgbaAlpha(active.bg)).toBeGreaterThan(parseRgbaAlpha(rest.bg));
      }

      // Bright filled FAB scales on press without replacing its bright fill.
      const fab = await readActiveStyle(page, "#fab-btn");
      expect(fab.active.bg).toBe(fab.rest.bg);
      expect(fab.active.scale).toBe("0.95");
    } finally {
      await ctx.close();
    }
  });

  test("leaves desktop fine-pointer sizing and touch-only rules untouched", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
      colorScheme: "dark",
      hasTouch: false,
      isMobile: false,
    });
    const page = await ctx.newPage();
    try {
      await page.setContent(fixtureHtml());

      const checks = await page.evaluate(() => {
        const cs = (id: string, pseudo?: string) =>
          getComputedStyle(document.getElementById(id)!, pseudo);
        const rect = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        return {
          isCoarse: matchMedia("(pointer: coarse)").matches,
          isFine: matchMedia("(pointer: fine)").matches,
          projectHeight: rect("project-btn").height,
          footerHeight: rect("footer-btn").height,
          msgActionWidth: rect("msg-action").width,
          settingsSelectHeight: rect("settings-select").height,
          menuItemHeight: rect("menu-item").height,
          switchAfterContent: cs("settings-switch", "::after").content,
          tabCloseAfterContent: cs("tab-close", "::after").content,
          btnSelect: cs("ghost-btn").userSelect,
        };
      });

      expect(checks.isCoarse).toBe(false);
      expect(checks.isFine).toBe(true);
      expect(checks.projectHeight).toBe(40);
      expect(checks.footerHeight).toBe(36);
      expect(checks.msgActionWidth).toBe(20);
      expect(checks.settingsSelectHeight).toBe(28);
      expect(checks.menuItemHeight).toBe(36);
      expect(checks.switchAfterContent).toBe("none");
      expect(checks.tabCloseAfterContent).toBe("none");
      expect(checks.btnSelect).toBe("auto");

      // Coarse-only active tint/scale does not apply on desktop fine pointer.
      const fab = await readActiveStyle(page, "#fab-btn");
      expect(fab.active.scale).toBe("none");
      const menuItem = await readActiveStyle(page, "#menu-item");
      expect(menuItem.active.bg).toBe(menuItem.rest.bg);
    } finally {
      await ctx.close();
    }
  });
});
