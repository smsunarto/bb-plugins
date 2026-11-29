import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// Construct utility class names dynamically so Tailwind content scanning during
// `bb plugin build` never emits test-fixture utilities into dist/app.css.
const CLS_TOUCH_NONE = ["touch", "none"].join("-");
const CLS_SELECT_TEXT = ["select", "text"].join("-");
const CLS_BG_FOREGROUND = ["bg", "foreground"].join("-");
const CLS_ACTIVE_SCALE = "fx-active-scale";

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
      .${CLS_BG_FOREGROUND} { background-color: var(--foreground); }
      .${CLS_ACTIVE_SCALE}:active { scale: 0.92; }
    }
    body { margin: 0; padding: 24px; background: var(--background); display: flex; flex-direction: column; gap: 20px; }
    .fx-disc { width: 44px; height: 48px; border-radius: 9999px; color: var(--background); }
    .fx-stop { width: 44px; height: 48px; border-radius: 9999px; background: var(--foreground); color: var(--background); }
    .fx-mic { width: 44px; height: 48px; border-radius: 9999px; background: transparent; color: var(--foreground); }
  </style>
  <style>${themeCss}</style>
</head>
<body>
  <button id="plain-btn" type="button" style="width:44px;height:44px">Action</button>
  <button id="selectable-btn" type="button" class="${CLS_SELECT_TEXT}">Selectable button</button>
  <button id="drag-handle" type="button" class="${CLS_TOUCH_NONE}" style="width:44px;height:44px">Handle</button>

  <div role="tablist">
    <button id="tab-item" type="button" role="tab" style="width:80px;height:36px">Tab</button>
  </div>
  <div role="menu">
    <button id="menu-item" type="button" role="menuitem" style="width:200px;height:36px">Item</button>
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
  </div>

  <input id="text-input" type="text" value="Editable input" />
  <textarea id="composer-textarea">Editable textarea</textarea>
  <div id="editable-div" contenteditable="true">Rich text</div>

  <!-- Composer filled submit, primary voice, stop, utility-scaled, disabled, and transparent mic buttons -->
  <button id="send-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-t3-composer-submit-kind="ArrowUp">Send</button>
  <button id="voice-disc" type="button" class="fx-disc ${CLS_BG_FOREGROUND}" data-t3-composer-voice="">Voice</button>
  <button id="stop-disc" type="button" class="fx-stop" data-t3-composer-stop="">Stop</button>
  <button id="custom-scale-send" type="button" class="fx-disc ${CLS_BG_FOREGROUND} ${CLS_ACTIVE_SCALE}" data-t3-composer-submit-kind="ArrowUp">Custom</button>
  <button id="disabled-send" type="button" disabled class="fx-disc ${CLS_BG_FOREGROUND}" data-t3-composer-submit-kind="ArrowUp">Disabled</button>
  <button id="transparent-mic" type="button" class="fx-mic" data-t3-composer-voice="">Mic</button>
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
      return { bg: cs.backgroundColor, scale: cs.scale };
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

describe("bb Monokai touch feel (coarse pointer)", () => {
  test("contains no kit hash class references or aria-label selectors in the touch-feel block", () => {
    expect(themeCss).not.toMatch(/bbui-[0-9a-f]{8,}-/);
    const blockStart = themeCss.indexOf("Touch feel on coarse-pointer devices");
    expect(blockStart).toBeGreaterThan(-1);
    const touchFeelBlock = themeCss.slice(blockStart);
    expect(touchFeelBlock).not.toContain("aria-label");
    expect(touchFeelBlock).not.toContain("::after");
    expect(touchFeelBlock).not.toContain("clip-path");
  });

  test("applies tap highlight, layered touch-action/user-select, and press scale on filled Send/Voice/Stop only at 390px", async () => {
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
        return {
          innerWidth: window.innerWidth,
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

      expect(checks.innerWidth).toBe(390);
      expect(checks.isCoarse).toBe(true);
      expect(checks.tapHighlight).toBe("rgba(0, 0, 0, 0)");
      expect(checks.htmlTouchAction).toBe("manipulation");
      expect(checks.dragHandleTouch).toBe("none");

      expect(checks.btnSelect).toBe("none");
      expect(checks.tabSelect).toBe("none");
      expect(checks.menuSelect).toBe("none");
      expect(checks.selectableBtnSelect).toBe("text");
      expect(checks.checklistSelect).toBe("auto");
      expect(checks.proseSelect).toBe("auto");
      expect(checks.codeSelect).toBe("auto");
      expect(checks.inputSelect).toBe("auto");
      expect(checks.textareaSelect).toBe("auto");
      expect(checks.editableSelect).toBe("auto");

      // Filled Send, primary Voice, and Stop discs scale 0.96 without changing fill.
      for (const selector of ["#send-disc", "#voice-disc", "#stop-disc"]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
        expect(active.scale).toBe("0.96");
      }

      // Utility-owned active scale beats @layer base.
      const customScale = await readActiveStyle(page, "#custom-scale-send");
      expect(customScale.active.scale).toBe("0.92");

      // Transparent mic, disabled Send, and plain buttons never scale or change fill.
      for (const selector of ["#transparent-mic", "#disabled-send", "#plain-btn"]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
        expect(active.scale).toBe("none");
      }
    } finally {
      await ctx.close();
    }
  });

  test("respects prefers-reduced-motion: reduce for filled composer buttons", async () => {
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
      for (const selector of ["#send-disc", "#voice-disc", "#stop-disc"]) {
        const { rest, active } = await readActiveStyle(page, selector);
        expect(active.bg).toBe(rest.bg);
        expect(active.scale).toBe("none");
      }
    } finally {
      await ctx.close();
    }
  });

  test("leaves desktop fine-pointer buttons and touch-only rules untouched", async () => {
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

      const checks = await page.evaluate(() => ({
        innerWidth: window.innerWidth,
        isCoarse: matchMedia("(pointer: coarse)").matches,
        isFine: matchMedia("(pointer: fine)").matches,
        btnSelect: getComputedStyle(document.getElementById("plain-btn")!).userSelect,
      }));

      expect(checks.innerWidth).toBe(1440);
      expect(checks.isCoarse).toBe(false);
      expect(checks.isFine).toBe(true);
      expect(checks.btnSelect).toBe("auto");

      for (const selector of ["#send-disc", "#voice-disc", "#stop-disc"]) {
        const { active } = await readActiveStyle(page, selector);
        expect(active.scale).toBe("none");
      }
    } finally {
      await ctx.close();
    }
  });
});
