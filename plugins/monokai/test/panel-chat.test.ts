import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright";
import { SIDE_CHAT_CSS } from "../app/side-chat.ts";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
const INSET = 34;
const WIDTH = 440;
const HEIGHT = 956;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/** bb 0.52's own rules for the parts below, in its layers, so the theme meets them as it does in bb. */
const HOST_CSS = `
  @layer base, utilities;
  @layer base {
    :root {
      --canvas: rgb(250, 250, 250); --ink: rgb(20, 20, 20);
      --background: rgb(255, 255, 255); --sidebar: rgb(240, 240, 240);
      --surface-raised-solid: color-mix(in oklab, var(--ink) 2.5%, var(--canvas));
      --surface-recessed-solid: color-mix(in oklab, var(--ink) 6%, var(--canvas));
      --surface-recessed-soft-solid: color-mix(in oklch, var(--ink) 4.2%, var(--canvas));
    }
    [data-surface-tone="sidebar"] {
      --surface-raised-solid: color-mix(in oklab, var(--ink) 2.5%, var(--sidebar));
      --surface-recessed-solid: color-mix(in oklab, var(--ink) 6%, var(--sidebar));
      --surface-recessed-soft-solid: color-mix(in oklch, var(--ink) 4.2%, var(--sidebar));
    }
  }
  @layer utilities {
    * { box-sizing: border-box; }
    body { margin: 0; }
    .page, .panel { position: fixed; inset: 0; display: flex; flex-direction: column; }
    .page { padding-bottom: var(--bb-safe-area-bottom, env(safe-area-inset-bottom)); background: var(--background); }
    .panel { left: auto; width: 100%; background: var(--sidebar); padding-top: env(safe-area-inset-top); padding-bottom: var(--bb-safe-area-bottom, env(safe-area-inset-bottom)); }
    .fill { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .sidebar { background: var(--sidebar); }
    .tabs { height: 48px; background: var(--sidebar); }
    .ground { background: var(--background); }
    .body { flex: 1; }
    .footer { position: relative; }
    .fade { position: absolute; inset-inline: 0; height: 24px; top: -24px; }
    .main-pad { padding-inline: 16px; }
    .panel-pad { padding: 8px 16px 16px; }
    [data-testid="side-chats-loading"] { padding-bottom: 24px; }
    .card { height: 32px; background: var(--surface-raised-solid); }
    .recessed { background: var(--surface-recessed-solid); }
    .recessed-soft { background: var(--surface-recessed-soft-solid); }
    .composer { height: 100px; }
  }
`;

const composer = (id: string) =>
  `<div data-promptbox-shell><section class="card" id="${id}-card"></section><i class="recessed" id="${id}-recessed"></i><i class="recessed-soft" id="${id}-recessed-soft"></i><div class="composer" id="${id}"></div></div>`;
const footer = (id: string) =>
  `<div data-scroll-footer><div class="footer"><div class="fade" data-overflow-fade="above"></div><div class="panel-pad">${composer(id)}</div></div></div>`;

/** Each chat the phone right panel can show, as bb and the plugins lay it out. */
const CHATS = {
  "an opened thread": `<div class="fill ground" data-bb-plugin="scott-advisor"><div data-thread-window data-surface-tone="background" class="fill"><div class="body ground"></div>${footer("side")}</div></div>`,
  "bb's Side chat": `<div class="fill" data-bb-plugin="side-chat"><div data-thread-window data-surface-tone="sidebar" class="fill"><div class="body sidebar"></div>${footer("side")}</div></div>`,
  "a new Kitchen Sink side chat": `<div class="fill ground" data-testid="side-chats-tab"><div class="body"></div><div class="panel-pad" data-ks-side-chat-composer>${composer("side")}</div></div>`,
};

async function open(content: string, { dark = true, mark = true } = {}): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT } });
  const cdp = (await page.context().newCDPSession(page)) as unknown as {
    send(method: string, params: unknown): Promise<unknown>;
  };
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 62, right: 0, bottom: INSET, left: 0 },
  });
  await page.setContent(`<html class="${dark ? "dark" : ""}"><head><style>${HOST_CSS}</style></head><body>
    <div class="page"><div class="body"></div><div class="footer"><div class="main-pad chat-prompt-box">${composer("main")}</div></div></div>
    <div class="panel" data-testid="secondary-panel-shelf" data-state="full" ${mark ? "data-monokai-panel-chat" : ""}>
      <aside class="fill sidebar" data-surface-tone="sidebar"><div class="tabs" id="tabs"></div><div class="fill sidebar">${content}</div></aside>
    </div></body></html>`);
  await page.addStyleTag({ content: themeCss + SIDE_CHAT_CSS });
  return page;
}

const gap = (page: Page, id: string) =>
  page.locator(`#${id}`).evaluate((node) => {
    const box = node.getBoundingClientRect();
    return Math.round(innerHeight - box.bottom);
  });
const fill = (page: Page, selector: string) =>
  page.locator(selector).evaluate((node) => getComputedStyle(node).backgroundColor);

for (const dark of [true, false])
  describe(`a chat in the phone right panel, ${dark ? "Dark" : "Light"}`, () => {
    test.each(Object.entries(CHATS))("%s matches the main chat", async (_name, content) => {
      const page = await open(content, { dark });
      try {
        // The composer stands where the main chat's does, with the keyboard closed and open.
        expect(await gap(page, "side")).toBe(INSET + 8);
        expect(await gap(page, "side")).toBe(await gap(page, "main"));
        await page.evaluate(() => document.body.style.setProperty("--bb-safe-area-bottom", "0px"));
        expect(await gap(page, "side")).toBe(8);
        expect(await gap(page, "side")).toBe(await gap(page, "main"));

        // One ground, and the page's own card fill above the composer.
        const ground = await fill(page, ".page");
        for (const part of ["[data-testid=secondary-panel-shelf]", "aside", "#tabs"])
          expect(await fill(page, part)).toBe(ground);
        for (const part of ["card", "recessed", "recessed-soft"])
          expect(await fill(page, `#side-${part}`)).toBe(await fill(page, `#main-${part}`));
      } finally {
        await page.close();
      }
    });
  });

test("the placeholder of a loading Kitchen Sink side chat stands where its composer will", async () => {
  // Kitchen Sink pads it 0.5rem more than the composer's frame.
  const page = await open(
    '<div class="fill ground" data-testid="side-chats-tab"><div class="body"></div><div class="panel-pad" data-testid="side-chats-loading"><div class="composer" id="side"></div></div></div>',
  );
  try {
    expect(await gap(page, "side")).toBe(INSET + 16);
  } finally {
    await page.close();
  }
});

test("in Dark the chat's ground runs under the page's rounded corners", async () => {
  const page = await open(CHATS["an opened thread"]);
  try {
    // The panel starts at 14vw. Slide the page off, so its strip shows what its corners open onto.
    await page.evaluate(() => {
      document.body.style.background = "var(--sidebar)";
      document.querySelector<HTMLElement>(".page")!.style.translate = "-100vw";
    });
    const shot = `data:image/png;base64,${(await page.screenshot()).toString("base64")}`;
    const pixel = await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      canvas.width = image.width;
      canvas.height = image.height;
      context.drawImage(image, 0, 0);
      return [...context.getImageData(30, 4, 1, 1).data].slice(0, 3);
    }, shot);
    expect(pixel).toEqual([18, 18, 19]);
  } finally {
    await page.close();
  }
});

test("another tab keeps the sidebar color and runs under the home indicator", async () => {
  const page = await open('<div class="fill" id="tab"></div>', { mark: false });
  try {
    expect(await gap(page, "tab")).toBe(0);
    expect(await fill(page, "#tabs")).toBe("rgb(9, 9, 10)");
    expect(await fill(page, ".page")).toBe("rgb(18, 18, 19)");
    expect(
      await page
        .getByTestId("secondary-panel-shelf")
        .evaluate((node) => getComputedStyle(node).boxShadow),
    ).toBe("none");
  } finally {
    await page.close();
  }
});
