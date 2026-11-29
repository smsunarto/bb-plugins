import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// Avoid literal Tailwind utility tokens in test source so `bb plugin build`
// does not scan and emit test-only utilities into dist/app.css.
const CLS_TOUCH_NONE = ["touch", "none"].join("-");
const CLS_SELECT_TEXT = ["select", "text"].join("-");
const CLS_BG_PRIMARY = ["bg", "primary"].join("-");
const CLS_BG_FOREGROUND = ["bg", "foreground"].join("-");
const CLS_BG_DESTRUCTIVE = ["bg", "destructive"].join("-");
const CLS_BG_SECONDARY = ["bg", "secondary"].join("-");
const CLS_BORDER_INPUT = ["border", "input"].join("-");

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
      button { background-color: transparent; border: 0; padding: 0; color: var(--foreground); }
    }
    @layer utilities {
      .${CLS_TOUCH_NONE} { touch-action: none; }
      .${CLS_SELECT_TEXT} { user-select: text; -webkit-user-select: text; }
      .${CLS_BG_PRIMARY} { background-color: var(--primary); }
      .${CLS_BG_FOREGROUND} { background-color: var(--foreground); }
      .${CLS_BG_DESTRUCTIVE} { background-color: var(--destructive); }
      .${CLS_BG_SECONDARY} { background-color: var(--secondary); }
      .${CLS_BORDER_INPUT} { border: 1px solid var(--input); }
    }
    body { margin: 0; padding: 24px; background: var(--background); display: flex; flex-direction: column; gap: 28px; }
    .fx-row { position: relative; display: flex; align-items: center; height: 40px; }
    .fx-row-link { position: absolute; inset: 0; }
    .fx-switch { width: 28px; height: 16px; border-radius: 9999px; background: var(--muted); }
    .fx-select { width: 240px; height: 28px; }
    .fx-inline-link { display: inline; font-size: 13px; line-height: 18px; }
    .fx-disc { width: 40px; height: 40px; border-radius: 9999px; background: var(--foreground); color: var(--background); }
    .fx-open-ghost { background-color: var(--state-active); width: 44px; height: 44px; }
    .fx-selected-tab { background-color: var(--surface-selected); width: 80px; height: 36px; }
    .fx-destructive-item { color: var(--destructive-text); height: 36px; width: 200px; text-align: left; }
    .fx-radio-card { width: 320px; height: 56px; background: var(--card); }
  </style>
  <style>${themeCss}</style>
</head>
<body>
  <div data-sidebar="panel">
    <aside data-sidebar="sidebar">
      <input id="sidebar-rename-input" type="text" value="Rename thread" />
      <div data-gtd-row="thr_1">
        <div class="fx-row">
          <a id="sidebar-row-link" data-sidebar-thread-id="thr_1" href="#" class="fx-row-link">Row</a>
        </div>
      </div>
      <div data-gtd-row="thr_2">
        <div class="fx-row">
          <a id="sidebar-row-active" data-sidebar-thread-id="thr_2" aria-current="page" href="#" class="fx-row-link" style="background-color: var(--state-active)">Active</a>
        </div>
      </div>
      <button id="fab-btn" type="button" data-gtd-new-thread-fab="" class="fx-disc">New</button>
    </aside>
  </div>

  <div data-split-pane-id="pane-1">
    <header>
      <input id="header-input" type="text" value="Header rename" />
      <div data-testid="app-page-header-content-row">
        <div><span>Title</span></div>
        <div><button id="header-action" type="button" style="width:44px;height:44px">Action</button></div>
      </div>
    </header>
  </div>

  <div data-message-column="">
    <div data-markdown-preview="">
      <p id="prose-p">Selectable message text</p>
      <pre id="code-pre"><code id="code-el">const x = 1;</code></pre>
    </div>
    <div class="bb-markdown-prose">
      <ul>
        <li id="checklist-item" role="checkbox" aria-checked="false">Editable checklist item</li>
      </ul>
    </div>
    <button id="expandable-select-text" type="button" class="${CLS_SELECT_TEXT}">Pending interaction title</button>
  </div>

  <div role="tablist">
    <button id="aria-tab" type="button" role="tab" aria-selected="false" style="width:80px;height:36px">Tab A</button>
    <button id="aria-tab-selected" type="button" role="tab" aria-selected="true" class="fx-selected-tab">Tab B</button>
  </div>

  <div role="menu">
    <button id="menu-item" type="button" role="menuitem" style="width:200px;height:36px">Item</button>
    <button id="menu-destructive" type="button" role="menuitem" class="fx-destructive-item">Delete</button>
  </div>

  <div data-control-placement="inline">
    <button id="settings-select" type="button" class="fx-select ${CLS_BORDER_INPUT}">Monokai</button>
    <button id="settings-switch" type="button" role="switch" aria-label="Switch" class="fx-switch"></button>
    <p>Grant access. <button id="settings-inline-link" type="button" class="fx-inline-link">Check microphone access</button> in settings.</p>
  </div>

  <button id="ghost-btn" type="button" style="width:44px;height:44px">Ghost</button>
  <button id="open-ghost-btn" type="button" aria-expanded="true" data-state="open" class="fx-open-ghost">Open</button>
  <button id="secondary-btn" type="button" class="${CLS_BG_SECONDARY}" style="width:80px;height:32px">Secondary</button>
  <button id="primary-btn" type="button" class="${CLS_BG_PRIMARY}" data-bb-control="primary" style="width:80px;height:36px">Primary</button>
  <button id="send-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-bb-control="primary" data-t3-composer-submit-kind="ArrowUp">Send</button>
  <button id="voice-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-bb-control="primary" data-t3-composer-voice="">Voice</button>
  <button id="destructive-btn" type="button" class="${CLS_BG_DESTRUCTIVE}" style="width:80px;height:36px">Delete</button>
  <button id="radio-card" type="button" role="radio" class="fx-radio-card">Quiz option</button>
  <button id="drag-handle" type="button" class="${CLS_TOUCH_NONE}" style="width:44px;height:44px">Handle</button>
  <textarea id="composer-textarea">Editable</textarea>
  <div id="editable-div" contenteditable="true">Rich text</div>
</body>
</html>`;
}

async function readActiveStyle(page: Page, selector: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  await cdp.send("DOM.getDocument", { depth: 0 });
  const read = () =>
    page.locator(selector).evaluate((el) => {
      const cs = getComputedStyle(el);
      return { bg: cs.backgroundColor, color: cs.color, scale: cs.scale };
    });
  const rest = await read();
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

/** Composite an rgba() colour over dark panel ground (#121213) and return relative luminance. */
function luminanceOnDark(color: string): number {
  const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/.exec(color);
  if (!m) return 0;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] === undefined ? 1 : Number(m[4]);
  const cr = r * a + 18 * (1 - a);
  const cg = g * a + 18 * (1 - a);
  const cb = b * a + 19 * (1 - a);
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(cr) + 0.7152 * lin(cg) + 0.0722 * lin(cb);
}

/** Measure true clickable hit span via document.elementFromPoint probing outward from center. */
async function probeHitBox(page: Page, id: string) {
  return page.evaluate((elId) => {
    const el = document.getElementById(elId)!;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hits = (x: number, y: number) => {
      const target = document.elementFromPoint(x, y);
      return target !== null && (target === el || el.contains(target));
    };
    const scan = (dx: number, dy: number, limit: number) => {
      let steps = 0;
      for (let d = 1; d <= limit; d++) {
        if (hits(cx + dx * d, cy + dy * d)) steps = d;
        else break;
      }
      return steps;
    };
    const left = scan(-1, 0, Math.ceil(rect.width / 2) + 28);
    const right = scan(1, 0, Math.ceil(rect.width / 2) + 28);
    const up = scan(0, -1, Math.ceil(rect.height / 2) + 28);
    const down = scan(0, 1, Math.ceil(rect.height / 2) + 28);
    return {
      rectWidth: Math.round(rect.width * 10) / 10,
      rectHeight: Math.round(rect.height * 10) / 10,
      hitWidth: left + right + 1,
      hitHeight: up + down + 1,
    };
  }, id);
}

describe("bb Monokai touch feel (coarse pointer)", () => {
  test("contains no kit hash class references", () => {
    expect(themeCss).not.toMatch(/bbui-[0-9a-f]{8,}-/);
  });

  test("applies tap highlight, touch-action, non-selectable chrome, elementFromPoint 44px targets, and lightening-only pressed states", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
      reducedMotion: "no-preference",
    });
    const page = await ctx.newPage();
    try {
      await page.setContent(fixtureHtml());

      const checks = await page.evaluate(() => {
        const cs = (id: string) => getComputedStyle(document.getElementById(id)!);
        const rect = (id: string) => document.getElementById(id)!.getBoundingClientRect();
        return {
          isCoarse: matchMedia("(pointer: coarse)").matches,
          tapHighlight: getComputedStyle(document.documentElement).getPropertyValue(
            "-webkit-tap-highlight-color",
          ),
          htmlTouchAction: getComputedStyle(document.documentElement).touchAction,
          dragHandleTouch: cs("drag-handle").touchAction,
          // Chrome non-selectable; prose, checklist, select-text button, and inputs remain selectable
          btnSelect: cs("ghost-btn").userSelect,
          tabSelect: cs("aria-tab").userSelect,
          menuSelect: cs("menu-item").userSelect,
          sidebarRowSelect: cs("sidebar-row-link").userSelect,
          sidebarInputSelect: cs("sidebar-rename-input").userSelect,
          headerInputSelect: cs("header-input").userSelect,
          expandableBtnSelect: cs("expandable-select-text").userSelect,
          checklistSelect: cs("checklist-item").userSelect,
          proseSelect: cs("prose-p").userSelect,
          codeSelect: cs("code-el").userSelect,
          textareaSelect: cs("composer-textarea").userSelect,
          editableSelect: cs("editable-div").userSelect,
          // Inline settings link stays inline height (never stretched to 44px)
          inlineLinkHeight: rect("settings-inline-link").height,
        };
      });

      expect(checks.isCoarse).toBe(true);
      expect(checks.tapHighlight).toBe("rgba(0, 0, 0, 0)");
      expect(checks.htmlTouchAction).toBe("manipulation");
      expect(checks.dragHandleTouch).toBe("none");

      expect(checks.btnSelect).toBe("none");
      expect(checks.tabSelect).toBe("none");
      expect(checks.menuSelect).toBe("none");
      expect(checks.sidebarRowSelect).toBe("none");
      expect(checks.sidebarInputSelect).toBe("text");
      expect(checks.headerInputSelect).toBe("text");
      expect(checks.expandableBtnSelect).toBe("text");
      expect(checks.checklistSelect).toBe("auto");
      expect(checks.proseSelect).toBe("auto");
      expect(checks.codeSelect).toBe("auto");
      expect(checks.textareaSelect).toBe("auto");
      expect(checks.editableSelect).toBe("auto");
      expect(checks.inlineLinkHeight).toBeLessThan(28);

      // elementFromPoint hit checks: layout box stays compact while clickable target reaches 44x44.
      const switchHit = await probeHitBox(page, "settings-switch");
      expect(switchHit.rectWidth).toBe(28);
      expect(switchHit.rectHeight).toBe(16);
      expect(switchHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(switchHit.hitHeight).toBeGreaterThanOrEqual(44);

      const selectHit = await probeHitBox(page, "settings-select");
      expect(selectHit.rectHeight).toBe(28);
      expect(selectHit.hitHeight).toBeGreaterThanOrEqual(44);

      const secondaryHit = await probeHitBox(page, "secondary-btn");
      expect(secondaryHit.rectHeight).toBe(32);
      expect(secondaryHit.hitHeight).toBeGreaterThanOrEqual(44);

      // Transparent/ghost/chrome controls strictly lighten in luminance on dark ground.
      for (const selector of [
        "#sidebar-row-link",
        "#menu-item",
        "#ghost-btn",
        "#header-action",
        "#aria-tab",
        "#settings-select",
        "#secondary-btn",
      ]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(luminanceOnDark(active.bg)).toBeGreaterThan(luminanceOnDark(rest.bg));
      }

      // Destructive menu item lightens background without recolouring red text white.
      const destItem = await readActiveStyle(page, "#menu-destructive");
      expect(luminanceOnDark(destItem.active.bg)).toBeGreaterThan(
        luminanceOnDark(destItem.rest.bg),
      );
      expect(destItem.active.color).toBe(destItem.rest.color);

      // Already-open, expanded, selected, and active controls keep their resting fill (never darken).
      for (const selector of ["#open-ghost-btn", "#aria-tab-selected", "#sidebar-row-active"]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
      }

      // Filled controls (white Send/Voice discs, primary, destructive, FAB) keep their fill and scale 0.96.
      for (const selector of [
        "#send-disc",
        "#voice-disc",
        "#primary-btn",
        "#destructive-btn",
        "#fab-btn",
      ]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
        expect(active.scale).toBe("0.96");
      }

      // Radio cards (e.g. genui quiz/rating) are never scaled or recoloured.
      const radioCard = await readActiveStyle(page, "#radio-card");
      expect(radioCard.active.scale).toBe("none");
      expect(radioCard.active.bg).toBe(radioCard.rest.bg);
    } finally {
      await ctx.close();
    }
  });

  test("respects prefers-reduced-motion: reduce for filled button scale", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 3,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
      reducedMotion: "reduce",
    });
    const page = await ctx.newPage();
    try {
      await page.setContent(fixtureHtml());
      const send = await readActiveStyle(page, "#send-disc");
      expect(send.active.bg).toBe(send.rest.bg);
      expect(send.active.scale).toBe("none");
    } finally {
      await ctx.close();
    }
  });

  test("leaves desktop fine-pointer sizing, hit areas, and touch-only rules untouched", async () => {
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
        const cs = (id: string) => getComputedStyle(document.getElementById(id)!);
        return {
          isCoarse: matchMedia("(pointer: coarse)").matches,
          isFine: matchMedia("(pointer: fine)").matches,
          btnSelect: cs("ghost-btn").userSelect,
        };
      });

      expect(checks.isCoarse).toBe(false);
      expect(checks.isFine).toBe(true);
      expect(checks.btnSelect).toBe("auto");

      const switchHit = await probeHitBox(page, "settings-switch");
      expect(switchHit.hitWidth).toBeLessThanOrEqual(29);
      expect(switchHit.hitHeight).toBeLessThanOrEqual(17);

      const send = await readActiveStyle(page, "#send-disc");
      expect(send.active.scale).toBe("none");
      const menuItem = await readActiveStyle(page, "#menu-item");
      expect(menuItem.active.bg).toBe(menuItem.rest.bg);
    } finally {
      await ctx.close();
    }
  });
});
