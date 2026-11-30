import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { installDom } from "@bb-plugins/testing";
import { chromium, type Browser } from "playwright";

import { mountThreadHeaderRows, registerThreadHeaderMarker } from "../app/thread-header-rows.ts";

installDom();

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");
// tsconfig types only bun:test, so name the one Bun global this file uses.
const { Transpiler } = (
  globalThis as unknown as {
    Bun: { Transpiler: new (options: { loader: "ts" }) => { transformSync(code: string): string } };
  }
).Bun;
// The content script as a classic page script: types stripped, exports made globals.
const rowsScript = new Transpiler({ loader: "ts" })
  .transformSync(await readFile(new URL("../app/thread-header-rows.ts", import.meta.url), "utf8"))
  .replace(/^export /gm, "");

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

test("tracks invisible contributors and visible rows only while the viewport is compact", () => {
  const empty = "data-monokai-empty-thread-header-rows";
  const targets = new Set<Element>();
  const media = Object.assign(new window.EventTarget(), { matches: false });
  const setCompact = (matches: boolean) => {
    media.matches = matches;
    media.dispatchEvent(new window.Event("change"));
  };
  let observerCount = 0;
  let measure: (target: Element, height: number) => void = () => {};
  const original = Object.getOwnPropertyDescriptor(globalThis, "ResizeObserver");
  const originalMatchMedia = Object.getOwnPropertyDescriptor(window, "matchMedia");
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      expect(query).toBe("(max-width: 767px)");
      return media;
    },
  });
  Object.defineProperty(globalThis, "ResizeObserver", {
    configurable: true,
    value: class {
      constructor(
        callback: (entries: Pick<ResizeObserverEntry, "target" | "borderBoxSize">[]) => void,
      ) {
        observerCount++;
        measure = (target, blockSize) =>
          callback([{ target, borderBoxSize: [{ blockSize, inlineSize: 390 }] }]);
      }
      observe = (target: Element) => targets.add(target);
      unobserve = (target: Element) => targets.delete(target);
      disconnect = () => targets.clear();
    },
  });

  const fixture = document.createElement("div");
  fixture.innerHTML = `
    <section data-split-pane-id="one">
      <header></header>
      <div data-thread-header-rows>
        <div data-bb-plugin="monokai"><span hidden></span></div>
        <div data-bb-plugin="kitchen-sink"><span hidden></span></div>
      </div>
      <div data-thread-window></div>
    </section>
    <section data-split-pane-id="two">
      <header></header>
      <div data-thread-header-rows><div data-bb-plugin="monokai"><span hidden></span></div></div>
      <div data-thread-window></div>
    </section>
    <div data-thread-header-rows></div>`;
  document.body.append(fixture);
  const [first, second] = fixture.querySelectorAll("[data-thread-header-rows]");
  const kitchenSink = first?.querySelector<HTMLSpanElement>("[data-bb-plugin=kitchen-sink] span");
  if (!first || !second || !kitchenSink) throw new Error("Missing test header rows");
  const removeFirst = registerThreadHeaderMarker(
    first.querySelector("[data-bb-plugin=monokai] span"),
  );
  const removeSecond = registerThreadHeaderMarker(second.querySelector("span"));
  const controller = new AbortController();
  try {
    const dispose = mountThreadHeaderRows({ signal: controller.signal });
    expect(observerCount).toBe(0);
    setCompact(true);
    expect(targets).toEqual(new Set([first, second]));
    measure(first, 0);
    expect(first.hasAttribute(empty)).toBe(true);
    kitchenSink.hidden = false;
    measure(first, 32);
    expect(first.hasAttribute(empty)).toBe(false);
    kitchenSink.hidden = true;
    measure(first, 0);

    setCompact(false);
    expect(first.hasAttribute(empty)).toBe(false);
    expect(targets.size).toBe(0);
    setCompact(true);
    expect(observerCount).toBe(2);
    expect(targets).toEqual(new Set([first, second]));
    measure(first, 0);
    measure(second, 0);
    expect(first.hasAttribute(empty)).toBe(true);
    removeFirst?.();
    expect(targets.has(first)).toBe(false);
    expect(first.hasAttribute(empty)).toBe(false);
    controller.abort();
    dispose?.();
    expect(second.hasAttribute(empty)).toBe(false);
    expect(targets.size).toBe(0);
    setCompact(false);
    setCompact(true);
    expect(observerCount).toBe(2);
  } finally {
    controller.abort();
    removeFirst?.();
    removeSecond?.();
    fixture.remove();
    if (originalMatchMedia) Object.defineProperty(window, "matchMedia", originalMatchMedia);
    else Reflect.deleteProperty(window, "matchMedia");
    if (original) Object.defineProperty(globalThis, "ResizeObserver", original);
    else Reflect.deleteProperty(globalThis, "ResizeObserver");
  }
});

test("floats the compact header over the transcript only while every header row is invisible", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    // bb's compact pane: header, the header-row slot with two plugin contributors, the thread.
    await page.setContent(`
      <html class="dark">
        <head><style>
          :root { --bb-app-chrome-row-height: 48px; }
          body { margin: 0; }
          [data-split-pane-id] { display: flex; flex-direction: column; height: 100vh; }
          [data-split-pane-id] > header { position: relative; flex: none; height: 48px; }
          [data-thread-window] { flex: 1; min-height: 0; }
          .thread-scrollbar { height: 100%; overflow: auto; }
          #contribution:not([hidden]) { display: block; height: 32px; }
        </style></head>
        <body>
          <section data-split-pane-id="one">
            <header></header>
            <div data-thread-header-rows>
              <div data-bb-plugin="monokai"><span id="marker" hidden></span></div>
              <div data-bb-plugin="kitchen-sink"><span id="contribution" hidden></span></div>
            </div>
            <div data-thread-window>
              <div class="thread-scrollbar"><div><div aria-hidden="true"></div><div id="transcript"></div></div></div>
            </div>
          </section>
        </body>
      </html>`);
    await page.addStyleTag({ content: themeCss });
    await page.addScriptTag({ content: rowsScript });
    await page.evaluate(() => {
      const scope = globalThis as unknown as {
        registerThreadHeaderMarker(marker: Element | null): void;
        mountThreadHeaderRows(context: { signal: AbortSignal }): void;
      };
      scope.registerThreadHeaderMarker(document.querySelector("#marker"));
      scope.mountThreadHeaderRows({ signal: new AbortController().signal });
    });

    const layout = (contributionHidden: boolean) =>
      page.evaluate(async (hidden) => {
        document.querySelector<HTMLElement>("#contribution")!.hidden = hidden;
        // The ResizeObserver reports after layout; give it two frames to set the marker.
        for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame);
        const rows = document.querySelector("[data-thread-header-rows]")!;
        const scroller = document.querySelector(".thread-scrollbar")!;
        return {
          empty: rows.hasAttribute("data-monokai-empty-thread-header-rows"),
          rowsHeight: rows.getBoundingClientRect().height,
          threadTop: document.querySelector("[data-thread-window]")!.getBoundingClientRect().top,
          scrollPaddingTop: getComputedStyle(scroller).scrollPaddingTop,
          transcriptTop: document.querySelector("#transcript")!.getBoundingClientRect().top,
        };
      }, contributionHidden);

    // Both contributors hidden: the thread slides under the header and its
    // content clears the header row instead.
    const floating = {
      empty: true,
      rowsHeight: 0,
      threadTop: 0,
      scrollPaddingTop: "64px",
      transcriptTop: 48,
    };
    expect(await layout(true)).toEqual(floating);
    // A visible row keeps bb's stacked layout: header, row, then the thread.
    expect(await layout(false)).toEqual({
      empty: false,
      rowsHeight: 32,
      threadTop: 80,
      scrollPaddingTop: "auto",
      transcriptTop: 80,
    });
    expect(await layout(true)).toEqual(floating);
  } finally {
    await page.close();
  }
});
