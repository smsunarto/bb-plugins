/**
 * Lays the composer's action row out in Chromium with this plugin's app.css and checks
 * where the permission mode lands as the row's contents change: after a stable
 * slot of content-sized pills, and still while a draft is typed (BBP-247). The row mirrors
 * PromptBoxActionRow's markup; `.row`, `.left`, `.right` and `.submit` stand in for its
 * Tailwind classes at the same one-class specificity, so app.css wins where it would in bb.
 */
import { observePickerWidth } from "./model-picker/picker-width";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const APP_CSS = readFileSync(new URL("../app.css", import.meta.url), "utf8");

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

beforeAll(async () => {
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser.close();
});

async function openPage(device: "phone" | "desktop", width: number) {
  const context = await browser.newContext(
    device === "phone"
      ? { viewport: { width, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 3 }
      : { viewport: { width, height: 900 } },
  );
  const page = await context.newPage();
  // Give sessionStorage a real origin for the measurement cache.
  await page.route("https://composer.test/", (route) =>
    route.fulfill({ contentType: "text/html", body: "<main></main>" }),
  );
  await page.goto("https://composer.test/");
  await page.setContent(
    `<meta name="viewport" content="width=device-width, initial-scale=1"><style>${TAILWIND_STAND_INS}</style><style>${APP_CSS}</style><main></main>`,
  );
  await page.addScriptTag({
    content: `window.observePickerWidth = ${observePickerWidth.toString()}`,
  });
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
    ["desktop", 1440],
    ["desktop", 480],
  ] as const) {
    it(`holds permission on first load and measured reload on a ${width}px ${device}`, async () => {
      const page = await openPage(device, width);
      const loading =
        '<span data-t3-reserve="model">Opus 5.5</span><span data-t3-reserve="effort">High</span>' +
        hostPicker(150);
      const loaded =
        '<button data-t3-model-picker-trigger><span style="padding-left:20px">Opus 5.5</span></button><button data-t3-traits-trigger>High</button>';
      const measure = async (pickers: string, pending: boolean) => {
        await layOut(page, actionRow({ pickers, draft: false }));
        return page.evaluate(async (isLoading) => {
          const slot = document.querySelector<HTMLElement>("[data-t3-composer-controls]")!;
          const observe = (window as Window & { observePickerWidth?: typeof observePickerWidth })
            .observePickerWidth!;
          const stop = observe(
            slot,
            { providerId: "claude-code", modelId: "opus", level: "high" },
            isLoading,
          );
          await new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          );
          const x = document.querySelector("[data-t3-permission]")!.getBoundingClientRect().left;
          stop?.();
          return x;
        }, pending);
      };
      const cold = await measure(loading, true);
      expect(await measure(loaded, false)).toBe(cold);
      // A measured name supersedes a wrong estimate on the next load.
      const actual = await measure(modelAndEffort(110), false);
      expect(await measure(loading, true)).toBe(actual);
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

  for (const device of ["desktop", "phone"] as const) {
    for (const width of [320, 390, 1920]) {
      it(`anchors permission through Auto to Full and back at ${width}px on ${device}`, async () => {
        const page = await openPage(device, width);
        // Compact Auto is about 7px wider than Full. On wide rows both names expand.
        const [auto, full] = width === 1920 ? [97, 70] : [29, 22];
        for (const draft of [false, true]) {
          const measure = (pickers: string, permissionWidth: number) =>
            layOut(page, actionRow({ pickers, draft, permissionWidth }));
          const ready = modelAndEffort(110);
          const loading = await measure(ready, auto);
          for (const mode of [full, auto, full]) {
            const loaded = await measure(ready, mode);
            expect(loaded.permission).toBe(loading.permission);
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
