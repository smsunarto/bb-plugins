/**
 * Lays the composer's action row out in Chromium with this plugin's app.css and checks
 * where the permission mode lands as the row's contents change: after a stable
 * slot of content-sized pills, and still while a draft is typed (BBP-247). The row mirrors
 * PromptBoxActionRow's markup; `.row`, `.left`, `.right` and `.submit` stand in for its
 * Tailwind classes at the same one-class specificity, so app.css wins where it would in bb.
 */
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const APP_CSS = readFileSync(new URL("../../../app.css", import.meta.url), "utf8");

const TAILWIND_STAND_INS = `
  * { box-sizing: border-box; margin: 0; }
  body { padding: 16px; font: 14px/20px sans-serif; }
  button { font-family: inherit; display: inline-flex; align-items: center; padding: 0; border: 0; height: 28px; }
  .row { position: relative; display: flex; flex-shrink: 0; flex-direction: row; flex-wrap: wrap;
    align-items: center; gap: 12px; padding: 4px 12px 8px; }
  .left { display: flex; min-width: 36px; flex: 1 1 0%; flex-direction: row; align-items: center;
    gap: 4px; }
  .right { display: flex; min-width: 0; max-width: 100%; flex-shrink: 0; flex-direction: row;
    flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 4px; }
  .submit { display: flex; flex-shrink: 0; flex-direction: row; align-items: center; }
  .contents { display: contents; }
  .perm { display: flex; min-width: 0; align-items: center; }
  .circle { width: 44px; height: 44px; flex-shrink: 0; }
`;

/** A label of a fixed width, so the fixture does not depend on the machine's fonts. */
const label = (width: number) => `<span style="display:inline-block;width:${width}px"></span>`;

/** This plugin's model and effort pills, Opus 5.5 and Medium. */
const modelAndEffort = (width: number) =>
  `<button data-t3-model-picker-trigger>${label(width)}</button><button data-t3-traits-trigger>${label(58)}</button>`;
/** BB's own picker, shown until the machine lists its models. */
const hostPicker = (width: number) =>
  `<button aria-keyshortcuts="Meta+Shift+M">${label(width)}</button>`;

function actionRow({
  pickers,
  draft,
  permissionWidth = 36,
}: {
  pickers: string;
  draft: boolean;
  permissionWidth?: number;
}) {
  const voice = `<span><button class="circle" data-t3-composer-voice data-promptbox-expanded-only></button></span>`;
  return `
    <form data-t3-composer data-promptbox>
      <div class="row" data-promptbox-action-row>
        <div class="left" data-promptbox-expanded-only data-promptbox-standard-actions>
          <button class="circle" data-t3-composer-actions-menu aria-label="Attach files"></button>
          <div data-t3-composer-controls>${pickers}</div>
          <span class="perm" data-t3-permission><button>${label(permissionWidth)}</button></span>
        </div>
        <div class="right" data-promptbox-standard-actions>
          <span class="contents" data-t3-composer-save-action></span>
          ${draft ? voice : ""}
          <div class="submit" data-promptbox-submit-group><button class="circle" data-promptbox-submit-action></button></div>
        </div>
      </div>
    </form>`;
}

let browser: Browser;
let phonePage: Page;
let desktopPage: Page;

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
  const content = `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${TAILWIND_STAND_INS}</style><style>${APP_CSS}</style><main></main>`;
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 3,
  });
  phonePage = await phoneCtx.newPage();
  await phonePage.setContent(content);
  const desktopCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  desktopPage = await desktopCtx.newPage();
  await desktopPage.setContent(content);
});

afterAll(async () => {
  await browser.close();
});

async function openPage(device: "phone" | "desktop", width: number) {
  const page = device === "phone" ? phonePage : desktopPage;
  await page.setViewportSize({ width, height: device === "phone" ? 844 : 900 });
  return page;
}

type Geometry = { permission: number; permissionTop: number; plusTop: number; overlap: number };

async function layOut(page: Page, row: string): Promise<Geometry> {
  await page.evaluate((html) => {
    document.querySelector("main")!.innerHTML = html;
  }, row);
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const permission = box("[data-t3-permission]");
    const right = box("[data-promptbox-action-row] > .right");
    return {
      permission: permission.x,
      permissionTop: Math.round(permission.top),
      plusTop: Math.round(box("[data-t3-composer-actions-menu]").top),
      overlap: Math.max(0, Math.round(permission.right - right.left)),
    };
  });
}

describe("the permission mode's place in the action row", () => {
  it("stays put on a phone while a draft is typed and cleared", async () => {
    const page = await openPage("phone", 390);
    const empty = await layOut(page, actionRow({ pickers: modelAndEffort(78), draft: false }));
    const typing = await layOut(page, actionRow({ pickers: modelAndEffort(78), draft: true }));
    const cleared = await layOut(page, actionRow({ pickers: modelAndEffort(78), draft: false }));

    expect(typing).toEqual(empty);
    expect(cleared).toEqual(empty);
    expect(empty.permissionTop).toBe(empty.plusTop);
    expect(empty.overlap).toBe(0);
  });

  for (const [device, width] of [
    ["phone", 390],
    ["phone", 440],
    ["desktop", 1920],
    ["desktop", 1000],
    ["desktop", 480],
  ] as const) {
    it(`holds permission while Opus 5.5 High loads on a ${width}px ${device}`, async () => {
      const page = await openPage(device, width);
      const loading =
        '<span data-t3-reserve="model">Opus 5.5</span><span data-t3-reserve="effort">High</span>' +
        hostPicker(150);
      const loaded =
        '<button data-t3-model-picker-trigger><span style="padding-left:20px">Opus 5.5</span></button><button data-t3-traits-trigger>High</button>';
      const before = await layOut(page, actionRow({ pickers: loading, draft: false }));
      const after = await layOut(page, actionRow({ pickers: loaded, draft: false }));
      expect(after).toEqual(before);
      expect(after.overlap).toBe(0);
    });

    it(`keeps short pickers content-sized within the reserved slot on a ${width}px ${device}`, async () => {
      const page = await openPage(device, width);
      for (const pickers of [hostPicker(150), modelAndEffort(78)]) {
        for (const draft of [false, true]) {
          const { overlap } = await layOut(page, actionRow({ pickers, draft }));
          const spacing = await page.evaluate(() => {
            const box = (selector: string) =>
              document.querySelector(selector)!.getBoundingClientRect();
            const plus = box("[data-t3-composer-actions-menu]");
            const controls = box("[data-t3-composer-controls]");
            const pills = [...document.querySelectorAll("[data-t3-composer-controls] > button")];
            return {
              beforePills: Math.round(controls.left - plus.right),
              afterPills:
                box("[data-t3-permission]").left - pills.at(-1)!.getBoundingClientRect().right,
              extraWidth: pills.map((pill) => {
                const style = getComputedStyle(pill);
                return (
                  pill.getBoundingClientRect().width -
                  parseFloat(style.paddingInlineStart) -
                  parseFloat(style.paddingInlineEnd) -
                  pill.firstElementChild!.getBoundingClientRect().width
                );
              }),
            };
          });
          for (const extra of spacing.extraWidth) expect(extra).toBeLessThanOrEqual(1);
          expect(spacing.afterPills).toBe(spacing.beforePills);
          expect(overlap).toBe(0);
        }
      }
    });
  }

  it.each([320, 340, 390])(
    "fits the host fallback inside its touch slot at %ipx",
    async (width) => {
      const page = await openPage("phone", width);
      await layOut(page, actionRow({ pickers: hostPicker(150), draft: false }));
      const overflow = await page
        .locator("[data-t3-composer-controls]")
        .evaluate(
          (slot) =>
            slot.querySelector("button")!.getBoundingClientRect().right -
            slot.getBoundingClientRect().right,
        );
      expect(overflow).toBeLessThanOrEqual(0);
    },
  );

  for (const [device, width] of [
    ["desktop", 320],
    ["desktop", 1920],
    ["phone", 320],
    ["phone", 390],
  ] as const) {
    it(`anchors permission through Auto to Full and back at ${width}px on ${device}`, async () => {
      const page = await openPage(device, width);
      // Compact Auto is about 7px wider than Full. On wide rows both names expand.
      const [auto, full] = width === 1920 ? [97, 70] : [29, 22];
      for (const draft of [false, true]) {
        const measure = (pickers: string, permissionWidth: number) =>
          layOut(page, actionRow({ pickers, draft, permissionWidth }));
        const ready = modelAndEffort(110);
        const initial = await measure(ready, auto);
        for (const mode of [full, auto, full]) {
          const loaded = await measure(ready, mode);
          expect(loaded.permission).toBe(initial.permission);
          expect(loaded.permissionTop).toBe(loaded.plusTop);
          expect(loaded.overlap).toBe(0);
        }
      }
    });

    it(`keeps both action groups aligned during a picker swap at ${width}px on ${device}`, async () => {
      const page = await openPage(device, width);
      const fallback = await layOut(page, actionRow({ pickers: hostPicker(150), draft: true }));
      const loaded = await layOut(page, actionRow({ pickers: modelAndEffort(78), draft: true }));
      expect(loaded.permissionTop).toBe(fallback.permissionTop);
      expect(fallback.overlap).toBe(0);
      expect(loaded.overlap).toBe(0);
      const centers = await page.locator("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return Math.round(rect.y + rect.height / 2);
        }),
      );
      expect(new Set(centers).size).toBe(1);
    });
  }

  it.each([
    ["desktop", 1920, 56],
    ["phone", 379, 36], // First width with a provider icon.
  ] as const)(
    "truncates long effort names before losing the model label on %s at %ipx",
    async (device, width, minimum) => {
      const page = await openPage(device, width);
      const pickers = `
      <button data-t3-model-picker-trigger>
        <span style="display:flex;min-width:0;gap:4px">
          <span aria-hidden="true" style="flex:none;width:16px"></span>
          <span data-t3-model-picker-label style="overflow:hidden;width:94px">Gemini 4 Neon</span>
        </span>
      </button>
      <button data-t3-traits-trigger>
        <span data-t3-traits-label style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">Extremely high reasoning effort</span>
      </button>`;
      await layOut(page, actionRow({ pickers, draft: true }));
      const modelWidth = await page
        .locator("[data-t3-model-picker-label]")
        .evaluate((el) => el.clientWidth);
      expect(modelWidth).toBeGreaterThanOrEqual(minimum);
      expect(
        await page
          .locator("[data-t3-traits-label]")
          .evaluate((el) => el.scrollWidth > el.clientWidth),
      ).toBe(true);
    },
  );

  it("follows the + button directly when the model slot holds nothing", async () => {
    const page = await openPage("desktop", 1440);
    await layOut(page, actionRow({ pickers: "", draft: false }));
    const gap = await page.evaluate(
      () =>
        document.querySelector("[data-t3-permission]")!.getBoundingClientRect().left -
        document.querySelector("[data-t3-composer-actions-menu]")!.getBoundingClientRect().right,
    );
    expect(gap).toBe(4);
  });
});

/** The row as PromptBoxToolbar draws it now, with every button a draft can bring. */
function fullRow({ draft, save, chip }: { draft: boolean; save: boolean; chip: boolean }) {
  const text = (value: string) =>
    `<span style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${value}</span>`;
  return `
    <form data-t3-composer data-promptbox>
      <div class="row" data-promptbox-action-row>
        <div class="left" data-promptbox-expanded-only data-promptbox-standard-actions>
          <button class="circle" data-t3-composer-actions-menu></button>
          <div data-t3-composer-controls>
            <button data-t3-model-picker-trigger>
              <span style="display:flex;min-width:0;gap:4px">
                <span aria-hidden="true" style="flex:none;width:16px"></span>${text("GPT-5.6-Terra")}
              </span>
            </button>
            <button data-t3-traits-trigger>${text("Extra High")}</button>
          </div>
          <span class="perm" data-t3-permission><button>${text("Edits")}</button></span>
          <span data-plugin-composer-action><span data-bb-plugin-root>${
            chip ? "<button>3</button>" : "<span hidden></span>"
          }</span></span>
        </div>
        <div class="right" data-promptbox-standard-actions>
          <span class="contents">${save ? "<button data-t3-composer-save-draft></button>" : ""}</span>
          <span class="contents">
            <button style="height:40px;padding:0 12px" data-t3-prompt-stash-trigger></button>
          </span>
          ${draft ? "<span><button data-t3-composer-voice></button></span>" : ""}
          <div class="submit">
            <button data-promptbox-submit-action ${draft ? "" : "data-t3-composer-voice"}></button>
          </div>
        </div>
      </div>
    </form>`;
}

describe.each([320, 360, 440])("the action row of a %ipx phone", (width) => {
  it.each([
    { name: "a draft", save: false, chip: false },
    { name: "Save draft", save: true, chip: false },
    { name: "another plugin's button", save: false, chip: true },
    { name: "both", save: true, chip: true },
  ])("overlaps nothing with $name, and typing keeps its lines", async ({ save, chip }) => {
    const page = await openPage("phone", width);
    const measure = async (draft: boolean) => {
      await layOut(page, fullRow({ draft, save, chip }));
      return page.evaluate(() => {
        const row = document.querySelector("[data-promptbox-action-row]")!.getBoundingClientRect();
        const boxes = [...document.querySelectorAll("button")].map((button) =>
          button.getBoundingClientRect(),
        );
        const shared = (a: DOMRect, b: DOMRect) =>
          Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
          Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;
        return {
          lines: new Set(boxes.map((box) => Math.round(box.top))).size,
          smallest: Math.min(...boxes.map((box) => Math.min(box.width, box.height))),
          overlaps: boxes.filter((box, index) =>
            boxes.slice(index + 1).some((other) => shared(box, other)),
          ).length,
          outside: boxes.filter((box) => box.left < row.left - 0.5 || box.right > row.right + 0.5)
            .length,
        };
      });
    };
    const empty = await measure(false);
    const typed = await measure(true);

    expect(typed).toMatchObject({ overlaps: 0, outside: 0 });
    // Another plugin's button keeps its own 40px floor.
    expect(typed.smallest).toBeGreaterThanOrEqual(chip ? 40 : 44);
    expect(typed.lines).toBe(empty.lines);
    if (width >= 360 && !save && !chip) expect(typed.lines).toBe(1);
  });
});
