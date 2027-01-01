/**
 * app.css against bb's markup on 0.51 and 0.52, laid out in Chromium.
 *
 * - Footer machine label: bb 0.51 draws `<Icon name="Laptop">` (MachineLabel.tsx:45 at
 *   desktop-v0.51.0); bb 0.52 draws the host's own icon, an svg with `data-machine-kind`
 *   (MachineLabel.tsx:46 and shared-ui machine-icon.tsx:128 at desktop-v0.52.0). Both get
 *   the 28px pill.
 * - Editor min-height: when bb caps the composer pane through
 *   `--composer-editor-available-height` (bb 0.52 does it above an open keyboard,
 *   3d75511af0), the editor's lines yield to the cap down to one; unset, nothing changes.
 */
import { readFileSync } from "node:fs";
import { chromium, type Browser, type BrowserContextOptions } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const APP_CSS = readFileSync(new URL("../../../app.css", import.meta.url), "utf8");

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
});

async function measure<T>(
  device: BrowserContextOptions,
  body: string,
  read: () => T,
): Promise<{ coarse: boolean; result: T }> {
  const ctx = await browser.newContext(device);
  try {
    const page = await ctx.newPage();
    await page.setContent(
      `<!doctype html><html class="dark"><head><meta name="viewport" content="width=device-width"><style>${APP_CSS}</style></head><body>${body}</body></html>`,
    );
    const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
    return { coarse, result: await page.evaluate(read) };
  } finally {
    await ctx.close();
  }
}

const PHONE: BrowserContextOptions = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const TABLET: BrowserContextOptions = {
  viewport: { width: 820, height: 1180 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP: BrowserContextOptions = { viewport: { width: 1280, height: 900 } };

describe("pasted thread mentions", () => {
  const body = `<div data-t3-composer style="line-height:20px">
    <span id="above">Above</span><br>
    <span data-prompt-mention role="button" style="display:inline-flex; height:20px; border:1px solid">@a</span><br>
    <span id="below">Below</span>
  </div>`;
  it.each([
    ["phone", PHONE, true],
    ["narrow window", { viewport: PHONE.viewport }, true],
    ["touch tablet", TABLET, true],
    ["desktop", DESKTOP, false],
  ] as const)("keeps taps clear of adjacent lines on a %s", async (_, device, enlarged) => {
    const { result } = await measure(device, body, () => {
      const pill = document.querySelector("[data-prompt-mention]")!;
      const box = pill.getBoundingClientRect();
      const hit = (y: number) => document.elementFromPoint(box.left + 4, y) === pill;
      return {
        height: box.height,
        wideEnough: box.width >= 44,
        top: hit(box.top - 10),
        bottom: hit(box.bottom + 10),
        above: hit(document.getElementById("above")!.getBoundingClientRect().bottom - 1),
        below: hit(document.getElementById("below")!.getBoundingClientRect().top + 1),
      };
    });
    expect(result).toEqual({
      height: 22,
      wideEnough: enlarged,
      top: enlarged,
      bottom: enlarged,
      above: false,
      below: false,
    });
  });
});

describe("the footer machine label pill", () => {
  const footer = (icon: string) => `
    <div data-follow-up-composer="" data-t3-composer-host="">
      <div data-follow-up-composer-footer="">
        <div><span data-label="">${icon}<span>dev-pc</span></span></div>
      </div>
    </div>`;
  const pill = () => {
    const style = getComputedStyle(document.querySelector("[data-label]")!);
    return { height: style.height, radius: style.borderRadius, padding: style.padding };
  };

  it.each([
    ["bb 0.51 Laptop icon", '<svg data-icon="Laptop"></svg>'],
    [
      "bb 0.52 machine icon",
      '<svg data-icon="machine:desktop:linux" data-icon-root="" data-machine-kind="desktop" data-machine-os="linux"></svg>',
    ],
  ])("styles the label beside the %s", async (_name, icon) => {
    const { result } = await measure(DESKTOP, footer(icon), pill);
    expect(result).toEqual({ height: "28px", radius: "9999px", padding: "0px 8px" });
  });

  it("leaves a label with another icon alone", async () => {
    const { result } = await measure(DESKTOP, footer('<svg data-icon="GitBranch"></svg>'), pill);
    expect(result.height).not.toBe("28px");
  });
});

describe("the new-thread rows on a phone", () => {
  // bb 0.52.1 puts this button where the branch picker goes when the machine has no checkout
  // (NewThreadComposer.tsx:2243 at desktop-v0.52.1). It opens a dialog, so it has no data-state.
  const footer = `
    <div data-app-composer="" data-t3-composer-host="">
      <div data-new-thread-footer="">
        <div>
          <button aria-label="Machine" data-state="closed">Dev Mac</button>
          <button aria-label="No checkout · Set up on Dev Mac">No checkout · Set up</button>
        </div>
      </div>
    </div>`;

  it("sizes No checkout · Set up like the row above it, with no picker chevron", async () => {
    const { result } = await measure(PHONE, footer, () =>
      [...document.querySelectorAll("button")].map((button) => {
        const { height, paddingLeft, fontSize, color, borderRadius } = getComputedStyle(button);
        const chevron = getComputedStyle(button, "::after").content;
        return { look: { height, paddingLeft, fontSize, color, borderRadius }, chevron };
      }),
    );
    const [machine, setUp] = result;
    expect(machine!.look).toMatchObject({ height: "44px", paddingLeft: "16px" });
    expect(setUp!.look).toEqual(machine!.look);
    expect([machine!.chevron, setUp!.chevron]).toEqual(['""', "none"]);
  });
});

describe("the editor's min-height under bb's composer pane cap", () => {
  const composer = (cap: string | null) => `
    <div data-follow-up-composer="">
      <form data-t3-composer="" data-promptbox=""${
        cap === null ? "" : ` style="--composer-editor-available-height: ${cap}"`
      }>
        <div data-promptbox-input-region="">
          <div data-promptbox-editor-scroll="">
            <div data-promptbox-editor-content=""><div class="ProseMirror"></div></div>
          </div>
        </div>
      </form>
    </div>`;
  const heights = () => {
    const min = (selector: string) => getComputedStyle(document.querySelector(selector)!).minHeight;
    return {
      editor: min("[data-promptbox-editor-scroll]"),
      prose: min(".ProseMirror"),
    };
  };

  it.each([
    // [cap, editor, ProseMirror]: two 24px lines + 8px uncapped; one line at the floor.
    [null, "56px", "48px"],
    ["400px", "56px", "48px"],
    ["40px", "40px", "32px"],
    ["10px", "32px", "24px"],
  ])("on a phone with cap %s: editor %s, text %s", async (cap, editor, prose) => {
    const { coarse, result } = await measure(PHONE, composer(cap), heights);
    expect(coarse).toBe(true);
    expect(result).toEqual({ editor, prose });
  });

  it.each([
    [null, "32px"],
    ["10px", "32px"],
  ])("keeps one line on a tablet with cap %s", async (cap, editor) => {
    const { coarse, result } = await measure(TABLET, composer(cap), heights);
    expect(coarse).toBe(true);
    expect(result.editor).toBe(editor);
  });

  it.each([null, "10px"])("leaves the desktop editor at 48px with cap %s", async (cap) => {
    const { coarse, result } = await measure(DESKTOP, composer(cap), heights);
    expect(coarse).toBe(false);
    expect(result.editor).toBe("48px");
  });

  it.each([null, "10px"])("sizes a side chat's new composer alike with cap %s", async (cap) => {
    const sideChat = composer(cap).replace(
      "data-follow-up-composer",
      "data-app-composer data-t3-side-chat",
    );
    for (const device of [PHONE, TABLET, DESKTOP]) {
      const thread = await measure(device, composer(cap), heights);
      expect((await measure(device, sideChat, heights)).result).toEqual(thread.result);
    }
    expect((await measure(TABLET, sideChat, heights)).result.editor).toBe("32px");
  });

  it("caps a tall draft in a side chat's new composer as the thread composer does", async () => {
    const maxHeight = () =>
      getComputedStyle(document.querySelector("[data-promptbox-editor-scroll]")!).maxHeight;
    const thread = await measure(DESKTOP, composer("300px"), maxHeight);
    const sideChat = await measure(
      DESKTOP,
      composer("300px").replace("data-follow-up-composer", "data-app-composer data-t3-side-chat"),
      maxHeight,
    );
    expect(thread.result).toContain("300px");
    expect(sideChat.result).toBe(thread.result);
  });
});
