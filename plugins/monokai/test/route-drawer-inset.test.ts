import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
const INSET = 34;
const HEIGHT = 844;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/** A phone page with the home indicator's safe area, as iOS reports it. */
async function phonePage(): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 390, height: HEIGHT } });
  const cdp = (await page.context().newCDPSession(page)) as unknown as {
    send(method: string, params: unknown): Promise<unknown>;
  };
  await cdp.send("Emulation.setSafeAreaInsetsOverride", {
    insets: { top: 0, right: 0, bottom: INSET, left: 0 },
  });
  return page;
}

/**
 * bb's phone drawer: the panel pads its end by the safe area, and a route body
 * holds a scrolling `[data-sidebar="content"]` column. `selfScrolling` is a
 * plugin sidebar that fills the column and scrolls its own list, padding its
 * end by `--sidebar-list-bottom-inset` (Source Control's drawer); otherwise
 * the rows sit in bb's column, as in Settings.
 */
function drawer(route: string, selfScrolling: boolean): string {
  const rows = Array.from({ length: 40 }, () => '<div class="row"></div>').join("");
  const list = selfScrolling ? `<div id="own-scroll">${rows}</div>` : rows;
  return `
    <html class="dark">
      <head><style>
        body { margin: 0; }
        [data-sidebar="panel"] { box-sizing: border-box; display: flex; flex-direction: column; height: 100vh; padding-bottom: env(safe-area-inset-bottom); }
        [data-testid="nav-rail-sidebar-body"], [data-testid="${route}"] { display: flex; flex: 1; flex-direction: column; min-height: 0; }
        [data-sidebar="content"] { display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; }
        #own-scroll { flex: 1; min-height: 0; overflow-y: auto; padding-bottom: var(--sidebar-list-bottom-inset, 0px); }
        .row { flex: none; height: 40px; }
      </style></head>
      <body>
        <div data-sidebar="panel">
          <div data-testid="nav-rail-sidebar-body">
            <div data-testid="${route}"><div data-sidebar="content">${list}</div></div>
          </div>
        </div>
      </body>
    </html>`;
}

/** Scrolls the list to its end and reads where its last row ends. */
async function lastRow(route: string, selfScrolling: boolean) {
  const page = await phonePage();
  try {
    await page.setContent(drawer(route, selfScrolling));
    await page.addStyleTag({ content: themeCss });
    return await page.evaluate(() => {
      const column = document.querySelector<HTMLElement>('[data-sidebar="content"]')!;
      const scroller = document.querySelector<HTMLElement>("#own-scroll") ?? column;
      scroller.scrollTop = scroller.scrollHeight;
      const rows = document.querySelectorAll(".row");
      return {
        columnBottom: column.getBoundingClientRect().bottom,
        lastRowBottom: rows[rows.length - 1]!.getBoundingClientRect().bottom,
      };
    });
  } finally {
    await page.close();
  }
}

test("a route list in bb's column runs under the home indicator and its last row clears it", async () => {
  expect(await lastRow("settings-sidebar-body", false)).toEqual({
    columnBottom: HEIGHT,
    lastRowBottom: HEIGHT - INSET,
  });
});

test("a plugin sidebar that scrolls its own list reserves the home indicator once", async () => {
  // The column's padding already ends the list's viewport above the strip, so
  // the list's own end padding must not add the inset again.
  expect(await lastRow("plugin-sidebar-body", true)).toEqual({
    columnBottom: HEIGHT,
    lastRowBottom: HEIGHT - INSET,
  });
});
