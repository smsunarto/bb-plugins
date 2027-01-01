import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";
import { SIDE_CHAT_CSS } from "../app/side-chat.ts";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
const INSET = 34;
const PHONE = { width: 390, height: 844 };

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
    .chat-prompt-box { padding-bottom: 0.5rem; }
    [data-surface-tone="sidebar"] {
      --surface-raised-solid: color-mix(in oklab, var(--ink) 2.5%, var(--sidebar));
      --surface-recessed-solid: color-mix(in oklab, var(--ink) 6%, var(--sidebar));
      --surface-recessed-soft-solid: color-mix(in oklch, var(--ink) 4.2%, var(--sidebar));
    }
  }
  @layer utilities {
    * { box-sizing: border-box; }
    html, body { height: 100%; margin: 0; }
    [data-testid="app-layout-root"] { display: flex; width: 100%; height: 100%; overflow: clip; }
    [data-sidebar="inset"] { position: relative; z-index: 30; display: flex; flex: 1; flex-direction: column; min-width: 0; background: var(--background); }
    [data-sidebar="inset"][data-panel-shelf="full"] { translate: -100%; }
    [data-app-content-shell] {
      --bb-content-bottom-inset: var(--bb-safe-area-bottom, env(safe-area-inset-bottom));
      display: flex; flex-direction: column; height: 100%; padding-top: env(safe-area-inset-top); padding-bottom: var(--bb-content-bottom-inset);
    }
    [data-testid="secondary-panel-shelf"] {
      position: fixed; inset-block: 0; right: 0; display: flex; flex-direction: column; width: 100%; background: var(--sidebar);
      padding-top: env(safe-area-inset-top); padding-bottom: var(--bb-safe-area-bottom, env(safe-area-inset-bottom));
    }
    .fill { display: flex; flex-direction: column; flex: 1; min-height: 0; }
    .sidebar { background: var(--sidebar); }
    .tabs { height: 48px; background: var(--sidebar); }
    .ground { background: var(--background); }
    .body { flex: 1; }
    .footer { position: relative; }
    .fade { position: absolute; inset-inline: 0; height: 24px; top: -24px; }
    .main-pad { padding-inline: 16px; padding-bottom: max(0px, 1rem - var(--bb-content-bottom-inset, 0px)); }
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
const footer = (id: string, ground: "ground" | "sidebar") =>
  `<div data-scroll-footer><div class="footer ${ground}" id="${id}-footer"><div class="fade" data-overflow-fade="above"></div><div class="panel-pad">${composer(id)}</div></div></div>`;

/** Each chat the phone right panel can show, as bb and the plugins lay it out. */
const CHATS = {
  "an opened thread": `<div class="fill ground" data-bb-plugin="scott-advisor"><div data-thread-window data-surface-tone="background" class="fill"><div class="body ground" id="side-body"></div>${footer("side", "ground")}</div></div>`,
  "bb's Side chat": `<div class="fill" data-bb-plugin="side-chat"><div data-thread-window data-surface-tone="sidebar" class="fill"><div class="body sidebar" id="side-body"></div>${footer("side", "sidebar")}</div></div>`,
  "a new Kitchen Sink side chat": `<div class="fill ground" data-testid="side-chats-tab" id="side-body"><div class="body"></div><div class="panel-pad" data-ks-side-chat-composer>${composer("side")}</div></div>`,
};

async function open(
  content: string,
  { dark = true, mark = true, phone = PHONE } = {},
): Promise<Page> {
  const page = await browser.newPage({ viewport: phone });
  const cdp = (await page.context().newCDPSession(page)) as unknown as {
    send(method: string, params: unknown): Promise<unknown>;
  };
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 62, right: 0, bottom: INSET, left: 0 },
  });
  await page.setContent(`<html class="${dark ? "dark" : ""}"><head><style>${HOST_CSS}</style></head><body>
    <div data-testid="app-layout-root">
      <main data-sidebar="inset" data-panel-shelf="full" data-monokai-panel-depth><div data-app-content-shell>
        <div class="body"></div><div class="footer"><div class="main-pad chat-prompt-box">${composer("main")}</div></div>
      </div></main>
    </div>
    <div data-testid="secondary-panel-shelf" data-state="full" style="z-index: 45" ${mark ? "data-monokai-panel-chat" : ""}>
      <aside class="fill sidebar" data-surface-tone="sidebar"><div class="tabs" id="tabs"></div><div class="fill sidebar">${content}</div></aside>
    </div></body></html>`);
  await page.addStyleTag({ content: themeCss + SIDE_CHAT_CSS });
  return page;
}

const PAGE = '[data-sidebar="inset"]';
const PANEL = '[data-testid="secondary-panel-shelf"]';

/** A composer's space to the screen's bottom edge, and to the sides of the page or panel it is in. */
const gaps = (page: Page, id: string) =>
  page.locator(`#${id}`).evaluate((node, holders) => {
    const box = node.getBoundingClientRect();
    const holder = node.closest(holders)!.getBoundingClientRect();
    return {
      bottom: Math.round(innerHeight - box.bottom),
      left: Math.round(box.left - holder.left),
      right: Math.round(holder.right - box.right),
    };
  }, `${PAGE}, ${PANEL}`);
const fill = (page: Page, selector: string) =>
  page.locator(selector).evaluate((node) => getComputedStyle(node).backgroundColor);

/** The colors on screen at some points. */
async function pixels(page: Page, points: [x: number, y: number][]): Promise<number[][]> {
  const src = `data:image/png;base64,${(await page.screenshot()).toString("base64")}`;
  return page.evaluate(
    async ([src, points]) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("2d")!;
      canvas.width = image.width;
      canvas.height = image.height;
      context.drawImage(image, 0, 0);
      return points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data].slice(0, 3));
    },
    [src, points] as const,
  );
}

// workaround:monokai/panel-chat begin
describe("a chat in the phone right panel", () => {
  test.each([
    ["an opened thread", CHATS["an opened thread"], true],
    ["bb's Side chat", CHATS["bb's Side chat"], true],
    ["a new Kitchen Sink side chat", CHATS["a new Kitchen Sink side chat"], true],
    ["an opened thread (Light)", CHATS["an opened thread"], false],
  ] as const)("%s matches the main chat", async (name, content, dark) => {
    const page = await open(content, { dark });
    const keyboard = (open: boolean) =>
      page.evaluate((open) => {
        if (open) document.body.style.setProperty("--bb-safe-area-bottom", "0px");
        else document.body.style.removeProperty("--bb-safe-area-bottom");
      }, open);
    try {
      // The composer stands where the main chat's does, with the keyboard closed and open.
      for (const [open, bottom] of [
        [false, INSET + 8],
        [true, 8],
      ] as const) {
        await keyboard(open);
        expect(await gaps(page, "side")).toEqual({ bottom, left: 16, right: 16 });
        expect(await gaps(page, "main")).toEqual({ bottom, left: 16, right: 16 });
        if (name === "an opened thread") {
          expect(
            await page.locator(PANEL).evaluate((node) => getComputedStyle(node).paddingBottom),
          ).toBe(open ? "0px" : `${INSET}px`);
        }
      }

      // One ground, and the page's own card fills above the composer.
      const ground = await fill(page, PAGE);
      const parts = [PANEL, "aside", "#tabs", "#side-body"];
      // Kitchen Sink's new-chat composer has no footer of its own.
      if ((await page.locator("#side-footer").count()) > 0) parts.push("#side-footer");
      for (const part of parts) expect(await fill(page, part)).toBe(ground);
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
    expect((await gaps(page, "side")).bottom).toBe(INSET + 16);
  } finally {
    await page.close();
  }
});
// workaround:monokai/panel-chat end

test("in Dark a chat's ground runs under the page's rounded corners, and only there", async () => {
  const page = await open(CHATS["an opened thread"], { phone: PHONE });
  try {
    await page.locator(PAGE).evaluate((node) => {
      node.style.background = "rgb(200, 0, 0)";
    });
    // The page keeps 14vw of the screen; its rounded corners end there.
    const edge = Math.floor(PHONE.width * 0.14) - 2;
    const bottom = PHONE.height - 2;
    expect(
      await pixels(page, [
        [edge, 1],
        [edge, bottom],
        [edge, PHONE.height / 2],
      ]),
    ).toEqual([
      [18, 18, 19],
      [18, 18, 19],
      [200, 0, 0],
    ]);
  } finally {
    await page.close();
  }
});

test("another tab keeps the sidebar color and runs under the home indicator", async () => {
  const page = await open('<div class="fill" id="tab"></div>', { mark: false });
  try {
    expect((await gaps(page, "tab")).bottom).toBe(0);
    expect(await fill(page, "#tabs")).toBe("rgb(9, 9, 10)");
    expect(await fill(page, PAGE)).toBe("rgb(18, 18, 19)");
    expect(await pixels(page, [[Math.floor(PHONE.width * 0.14) - 2, 1]])).toEqual([[9, 9, 10]]);
  } finally {
    await page.close();
  }
});

async function drawerLastRow(route: string, selfScrolling: boolean) {
  const rows = Array.from({ length: 40 }, () => '<div class="row"></div>').join("");
  const list = selfScrolling ? `<div id="own-scroll">${rows}</div>` : rows;
  const page = await browser.newPage({ viewport: PHONE });
  try {
    const cdp = (await page.context().newCDPSession(page)) as unknown as {
      send(method: string, params: unknown): Promise<unknown>;
    };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", {
      insets: { top: 0, right: 0, bottom: INSET, left: 0 },
    });
    await page.setContent(`<html class="dark"><head><style>
      body { margin: 0; }
      [data-sidebar="panel"] { box-sizing: border-box; display: flex; flex-direction: column; height: 100vh; padding-bottom: env(safe-area-inset-bottom); }
      [data-testid="nav-rail-sidebar-body"], [data-testid="${route}"] { display: flex; flex: 1; flex-direction: column; min-height: 0; }
      [data-sidebar="content"] { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; }
      #own-scroll { flex: 1; min-height: 0; overflow-y: auto; padding-bottom: var(--sidebar-list-bottom-inset, 0px); }
      .row { flex: none; height: 40px; }
    </style></head><body><div data-sidebar="panel"><div data-testid="nav-rail-sidebar-body">
      <div data-testid="${route}"><div data-sidebar="content">${list}</div></div>
    </div></div></body></html>`);
    await page.addStyleTag({ content: themeCss });
    return await page.evaluate(() => {
      const column = document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
      const scroller = document.querySelector<HTMLElement>("#own-scroll") ?? column;
      scroller.scrollTop = scroller.scrollHeight;
      const all = document.querySelectorAll(".row");
      return {
        columnBottom: column.getBoundingClientRect().bottom,
        lastRowBottom: all[all.length - 1]!.getBoundingClientRect().bottom,
      };
    });
  } finally {
    await page.close();
  }
}

test("a route list in bb's column runs under the home indicator and its last row clears it", async () => {
  expect(await drawerLastRow("settings-sidebar-body", false)).toEqual({
    columnBottom: PHONE.height,
    lastRowBottom: PHONE.height - INSET,
  });
});

test("a plugin sidebar that scrolls its own list reserves the home indicator once", async () => {
  expect(await drawerLastRow("plugin-sidebar-body", true)).toEqual({
    columnBottom: PHONE.height,
    lastRowBottom: PHONE.height - INSET,
  });
});
