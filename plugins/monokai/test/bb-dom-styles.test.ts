import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { installDom } from "@bb-plugins/testing";
import { chromium, type Browser, type Page } from "playwright-core";
import { mountBbDomStyles } from "../app/bb-dom-styles.ts";
import { FRAME_BORDER_CSS } from "../app/frame-border.ts";
import { NEW_TAB_LAUNCHER_CSS } from "../app/new-tab-launcher.ts";
import { SEARCH_FIELDS_CSS } from "../app/search-fields.ts";
import { SIDE_CHAT_CSS } from "../app/side-chat.ts";

installDom();

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

test("mounts one marked stylesheet, hides framed edges, and restores host styles on disposal", () => {
  const hostCss = document.createElement("style");
  hostCss.textContent = `
    [data-sidebar="inset"] {
      padding-inline: 1px;
      padding-bottom: 1px;
    }
    [data-sidebar="inset-edge"] {
      display: block;
      border: 1px solid rgb(57, 57, 58);
    }
  `;
  const fixture = document.createElement("div");
  fixture.innerHTML = `
    <div data-framed="">
      <main data-sidebar="inset"><span data-sidebar="inset-edge"></span></main>
    </div>
    <div data-unframed="">
      <main data-sidebar="inset"><span data-sidebar="inset-edge"></span></main>
    </div>
  `;
  document.head.append(hostCss);
  document.body.append(fixture);

  const framedInset = fixture.querySelector<HTMLElement>('[data-framed] [data-sidebar="inset"]')!;
  const framedEdge = fixture.querySelector<HTMLElement>(
    '[data-framed] [data-sidebar="inset-edge"]',
  )!;
  const unframedInset = fixture.querySelector<HTMLElement>(
    '[data-unframed] [data-sidebar="inset"]',
  )!;
  const unframedEdge = fixture.querySelector<HTMLElement>(
    '[data-unframed] [data-sidebar="inset-edge"]',
  )!;

  const controller = new window.AbortController();
  const selector = "style[data-monokai-bb-dom-styles]";
  try {
    expect(window.getComputedStyle(framedEdge).display).toBe("block");
    expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("1px");
    expect(window.getComputedStyle(framedInset).paddingBottom).toBe("1px");

    const dispose = mountBbDomStyles({ signal: controller.signal, document });
    try {
      const [style] = document.querySelectorAll(selector);
      expect(document.querySelectorAll(selector)).toHaveLength(1);
      expect(style?.textContent).toContain("[data-t3-model-search]");
      expect(style?.textContent).toContain('[aria-label="Recent"]');
      expect(style?.textContent).toContain('[data-bb-plugin="side-chat"]');
      expect(window.getComputedStyle(framedEdge).display).toBe("none");
      expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("0px");
      expect(window.getComputedStyle(framedInset).paddingBottom).toBe("0px");
      expect(window.getComputedStyle(unframedEdge).display).toBe("block");
      expect(window.getComputedStyle(unframedInset).getPropertyValue("padding-inline")).toBe("1px");
    } finally {
      controller.abort();
      dispose();
    }

    expect(document.querySelector(selector)).toBeNull();
    expect(window.getComputedStyle(framedEdge).display).toBe("block");
    expect(window.getComputedStyle(framedInset).getPropertyValue("padding-inline")).toBe("1px");
    expect(window.getComputedStyle(framedInset).paddingBottom).toBe("1px");
    mountBbDomStyles({ signal: controller.signal, document });
    expect(document.querySelector(selector)).toBeNull();
  } finally {
    hostCss.remove();
    fixture.remove();
  }
});

test("bb's own side chat draws its composer on the page color, and no other panel changes", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(`<style>
        :root { --background: rgb(18, 18, 19); --sidebar: rgb(9, 9, 10); }
        [data-surface-tone="sidebar"] { background-color: var(--sidebar); }
      </style>
      <div data-bb-plugin="side-chat"><footer data-surface-tone="sidebar"></footer></div>
      <aside data-surface-tone="sidebar"></aside>`);
    const colors = () =>
      page
        .locator('[data-surface-tone="sidebar"]')
        .evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).backgroundColor));
    expect(await colors()).toEqual(["rgb(9, 9, 10)", "rgb(9, 9, 10)"]);
    await page.addStyleTag({ content: SIDE_CHAT_CSS });
    expect(await colors()).toEqual(["rgb(18, 18, 19)", "rgb(9, 9, 10)"]);
  } finally {
    await page.close();
  }
});

test("clears framed border, title-bar seam, and 1px reservations in a real browser across palettes", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.setContent(`
      <style>
        @layer utilities {
          :root { --bb-window-title-bar-height: 40px; }
          [data-sidebar="inset"] {
            position: relative;
            height: 400px;
            padding-inline: 1px;
            padding-bottom: 1px;
          }
          [data-sidebar="inset"]::after {
            content: "";
            position: absolute;
            top: 0;
            left: 0;
            width: 1px;
            height: var(--bb-window-title-bar-height);
            background-color: rgb(57, 57, 58);
          }
          [data-sidebar="inset-edge"] {
            position: absolute;
            inset: var(--bb-window-title-bar-height) 0 0 0;
            border: 1px solid rgb(57, 57, 58);
          }
          aside[data-surface-tone="sidebar"] {
            position: relative;
          }
          aside[data-surface-tone="sidebar"]::before {
            content: "";
            position: absolute;
            inset-inline: 0;
            bottom: 0;
            top: calc(var(--bb-window-title-bar-height) + 1px);
            background-color: rgb(9, 9, 10);
          }
        }
      </style>
      <div data-testid="app-layout-root" data-framed="">
        <main data-sidebar="inset">
          <div data-app-content-shell="">
            <aside data-surface-tone="sidebar"></aside>
          </div>
          <span data-sidebar="inset-edge"></span>
        </main>
      </div>
    `);

    const read = () =>
      page.evaluate(() => {
        const inset = document.querySelector('[data-sidebar="inset"]')!;
        const edge = document.querySelector('[data-sidebar="inset-edge"]')!;
        const panel = document.querySelector('aside[data-surface-tone="sidebar"]')!;
        const insetStyle = getComputedStyle(inset);
        const seam = getComputedStyle(inset, "::after");
        return {
          edgeDisplay: getComputedStyle(edge).display,
          seamPainted: seam.display !== "none" && parseFloat(seam.height) > 0,
          paddingLeft: insetStyle.paddingLeft,
          paddingRight: insetStyle.paddingRight,
          paddingBottom: insetStyle.paddingBottom,
          panelBeforeTop: getComputedStyle(panel, "::before").top,
        };
      });

    // Host baseline: all framed border pieces and 1px reservations are active.
    expect(await read()).toEqual({
      edgeDisplay: "block",
      seamPainted: true,
      paddingLeft: "1px",
      paddingRight: "1px",
      paddingBottom: "1px",
      panelBeforeTop: "41px",
    });

    // Under Default Light / Default Dark (palette-independent FRAME_BORDER_CSS only):
    const style = await page.addStyleTag({ content: FRAME_BORDER_CSS });
    expect(await read()).toEqual({
      edgeDisplay: "none",
      seamPainted: false,
      paddingLeft: "0px",
      paddingRight: "0px",
      paddingBottom: "0px",
      panelBeforeTop: "40px",
    });

    // Removing the injected style restores host defaults.
    await style.evaluate((node) => (node as Element).remove());
    expect(await read()).toEqual({
      edgeDisplay: "block",
      seamPainted: true,
      paddingLeft: "1px",
      paddingRight: "1px",
      paddingBottom: "1px",
      panelBeforeTop: "41px",
    });

    // Under bb Monokai dark theme + FRAME_BORDER_CSS (single owner of framed border removal):
    await page.evaluate(() => document.documentElement.classList.add("dark"));
    await page.addStyleTag({ content: themeCss });
    await page.addStyleTag({ content: FRAME_BORDER_CSS });
    expect(await read()).toEqual({
      edgeDisplay: "none",
      seamPainted: false,
      paddingLeft: "0px",
      paddingRight: "0px",
      paddingBottom: "0px",
      panelBeforeTop: "40px",
    });
  } finally {
    await page.close();
  }
});

test("does not double-paint New thread halftone at fractional width 767.5px", async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  try {
    await page.setContent(
      `<iframe id="frame" style="width: 767.5px; height: 500px; border: 0;"></iframe>`,
    );
    const frame = page.frameLocator("#frame");
    await page.evaluate((css) => {
      const iframe = document.getElementById("frame") as HTMLIFrameElement;
      const doc = iframe.contentDocument!;
      doc.documentElement.classList.add("dark");
      doc.documentElement.setAttribute("data-monokai-home", "");
      doc.head.innerHTML = `<style>${css}</style>`;
      doc.body.innerHTML = `
        <main data-sidebar="inset">
          <div data-app-content-shell="">
            <div id="root-compose-main-panel"></div>
          </div>
        </main>
      `;
    }, themeCss);

    const displays = await frame.locator('[data-sidebar="inset"]').evaluate((shell) => {
      const panel = shell.querySelector("#root-compose-main-panel")!;
      return {
        shellBefore: getComputedStyle(shell, "::before").display,
        shellAfter: getComputedStyle(shell, "::after").display,
        panelBefore: getComputedStyle(panel, "::before").display,
        panelAfter: getComputedStyle(panel, "::after").display,
      };
    });
    expect(displays).toEqual({
      shellBefore: "none",
      shellAfter: "none",
      panelBefore: "block",
      panelAfter: "block",
    });
  } finally {
    await page.close();
  }
});

test("collapses empty sidebar top reserve row only on phones while preserving header slots and narrow fine-pointer windows", async () => {
  const html = `
    <!doctype html>
    <html class="dark">
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <style>
          :root { --bb-app-chrome-row-height: 3rem; }
          @layer utilities {
            .h-chrome { display: flex; align-items: center; height: var(--bb-app-chrome-row-height); }
            .slot-wrap { display: flex; height: 100%; flex: 1; }
            .slot { display: flex; height: 100%; flex: 1; align-items: center; }
          }
        </style>
        <style>${themeCss}</style>
      </head>
      <body>
        <div data-testid="app-sidebar-top-reserve-row" class="h-chrome">
          <div>
            <button type="button" aria-label="Go back">Back</button>
            <button type="button" aria-label="Go forward">Forward</button>
          </div>
        </div>
        <div data-testid="settings-sidebar-top-reserve-row" class="h-chrome">
          <div class="slot-wrap">
            <div data-sidebar-header-slot="" class="slot">
              <input aria-label="Search settings" style="height: 36px" />
            </div>
          </div>
          <div>
            <button type="button" aria-label="Go back">Back</button>
            <button type="button" aria-label="Go forward">Forward</button>
          </div>
        </div>
      </body>
    </html>
  `;

  const measure = async (opts: {
    viewport: { width: number; height: number };
    isMobile: boolean;
    hasTouch: boolean;
  }) => {
    const context = await browser.newContext(opts);
    const page = await context.newPage();
    try {
      await page.setContent(html);
      return await page.evaluate(() => {
        const emptyRow = document.querySelector('[data-testid="app-sidebar-top-reserve-row"]')!;
        const slotRow = document.querySelector('[data-testid="settings-sidebar-top-reserve-row"]')!;
        const backBtn = emptyRow.querySelector('button[aria-label="Go back"]')!;
        return {
          coarse: matchMedia("(pointer: coarse)").matches,
          emptyHeight: Math.round(emptyRow.getBoundingClientRect().height),
          slotHeight: Math.round(slotRow.getBoundingClientRect().height),
          backDisplay: getComputedStyle(backBtn).display,
        };
      });
    } finally {
      await context.close();
    }
  };

  expect(
    await measure({ viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true }),
  ).toEqual({
    coarse: true,
    emptyHeight: 0,
    slotHeight: 48,
    backDisplay: "none",
  });

  expect(
    await measure({ viewport: { width: 700, height: 900 }, isMobile: false, hasTouch: false }),
  ).toEqual({
    coarse: false,
    emptyHeight: 48,
    slotHeight: 48,
    backDisplay: "none",
  });

  expect(
    await measure({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false }),
  ).toEqual({
    coarse: false,
    emptyHeight: 48,
    slotHeight: 48,
    backDisplay: "inline-block",
  });
});

// workaround:monokai/plugin-page-header begin
test("only a plugin pane awaiting its header reserves a chrome row", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.setContent(`<style>
      :root { --bb-app-chrome-row-height: 48px; }
      main { display: flex; flex-direction: column; }
      header { height: var(--bb-app-chrome-row-height); }
    </style>
    <div data-panel-id="plugin-panel-main-a"><div data-split-pane-id="a"><main><div data-pane-content>Page</div></main></div></div>
    <div data-panel-id="thread-a"><div data-split-pane-id="a"><main><div data-pane-content>Thread</div></main></div></div>`);
    await page.addStyleTag({ content: themeCss });
    const panes = page.locator("[data-pane-content]");
    const top = async () => (await panes.first().boundingBox())?.y;
    const before = await top();
    expect(await panes.first().evaluate((e) => getComputedStyle(e).marginBlockStart)).toBe("48px");
    expect(await panes.last().evaluate((e) => getComputedStyle(e).marginBlockStart)).toBe("0px");
    await panes.first().evaluate((e) => e.before(document.createElement("header")));
    expect(await top()).toBe(before);
    expect(await panes.first().evaluate((e) => getComputedStyle(e).marginBlockStart)).toBe("0px");
  } finally {
    await page.close();
  }
});
// workaround:monokai/plugin-page-header end

// workaround:monokai/agentation-settings-height begin
test("Agentation's section holds its place and longer settings can grow", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await page.setContent(`<style>body { margin:0; container:page / inline-size }</style>
      <div data-testid="plugin-detail-agentation"><div style="height:134px"></div>
      <div data-testid="plugin-settings-sections">How this works</div></div>`);
    await page.addStyleTag({ content: themeCss });
    const top = async () => (await page.getByText("How this works").boundingBox())!.y;
    const setHeight = (height: number) =>
      page
        .locator("[data-testid=plugin-detail-agentation] > div")
        .first()
        .evaluate((e, height) => {
          e.style.height = height + "px";
        }, height);
    for (const [width, height] of [
      [320, 493],
      [390, 435],
      [1440, 214],
    ] as const) {
      await page.setViewportSize({ width, height: 844 });
      await setHeight(134);
      const before = await top();
      await setHeight(height);
      expect(await top()).toBe(before);
      await setHeight(height + 100);
      expect(await top()).toBeGreaterThan(before);
    }
    // A disabled plugin only has an availability notice, with no section after it.
    await page.getByText("How this works").evaluate((el) => el.remove());
    await setHeight(34);
    const notice = page.locator("[data-testid=plugin-detail-agentation] > div");
    expect((await notice.boundingBox())!.height).toBe(34);
  } finally {
    await page.close();
  }
});
// workaround:monokai/agentation-settings-height end

// workaround:monokai/provider-picker-touch begin
test("the SDK provider strip scrolls before it squeezes a touch target", async () => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true });
  try {
    await page.setContent(`<style>
      [role=group] { display: flex; width: 300px; height: 36px; }
      button { width: 32px; height: 24px; }
    </style>
    <div data-bb-portaled-overlay>
      <div role="group" aria-label="Providers">${"<button></button>".repeat(11)}</div>
      <div><span><button aria-controls="error">Show details</button></span></div>
      <div role="listbox" aria-label="Models"><button aria-controls="details">Details</button></div>
    </div>
    <button>Unrelated</button>`);
    await page.addStyleTag({ content: themeCss });
    const strip = page.locator('[aria-label="Providers"]');
    expect(await strip.evaluate((node) => node.scrollWidth > node.clientWidth)).toBe(true);
    expect(await strip.evaluate((node) => getComputedStyle(node).overflowX)).toBe("auto");
    for (const width of [390, 844]) {
      await page.setViewportSize({ width, height: 844 });
      expect(
        await page.locator("[data-bb-portaled-overlay] button").evaluateAll((buttons) =>
          buttons.every((button) => {
            const { width, height } = button.getBoundingClientRect();
            return width >= 44 && height >= 44;
          }),
        ),
      ).toBe(true);
    }
    expect((await page.locator("body > button").boundingBox())?.height).toBe(24);
  } finally {
    await page.close();
  }
});
// workaround:monokai/provider-picker-touch end

// workaround:monokai/plugin-settings-controls begin
test("plugin settings keep compact switches with a full touch area and one-line labels", async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 740 }, hasTouch: true });
  try {
    await page.setContent(`<style>
      a, button, input { display: block; width: 120px; height: 28px; box-sizing: border-box }
      [role=switch] { width: 28px; height: 16px; border: 1px solid; }
      header, [data-control-placement] { display: flex; align-items: start; gap: 16px }
      p { width: 150px; margin: 0; font: 16px/20px sans-serif; }
    </style>
    <main data-page-scroll-viewport>
      <a href="/settings/plugins/example?view=installed">Plugin details</a>
      <header><button role="switch">On</button></header>
      <div data-testid="plugin-detail-example">
        <div data-settings-anchor="Shared server">
          <div data-control-placement="trailing">
            <div>
              <div><p>Run on each connected machine</p></div>
              <p>Serve local tools on every connected machine.</p>
            </div>
            <button role="switch">Off</button>
          </div>
          <button aria-haspopup="menu">Default</button>
          <input aria-label="Days to keep">
        </div>
      </div>
      <button aria-haspopup="menu">Outside</button>
    </main>`);
    await page.addStyleTag({ content: themeCss });
    for (const width of [320, 960]) {
      await page.setViewportSize({ width, height: 740 });
      const sizes = await page
        .locator("a, button, input")
        .evaluateAll((controls) =>
          controls.map((control) => control.getBoundingClientRect().height),
        );
      expect(sizes).toEqual([44, 16, 16, 44, 44, 28]);
      const hits = await page.getByRole("switch").evaluateAll((controls) =>
        controls.map((control) => {
          const rect = control.getBoundingClientRect();
          return [-21, 21].every((dy) =>
            [-21, 21].every(
              (dx) =>
                document.elementFromPoint(
                  rect.x + rect.width / 2 + dx,
                  rect.y + rect.height / 2 + dy,
                ) === control,
            ),
          );
        }),
      );
      expect(hits).toEqual([true, true]);
      expect((await page.locator("p").first().boundingBox())!.height).toBe(20);
      expect((await page.locator("p").last().boundingBox())!.height).toBeGreaterThan(20);
    }
  } finally {
    await page.close();
  }
});
// workaround:monokai/plugin-settings-controls end

// workaround:monokai/settings-description-toggle begin
test("plugin description disclosures stay on one line at large text sizes", async () => {
  const page = await browser.newPage({ viewport: { width: 320, height: 740 }, hasTouch: true });
  try {
    await page.setContent(`<style>
      span { display: block; width: 55px }
      button { font: 24px/40px sans-serif; border: 0; padding: 0; }
    </style>
    <main data-page-scroll-viewport>
      <header>
        <div><div><span><button aria-expanded="false" aria-controls="description">Show more</button></span></div></div>
        <button aria-expanded="false" aria-controls="actions">Menu</button>
      </header>
    </main>`);
    await page.addStyleTag({ content: themeCss });
    const button = page.getByRole("button", { name: "Show more" });
    expect((await button.boundingBox())?.width).toBe(55);
    expect((await button.boundingBox())?.height).toBe(44);
    expect(await button.evaluate((el) => getComputedStyle(el).textOverflow)).toBe("ellipsis");
    expect((await page.getByRole("button", { name: "Menu" }).boundingBox())?.height).toBe(40);
  } finally {
    await page.close();
  }
});
// workaround:monokai/settings-description-toggle end

for (const [width, height, hasTouch] of [
  [1920, 36, false],
  [390, 44, true],
  [390, 44, false],
  [844, 44, true],
] as const) {
  test(`search fields hold their geometry at ${width}px (touch: ${hasTouch})`, async () => {
    const page = await browser.newPage({
      viewport: { width, height: 844 },
      hasTouch,
    });
    try {
      await page.setContent(`<style>input,label {display:block;height:28px;box-sizing:border-box}</style>
        <label><input aria-label="Search settings"></label>
        <div cmdk-input-wrapper><input cmdk-input></div>
        <div data-palette-input-band><div data-palette-input-frame><input aria-label="Search threads"></div></div>
        <input aria-label="Search keyboard shortcuts">
        <input aria-label="Search models" data-t3-model-search>
        <input aria-label="Search" data-bb-control>`);
      await page.addStyleTag({ content: themeCss });
      const heights = () =>
        page
          .locator("label, body > input")
          .evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect().height));
      expect(await heights()).toEqual([height, height, 28, 28]);
      const geometry = () =>
        page.locator("input").evaluateAll((nodes) =>
          nodes.map((node) => {
            const { x, y, width, height } = node.getBoundingClientRect();
            return { x, y, width, height, font: getComputedStyle(node).fontSize };
          }),
        );
      const before = await geometry();
      if (hasTouch) expect(before[0]?.font).toBe("16px");
      await page.addStyleTag({ content: SEARCH_FIELDS_CSS });
      expect(await heights()).toEqual([height, height, 28, 28]);
      expect(await geometry()).toEqual(before);
    } finally {
      await page.close();
    }
  });
}

/* workaround:monokai/lazy-work-image begin */
test("frames a work image only where bb gives it no size", async () => {
  const pictures = [
    [100, 200],
    [150, 150],
    [300, 100],
  ] as const;
  const states = {
    "0.52.0": () => 'loading="lazy"',
    "0.52.1 unsized": () => 'loading="eager"',
    "0.52.1 loaded": (width: number, height: number) =>
      `loading="lazy" width="${width}" height="${height}"`,
  };
  const rows = Object.entries(states).flatMap(([state, attributes]) =>
    pictures.map(([width, height]) => {
      const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='${width}' height='${height}'/>`;
      return `<button aria-label="Open image preview: a.png"><img data-state="${state}" src="data:image/svg+xml,${encodeURIComponent(svg)}" ${attributes(width, height)}></button>`;
    }),
  );
  const page = await browser.newPage();
  try {
    await page.setContent(
      `<!doctype html><html class="dark"><style>${themeCss}
        button { display: block; width: 300px; border: 0; padding: 0 }
        img { display: block; width: 100%; height: auto }</style><body>${rows.join("")}</body></html>`,
    );
    const images = page.locator("img");
    await images.evaluateAll((all) =>
      Promise.all(all.map((image) => (image as HTMLImageElement).decode())),
    );
    const heights = await images.evaluateAll((all) =>
      all.map((image) => [image.getAttribute("data-state"), image.getBoundingClientRect().height]),
    );
    const ownShapes = [600, 300, 100];
    expect(heights).toEqual([
      ...[200, 200, 200].map((height) => ["0.52.0", height]),
      ...ownShapes.map((height) => ["0.52.1 unsized", height]),
      ...ownShapes.map((height) => ["0.52.1 loaded", height]),
    ]);
  } finally {
    await page.close();
  }
});
/* workaround:monokai/lazy-work-image end */

test("draws the same task checkbox in tight and loose lists", async () => {
  const item = (checked: string) => `<input type="checkbox" disabled ${checked}> Task`;
  const list = (wrap: (html: string) => string) =>
    `<ul>${["", "checked"].map((checked) => `<li class="task-list-item">${wrap(item(checked))}</li>`).join("")}</ul>`;
  const page = await browser.newPage();
  try {
    await page.setContent(
      `<!doctype html><html class="dark"><style>${themeCss}</style><body>
        <div data-message-column="assistant" class="group/message"><div data-markdown-preview>
          ${list((html) => html)}${list((html) => `<p>${html}</p>`)}</div></div></body></html>`,
    );
    const boxes = await page.locator("input").evaluateAll((all) =>
      all.map((box) => {
        const { appearance, width, maskImage } = getComputedStyle(box);
        return { appearance, width, maskImage };
      }),
    );
    const [open, done, looseOpen, looseDone] = boxes;
    expect(open).toMatchObject({ appearance: "none", width: "14px" });
    expect(done?.maskImage).not.toBe(open?.maskImage);
    expect([looseOpen, looseDone]).toEqual([open, done]);
  } finally {
    await page.close();
  }
});

const launcherActions = [
  { id: "file-search-result-start-terminal", name: "Start terminal", short: "Terminal" },
  { id: "plugin-action:side-chat:side-chat", name: "Start side chat", short: "Side chat" },
];

async function mountLauncher(page: Page) {
  await page.setContent(`
    <style>
      [data-testid="secondary-panel-shelf"][data-state="closed"] { visibility: hidden; }
      .text-foreground { color: rgb(235, 235, 236); }
    </style>
    <div data-testid="secondary-panel-shelf" data-state="full">
      <div data-panel-new-tab-page><div><div data-testid="new-tab-actions"><section>
        <div>Actions</div>
        <div>${launcherActions
          .map(
            ({ id, name }) => `<div><button id="${id}" title="${name}" data-panel-new-tab-item>
              <span aria-hidden="true">+</span><span class="text-foreground">${name}</span>
            </button></div>`,
          )
          .join("")}</div>
      </section></div></div></div>
    </div>
  `);
  await page.addStyleTag({ content: NEW_TAB_LAUNCHER_CSS });
  return page.getByTestId("secondary-panel-shelf");
}

for (const forcedColors of ["none", "active"] as const) {
  test(`launcher paints one label per action and hides it with the shelf (${forcedColors})`, async () => {
    const page = await browser.newPage({
      forcedColors,
      hasTouch: true,
      isMobile: true,
      viewport: { width: 393, height: 852 },
    });
    try {
      const shelf = await mountLauncher(page);
      const labels = () =>
        shelf.locator("button[data-panel-new-tab-item] > span:nth-child(2)").evaluateAll((spans) =>
          spans.map((span) => {
            const source = getComputedStyle(span);
            const generated = getComputedStyle(span, "::after");
            return {
              name: span.textContent,
              color: source.color,
              sourceVisibility: source.visibility,
              sourceFill: source.webkitTextFillColor,
              generatedVisibility: generated.visibility,
              generatedFill: generated.webkitTextFillColor,
              generatedContent: generated.content,
            };
          }),
        );
      const open = await labels();
      await shelf.evaluate((element) => element.setAttribute("data-state", "closed"));
      expect(await shelf.evaluate((element) => getComputedStyle(element).visibility)).toBe(
        "hidden",
      );
      expect(await labels()).toEqual(
        open.map((label) => ({
          ...label,
          sourceVisibility: "hidden",
          generatedVisibility: "hidden",
        })),
      );
      await shelf.evaluate((element) => element.setAttribute("data-state", "full"));
      expect(open).toEqual(
        launcherActions.map(({ name, short }) =>
          expect.objectContaining({
            name,
            sourceVisibility: "visible",
            generatedVisibility: "visible",
            generatedContent: forcedColors === "active" ? "none" : `"${short}" / ""`,
          }),
        ),
      );
      for (const label of open) {
        if (forcedColors === "active") expect(label.sourceFill).toBe(label.color);
        else {
          expect(label.sourceFill).toBe("rgba(0, 0, 0, 0)");
          expect(label.generatedFill).toBe(label.color);
        }
      }
      for (const { name } of launcherActions) {
        expect(await shelf.getByRole("button", { name, exact: true }).count()).toBe(1);
      }
    } finally {
      await page.close();
    }
  });
}

test("keeps file-search statuses visible and hides Recent inside the results sibling", async () => {
  const page = await browser.newPage();
  try {
    const shelf = await mountLauncher(page);
    await shelf
      .getByTestId("new-tab-actions")
      .evaluate((element) =>
        element.insertAdjacentHTML(
          "afterend",
          "<div><p>No searchable source is available.</p></div>",
        ),
      );
    expect(await shelf.getByText("No searchable source is available.").isVisible()).toBe(true);
    const results = shelf.locator('[data-testid="new-tab-actions"] + div');
    await results.evaluate((element) => {
      element.innerHTML = "<p>Type to search files.</p>";
    });
    expect(await shelf.getByText("Type to search files.").isVisible()).toBe(true);
    await results.evaluate((element) => {
      element.innerHTML = `
        <div role="listbox">
          <section role="group" aria-label="Recent">Opened file</section>
          <section role="group" aria-label="Files">Matching file</section>
        </div>
        <section>Plans, mockups, and files you open will show up here.</section>
        <button data-panel-new-tab-item aria-expanded="false">Show more</button>`;
    });
    for (const text of ["Opened file", "Plans, mockups, and files you open", "Show more"]) {
      const element = shelf.getByText(text);
      expect(await element.count()).toBe(1);
      expect(await element.isVisible()).toBe(false);
    }
    expect(await shelf.getByText("Matching file").isVisible()).toBe(true);
  } finally {
    await page.close();
  }
});

const CLS_TOUCH_NONE = ["touch", "none"].join("-");
const CLS_SELECT_TEXT = ["select", "text"].join("-");
const touchFeelHtml = `<!doctype html><html class="dark"><head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    @layer utilities { .${CLS_TOUCH_NONE} { touch-action: none; } .${CLS_SELECT_TEXT} { user-select: text; -webkit-user-select: text; } }
  </style><style>${themeCss}</style>
</head><body>
  <button id="plain-btn" type="button">Action</button>
  <button id="selectable-btn" type="button" class="${CLS_SELECT_TEXT}">Selectable button</button>
  <button id="drag-handle" type="button" class="${CLS_TOUCH_NONE}">Handle</button>
  <div role="tablist"><button id="tab-item" type="button" role="tab">Tab</button></div>
  <div role="menu"><button id="menu-item" type="button" role="menuitem">Item</button></div>
  <div data-message-column="">
    <div data-markdown-preview=""><p id="prose-p">Text</p><pre><code id="code-el">x</code></pre></div>
    <div class="bb-markdown-prose"><ul><li id="checklist-item" role="checkbox" aria-checked="false">Item</li></ul></div>
  </div>
  <input id="text-input" type="text" value="Editable" />
  <textarea id="composer-textarea">Editable</textarea>
  <div id="editable-div" contenteditable="true">Rich text</div>
</body></html>`;

test("applies tap highlight and layered touch-action/user-select on coarse pointer only", async () => {
  const touchCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    colorScheme: "dark",
    hasTouch: true,
    isMobile: true,
  });
  const desktopCtx = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    colorScheme: "dark",
  });
  try {
    const touchPage = await touchCtx.newPage();
    await touchPage.setContent(touchFeelHtml);
    const touch = await touchPage.evaluate(() => {
      const cs = (id: string) => getComputedStyle(document.getElementById(id)!);
      return {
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
    expect(touch).toEqual({
      isCoarse: true,
      tapHighlight: "rgba(0, 0, 0, 0)",
      htmlTouchAction: "manipulation",
      dragHandleTouch: "none",
      btnSelect: "none",
      tabSelect: "none",
      menuSelect: "none",
      selectableBtnSelect: "text",
      checklistSelect: "auto",
      proseSelect: "auto",
      codeSelect: "auto",
      inputSelect: "auto",
      textareaSelect: "auto",
      editableSelect: "auto",
    });

    const desktopPage = await desktopCtx.newPage();
    await desktopPage.setContent(touchFeelHtml);
    expect(
      await desktopPage.evaluate(() => ({
        isCoarse: matchMedia("(pointer: coarse)").matches,
        isFine: matchMedia("(pointer: fine)").matches,
        btnSelect: getComputedStyle(document.getElementById("plain-btn")!).userSelect,
      })),
    ).toEqual({ isCoarse: false, isFine: true, btnSelect: "auto" });
  } finally {
    await Promise.all([touchCtx.close(), desktopCtx.close()]);
  }
});
