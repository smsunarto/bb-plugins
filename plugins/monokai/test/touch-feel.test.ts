import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// Construct utility class tokens dynamically so Tailwind content scanning during
// `bb plugin build` never emits test-fixture utilities into dist/app.css.
const CLS_TOUCH_NONE = ["touch", "none"].join("-");
const CLS_SELECT_TEXT = ["select", "text"].join("-");
const CLS_ABSOLUTE = ["abso", "lute"].join("");
const CLS_BG_PRIMARY = ["bg", "primary"].join("-");
const CLS_BG_VAR_PRIMARY = "fx-var-primary";
const CLS_BG_SCRIM = "fx-scrim";
const CLS_BG_FOREGROUND = ["bg", "foreground"].join("-");
const CLS_BG_DESTRUCTIVE = ["bg", "destructive"].join("-");
const CLS_BG_SIDEBAR_ACCENT = "fx-sidebar-accent";
const CLS_ACTIVE_STATE = "fx-active-state";
const CLS_ACTIVE_DESTRUCTIVE = "fx-active-destructive";
const CLS_ACTIVE_SIDEBAR_BORDER = "fx-active-sidebar-border";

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
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    @layer base {
      button { background-color: transparent; border: 0; padding: 0; color: var(--foreground); }
    }
    @layer utilities {
      .${CLS_TOUCH_NONE} { touch-action: none; }
      .${CLS_SELECT_TEXT} { user-select: text; -webkit-user-select: text; }
      .${CLS_ABSOLUTE} { position: absolute; }
      .${CLS_BG_PRIMARY} { background-color: var(--primary); }
      .${CLS_BG_VAR_PRIMARY} { background-color: var(--primary); }
      .${CLS_BG_SCRIM} { background-color: rgba(0, 0, 0, 0.45); }
      .${CLS_BG_FOREGROUND} { background-color: var(--foreground); }
      .${CLS_BG_DESTRUCTIVE} { background-color: var(--destructive); }
      .${CLS_BG_SIDEBAR_ACCENT} { background-color: var(--sidebar-accent); }
      .${CLS_ACTIVE_STATE}:active { background-color: var(--state-active); }
      .${CLS_ACTIVE_DESTRUCTIVE}:active { background-color: color-mix(in oklab, var(--destructive) 20%, transparent); }
      .${CLS_ACTIVE_SIDEBAR_BORDER}:active { background-color: var(--sidebar-border); }
    }
    body { margin: 0; padding: 24px; background: var(--background); display: flex; flex-direction: column; gap: 28px; }
    .fx-row { position: relative; display: flex; align-items: center; height: 40px; }
    .fx-row-link { position: absolute; inset: 0; }
    .fx-nav-row { display: flex; align-items: center; width: 260px; height: 44px; }
    .fx-inline-link { display: inline; font-size: 13px; line-height: 18px; }
    .fx-disc { width: 40px; height: 40px; border-radius: 9999px; color: var(--background); }
    .fx-held { background-color: var(--state-active); width: 44px; height: 44px; }
    .fx-destructive-item { color: var(--destructive-text); height: 36px; width: 200px; text-align: left; }
    .fx-radio-card { width: 320px; height: 56px; background: var(--card); }
    .fx-tile { position: relative; width: 200px; height: 98px; background: var(--card); }
    .fx-tile-remove { right: 4px; top: 4px; width: 20px; height: 20px; }
    .fx-header-box { position: relative; width: 300px; height: 64px; display: flex; align-items: center; gap: 8px; }
    .fx-header-icon { width: 28px; height: 28px; }
    .fx-check-list { display: flex; flex-direction: column; gap: 12px; }
    .fx-checkbox { width: 16px; height: 16px; background: var(--card); }
    .fx-pager-row { display: flex; align-items: center; gap: 4px; height: 44px; }
    .fx-pager-btn { width: 44px; height: 44px; border-radius: 9999px; }
    .fx-pill { position: relative; display: inline-flex; align-items: center; height: 36px; }
    .fx-pill-btn { width: 112px; height: 36px; border-radius: 9999px; }
    .fx-pill-close { right: auto; left: 4px; width: 36px; height: 36px; border-radius: 9999px; }
  </style>
  <style>${themeCss}</style>
</head>
<body>
  <div data-sidebar="panel">
    <aside data-sidebar="sidebar">
      <button id="sidebar-nav-item" type="button" data-sidebar-navigation-item="source-control/source-control" class="fx-nav-row">Source Control</button>
      <button id="sidebar-nav-more" type="button" data-sidebar-navigation-more="" class="fx-nav-row">More</button>
      <div data-gtd-row="thr_1">
        <div class="fx-row">
          <a id="sidebar-row-link" data-sidebar-thread-id="thr_1" href="#" class="fx-row-link">Row</a>
        </div>
      </div>
      <div data-gtd-row="thr_2">
        <div class="fx-row">
          <a id="sidebar-row-current-page" data-sidebar-thread-id="thr_2" aria-current="page" href="#" class="fx-row-link" style="background-color: var(--state-active)">Current page</a>
        </div>
      </div>
      <div data-gtd-row="thr_3">
        <div class="fx-row">
          <a id="sidebar-row-current-true" data-sidebar-thread-id="thr_3" aria-current="true" href="#" class="fx-row-link" style="background-color: var(--state-active)">Current true</a>
        </div>
      </div>
      <button id="sidebar-menu-plain" type="button" data-sidebar="menu-button" style="width:200px;height:36px">Plain menu btn</button>
      <button id="footer-update-btn" type="button" data-sidebar="menu-button" class="${CLS_BG_SIDEBAR_ACCENT} ${CLS_ACTIVE_SIDEBAR_BORDER}" style="width:36px;height:36px">Up</button>
      <button id="fab-btn" type="button" data-gtd-new-thread-fab="" class="fx-disc ${CLS_BG_FOREGROUND}">New</button>
    </aside>
  </div>

  <div data-root-compose-mobile-recents="">
    <a id="home-recent-row" href="#" style="display:block;width:280px;height:44px">Recent thread</a>
  </div>

  <div data-split-pane-id="pane-1">
    <header>
      <div data-testid="app-page-header-content-row" class="fx-header-box">
        <div><span>Title</span></div>
        <div style="display:flex;align-items:center;gap:2px">
          <button id="compact-header-btn" type="button" class="fx-header-icon">A</button>
          <button id="compact-header-neighbour" type="button" class="fx-header-icon">B</button>
          <button id="abs-header-btn" type="button" class="${CLS_ABSOLUTE}" style="right:4px;top:4px;width:20px;height:20px">X</button>
        </div>
      </div>
    </header>
  </div>

  <div data-testid="mobile-panel-tab-pager" class="fx-pager-row">
    <div>
      <div data-tab-pill="">
        <button id="pager-pinned-tab" type="button" aria-pressed="false" class="fx-pager-btn">i</button>
      </div>
    </div>
    <div data-testid="mobile-panel-tab-viewport">
      <div data-tab-pill="" class="fx-pill">
        <button id="pager-inactive-tab" type="button" aria-pressed="false" class="fx-pill-btn">Tab 1</button>
      </div>
      <div data-tab-pill="" class="fx-pill">
        <button id="pager-active-tab" type="button" aria-pressed="true" class="fx-pill-btn" style="background-color: var(--state-active)">Tab 2</button>
        <button id="pager-close-btn" type="button" data-tab-pill-close="true" class="${CLS_ABSOLUTE} fx-pill-close">x</button>
      </div>
    </div>
    <div>
      <button id="pager-new-tab-btn" type="button" data-panel-new-tab="" class="fx-pager-btn">+</button>
    </div>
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
    <button id="expandable-selectable-btn" type="button" class="${CLS_SELECT_TEXT}">Pending interaction title</button>
  </div>

  <div role="tablist">
    <button id="aria-tab" type="button" role="tab" aria-selected="false" style="width:80px;height:36px">Tab A</button>
  </div>

  <div role="menu">
    <button id="menu-item-active" type="button" role="menuitem" class="${CLS_ACTIVE_STATE}" style="width:200px;height:36px">Item</button>
    <button id="menu-destructive-active" type="button" role="menuitem" class="fx-destructive-item ${CLS_ACTIVE_DESTRUCTIVE}">Delete</button>
  </div>

  <div class="fx-tile">
    <button id="abs-kit-btn" type="button" data-bb-control="secondary" class="${CLS_ABSOLUTE} fx-tile-remove">X</button>
  </div>

  <div class="fx-check-list">
    <button id="check-1" type="button" role="checkbox" aria-checked="false" class="fx-checkbox"></button>
    <button id="check-2" type="button" role="checkbox" aria-checked="false" class="fx-checkbox"></button>
  </div>

  <ul>
    <li id="notif-row" data-testid="notification-row" style="width:280px;height:48px">Notification</li>
  </ul>

  <div data-control-placement="inline">
    <p>Grant access. <button id="settings-inline-link" type="button" class="fx-inline-link">Check microphone access</button> in settings.</p>
  </div>

  <!-- Allowlisted ghost control plus individual single-attribute exclusion cases -->
  <button id="ghost-ctrl" type="button" data-bb-control="ghost" style="width:44px;height:44px">Ghost</button>
  <button id="ghost-with-active-util" type="button" data-bb-control="ghost" class="${CLS_ACTIVE_STATE}" style="width:44px;height:44px">Ghost active</button>
  <button id="ghost-expanded" type="button" data-bb-control="ghost" aria-expanded="true" class="fx-held">Expanded</button>
  <button id="ghost-open" type="button" data-bb-control="ghost" data-state="open" class="fx-held">Open</button>
  <button id="ghost-pressed" type="button" data-bb-control="ghost" aria-pressed="true" class="fx-held">Pressed</button>
  <button id="ghost-selected" type="button" data-bb-control="ghost" aria-selected="true" class="fx-held">Selected</button>
  <button id="ghost-on" type="button" data-bb-control="ghost" data-state="on" class="fx-held">On</button>
  <button id="ghost-state-active" type="button" data-bb-control="ghost" data-state="active" class="fx-held">Active</button>
  <button id="ghost-checked" type="button" data-bb-control="ghost" data-state="checked" class="fx-held">Checked</button>
  <button id="ghost-current-page" type="button" data-bb-control="ghost" aria-current="page" class="fx-held">Current page</button>
  <button id="ghost-current-true" type="button" data-bb-control="ghost" aria-current="true" class="fx-held">Current true</button>

  <!-- Findings 1, 4, 5 regression fixtures -->
  <button id="var-primary-btn" type="button" class="${CLS_BG_VAR_PRIMARY}" style="width:120px;height:36px">Ask agent to fix</button>
  <button id="lightbox-scrim-btn" type="button" class="${CLS_BG_SCRIM}" style="width:40px;height:40px">Close</button>
  <button id="commit-current-true" type="button" aria-current="true" style="width:200px;height:40px;background-color:var(--state-active)">Selected commit</button>
  <button id="kit-outline-btn" type="button" data-bb-control="outline" style="width:100px;height:32px">Use Redis</button>

  <!-- Filled controls that scale on press under no-preference -->
  <button id="primary-btn" type="button" class="${CLS_BG_PRIMARY}" data-bb-control="primary" style="width:80px;height:36px">Primary</button>
  <button id="send-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-bb-control="primary" data-t3-composer-submit-kind="ArrowUp">Send</button>
  <button id="voice-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-bb-control="primary" data-t3-composer-voice="">Voice</button>
  <button id="destructive-btn" type="button" class="${CLS_BG_DESTRUCTIVE}" style="width:80px;height:36px">Delete</button>
  <button id="stop-run-btn" type="button" aria-label="Stop run" style="width:36px;height:36px;background:var(--secondary)">Stop</button>
  <button id="scroll-latest-btn" type="button" aria-label="Scroll to latest event" style="width:36px;height:36px">Down</button>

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
      return { bg: cs.backgroundColor, color: cs.color, scale: cs.scale, clipPath: cs.clipPath };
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
    el.scrollIntoView({ block: "center", inline: "center" });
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

  test("applies allowlisted pressed states, layered utilities, non-overlapping header targets, and findings 1-5 protections at 390px", async () => {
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
        const absKitRect = rect("abs-kit-btn");
        const tileRect = document.querySelector(".fx-tile")!.getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          isCoarse: matchMedia("(pointer: coarse)").matches,
          tapHighlight: getComputedStyle(document.documentElement).getPropertyValue(
            "-webkit-tap-highlight-color",
          ),
          htmlTouchAction: getComputedStyle(document.documentElement).touchAction,
          dragHandleTouch: cs("drag-handle").touchAction,
          // Layered user-select: interactive chrome is none; utility-marked buttons, prose, checklists, and editors stay selectable.
          btnSelect: cs("ghost-ctrl").userSelect,
          tabSelect: cs("aria-tab").userSelect,
          menuSelect: cs("menu-item-active").userSelect,
          expandableBtnSelect: cs("expandable-selectable-btn").userSelect,
          checklistSelect: cs("checklist-item").userSelect,
          proseSelect: cs("prose-p").userSelect,
          codeSelect: cs("code-el").userSelect,
          textareaSelect: cs("composer-textarea").userSelect,
          editableSelect: cs("editable-div").userSelect,
          // Finding 2: layered positioning never overrides positioned-corner utilities.
          absKitPos: cs("abs-kit-btn").position,
          absKitTopOffset: Math.round(absKitRect.top - tileRect.top),
          absKitRightGap: Math.round(tileRect.right - absKitRect.right),
          absHeaderPos: cs("abs-header-btn").position,
          // Inline settings link stays inline height.
          inlineLinkHeight: rect("settings-inline-link").height,
        };
      });

      expect(checks.innerWidth).toBe(390);
      expect(checks.isCoarse).toBe(true);
      expect(checks.tapHighlight).toBe("rgba(0, 0, 0, 0)");
      expect(checks.htmlTouchAction).toBe("manipulation");
      expect(checks.dragHandleTouch).toBe("none");

      expect(checks.btnSelect).toBe("none");
      expect(checks.tabSelect).toBe("none");
      expect(checks.menuSelect).toBe("none");
      expect(checks.expandableBtnSelect).toBe("text");
      expect(checks.checklistSelect).toBe("auto");
      expect(checks.proseSelect).toBe("auto");
      expect(checks.codeSelect).toBe("auto");
      expect(checks.textareaSelect).toBe("auto");
      expect(checks.editableSelect).toBe("auto");

      expect(checks.absKitPos).toBe("absolute");
      expect(checks.absKitTopOffset).toBe(4);
      expect(checks.absKitRightGap).toBe(4);
      expect(checks.absHeaderPos).toBe("absolute");
      expect(checks.inlineLinkHeight).toBeLessThan(28);

      // On phone (390px), Monokai's phone header rule already gives header buttons a 44x44 box.
      const headerHit = await probeHitBox(page, "compact-header-btn");
      expect(headerHit.rectWidth).toBe(44);
      expect(headerHit.rectHeight).toBe(44);
      expect(headerHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(headerHit.hitHeight).toBeGreaterThanOrEqual(44);

      // Finding 5: checkboxes and kit outline buttons get no generic pseudo-element expansion.
      const check1Hit = await probeHitBox(page, "check-1");
      expect(check1Hit.hitWidth).toBeLessThanOrEqual(17);
      expect(check1Hit.hitHeight).toBeLessThanOrEqual(17);
      const outlineHit = await probeHitBox(page, "kit-outline-btn");
      expect(outlineHit.hitHeight).toBeLessThanOrEqual(33);

      // Allowlisted transparent ghosts strictly lighten in luminance on dark ground.
      for (const selector of [
        "#ghost-ctrl",
        "#sidebar-row-link",
        "#sidebar-nav-item",
        "#sidebar-nav-more",
        "#sidebar-menu-plain",
        "#home-recent-row",
        "#compact-header-btn",
        "#pager-pinned-tab",
        "#pager-inactive-tab",
        "#pager-new-tab-btn",
      ]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(luminanceOnDark(active.bg)).toBeGreaterThan(luminanceOnDark(rest.bg));
      }

      // Pinned tab-pager icon uses a circular inset clip on press instead of mutating padding.
      const pinnedTab = await readActiveStyle(page, "#pager-pinned-tab");
      expect(pinnedTab.active.clipPath).toContain("inset(4px");

      // Tab close button is left out (no crescent pressed disc).
      const pagerClose = await readActiveStyle(page, "#pager-close-btn");
      expect(pagerClose.active.bg).toBe(pagerClose.rest.bg);

      // Split exclusion checks: every single open/selected/active attribute blocks pressed fill on its own.
      for (const selector of [
        "#ghost-expanded",
        "#ghost-open",
        "#ghost-pressed",
        "#ghost-selected",
        "#ghost-on",
        "#ghost-state-active",
        "#ghost-checked",
        "#ghost-current-page",
        "#ghost-current-true",
        "#sidebar-row-current-page",
        "#sidebar-row-current-true",
        "#pager-active-tab",
        "#commit-current-true",
      ]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
      }

      // Finding 1: non-allowlisted filled controls (CSS-variable primary, scrim) keep their fill.
      for (const selector of ["#var-primary-btn", "#lightbox-scrim-btn"]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
      }

      // Finding 3: utilities owning an active background beat layered chrome fallback.
      const stateActiveColor = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--state-active)";
        document.body.appendChild(probe);
        const bg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return bg;
      });
      const sidebarBorderColor = await page.evaluate(() => {
        const probe = document.createElement("div");
        probe.style.backgroundColor = "var(--sidebar-border)";
        document.body.appendChild(probe);
        const bg = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return bg;
      });

      const menuActive = await readActiveStyle(page, "#menu-item-active");
      expect(menuActive.active.bg).toBe("rgba(235, 235, 236, 0.08)");

      const ghostWithActiveUtil = await readActiveStyle(page, "#ghost-with-active-util");
      expect(ghostWithActiveUtil.active.bg).toBe(stateActiveColor);

      const destMenu = await readActiveStyle(page, "#menu-destructive-active");
      expect(destMenu.active.color).toBe(destMenu.rest.color);
      expect(destMenu.active.bg).not.toBe(destMenu.rest.bg);
      expect(destMenu.active.bg).not.toContain("235, 235, 236");

      const footerUpdate = await readActiveStyle(page, "#footer-update-btn");
      expect(footerUpdate.active.bg).toBe(sidebarBorderColor);

      // Finding 9: non-interactive notification row is not tinted.
      const notifRow = await readActiveStyle(page, "#notif-row");
      expect(notifRow.active.bg).toBe(notifRow.rest.bg);

      // Filled controls keep their fill and scale 0.96.
      for (const selector of [
        "#send-disc",
        "#voice-disc",
        "#primary-btn",
        "#destructive-btn",
        "#stop-run-btn",
        "#scroll-latest-btn",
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

  test("expands coarse-tablet header icon buttons vertically to 44px without horizontal overlap", async () => {
    const ctx = await browser.newContext({
      viewport: { width: 820, height: 1180 },
      deviceScaleFactor: 2,
      colorScheme: "dark",
      hasTouch: true,
      isMobile: true,
    });
    const page = await ctx.newPage();
    try {
      await page.setContent(fixtureHtml());
      const headerHit = await probeHitBox(page, "compact-header-btn");
      expect(headerHit.rectWidth).toBe(28);
      expect(headerHit.rectHeight).toBe(28);
      expect(headerHit.hitWidth).toBeLessThanOrEqual(29);
      expect(headerHit.hitHeight).toBeGreaterThanOrEqual(44);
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
          innerWidth: window.innerWidth,
          isCoarse: matchMedia("(pointer: coarse)").matches,
          isFine: matchMedia("(pointer: fine)").matches,
          btnSelect: cs("ghost-ctrl").userSelect,
        };
      });

      expect(checks.innerWidth).toBe(1440);
      expect(checks.isCoarse).toBe(false);
      expect(checks.isFine).toBe(true);
      expect(checks.btnSelect).toBe("auto");

      const headerHit = await probeHitBox(page, "compact-header-btn");
      expect(headerHit.hitHeight).toBeLessThanOrEqual(29);

      const send = await readActiveStyle(page, "#send-disc");
      expect(send.active.scale).toBe("none");
      const ghost = await readActiveStyle(page, "#ghost-ctrl");
      expect(ghost.active.bg).toBe(ghost.rest.bg);
      const sidebarRow = await readActiveStyle(page, "#sidebar-row-link");
      expect(sidebarRow.active.bg).toBe(sidebarRow.rest.bg);
    } finally {
      await ctx.close();
    }
  });
});
