import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser, type Page } from "playwright-core";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

// Headless Chromium hides scrollbars by default; this single launch draws classic ones when content overflows.
let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    ignoreDefaultArgs: ["--hide-scrollbars"],
    args: ["--disable-features=OverlayScrollbar"],
  });
});
afterAll(async () => {
  await browser?.close();
});

// bb's compact thread pane: the header, then (once a plugin registers a header
// row) the slot container with each contributor under a `display: contents`
// root, then the thread window. Core's classes are restated as plain CSS.
const PANE = `
  <html class="dark">
    <head><meta name="viewport" content="width=device-width, initial-scale=1"><style>
      :root { --bb-app-chrome-row-height: 48px; --background: #111; }
      body { margin: 0; }
      [data-split-pane-id] { display: flex; flex-direction: column; height: 100vh; }
      [data-split-pane-id] > header { position: relative; flex: none; height: 48px; }
      [data-thread-header-rows] { display: flex; flex-direction: column; flex-shrink: 0; width: 100%; }
      [data-bb-plugin-root] { display: contents; }
      [data-thread-window] { flex: 1; min-height: 0; }
      .thread-scrollbar { height: 100%; overflow: auto; }
      #transcript p { height: 120px; margin: 0; }
      .row { height: 32px; }
    </style></head>
    <body>
      <section data-split-pane-id="pane-1">
        <header></header>
        <div data-thread-window>
          <div class="thread-scrollbar"><div><div aria-hidden="true"></div><div id="transcript"><p>first message</p><p></p></div></div></div>
        </div>
      </section>
    </body>
  </html>`;

// bb hides the thread's scrollbar under this query; the theme floats the thread only there.
const TOUCH = "(hover: none) and (pointer: coarse)";

type Pointer = "touch" | "mouse";

async function openPane(pointer: Pointer, { width = 390, css = "" } = {}): Promise<Page> {
  const context = await browser.newContext({
    viewport: { width, height: 844 },
    ...(pointer === "touch" ? { hasTouch: true, isMobile: true } : {}),
  });
  const page = await context.newPage();
  await page.setContent(PANE);
  await page.addStyleTag({ content: themeCss + css });
  expect(await page.evaluate((query) => matchMedia(query).matches, TOUCH)).toBe(
    pointer === "touch",
  );
  // Count only shifts after the themed pane has painted: applying the theme moves the thread once.
  await page.evaluate(async () => {
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    const log: number[] = [];
    (globalThis as unknown as { shifts: number[] }).shifts = log;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries())
        log.push((entry as unknown as { value: number }).value);
    }).observe({ type: "layout-shift" });
  });
  return page;
}

/** Inserts or replaces bb's header-row container, then reports the layout two frames later. */
function setRows(page: Page, rows: string | null) {
  return page.evaluate(async (html) => {
    document.querySelector("[data-thread-header-rows]")?.remove();
    if (html !== null) {
      const container = document.createElement("div");
      container.setAttribute("data-thread-header-rows", "");
      container.innerHTML = html;
      document.querySelector("[data-split-pane-id] > header")!.after(container);
    }
    for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
    const rect = (selector: string) => document.querySelector(selector)?.getBoundingClientRect();
    const row = rect(".row");
    return {
      rowsHeight: rect("[data-thread-header-rows]")?.height ?? null,
      rowTop: row?.top ?? null,
      // A tap on the row lands on the row, not on the thread under it.
      rowHit: row ? document.elementFromPoint(20, row.top + row.height / 2)?.className : null,
      threadTop: rect("[data-thread-window]")!.top,
      transcriptTop: rect("#transcript")!.top,
      scrollPaddingTop: getComputedStyle(document.querySelector(".thread-scrollbar")!)
        .scrollPaddingTop,
      shifts: (globalThis as unknown as { shifts: number[] }).shifts.length,
    };
  }, rows);
}

// Invisible contributors: Monokai's hidden marker, kitchen-sink's hidden probe,
// and a row that renders nothing on a phone.
const INVISIBLE = `
  <div data-bb-plugin-root data-bb-plugin="kitchen-sink"></div>
  <div data-bb-plugin-root data-bb-plugin="kitchen-sink"><span hidden></span></div>
  <div data-bb-plugin-root data-bb-plugin="monokai"><span hidden></span></div>`;

const VISIBLE = `${INVISIBLE}<div data-bb-plugin-root data-bb-plugin="captain"><div class="row"></div></div>`;

test("on touch, a visible row sits under the header, takes taps, and the stream starts below it", async () => {
  const page = await openPane("touch");
  try {
    expect(await setRows(page, VISIBLE)).toMatchObject({
      rowsHeight: 32,
      rowTop: 48,
      rowHit: "row",
      threadTop: 32,
      // The thread's header clearance lies under the row, so the first message
      // starts at the row's bottom edge.
      transcriptTop: 80,
      scrollPaddingTop: "64px",
    });
  } finally {
    await page.context().close();
  }
});
