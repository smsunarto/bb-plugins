import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFile } from "node:fs/promises";
import { chromium, type Browser } from "playwright-core";
import { FRAME_BORDER_CSS } from "../app/frame-border.ts";

const themeCss = await readFile(new URL("../themes/bb-monokai.css", import.meta.url), "utf8");

/** Fixture geometry, in CSS px at a device pixel ratio of 1. */
const TITLE_BAR = 40;
const INSET_LEFT = 100;
const INSET_WIDTH = 800;
const HEIGHT = 600;
const PANEL_WIDTH = 300;
const SEAM = INSET_LEFT + INSET_WIDTH - PANEL_WIDTH;
const RADIUS = 12;

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

/**
 * bb's right-panel hosts, as bb 0.52 renders them in a framed window. Each
 * lays the page column, a resize handle, and the panel out in one horizontal
 * panel group (`SecondaryPanelLayout.tsx`, `SplitWorkspaceSecondaryPanelHost.tsx`).
 * The ids are the ones bb gives each host; tabs share their host.
 */
const HOSTS = {
  "single thread": {
    column: '<div id="thread-detail-timeline-panel" data-panel=""></div>',
    handle: "thread-detail-secondary-panel-handle",
    panel:
      '<div id="thread-detail-secondary-panel" data-panel=""><aside data-surface-tone="sidebar"></aside></div>',
  },
  "split with a thread": {
    column:
      '<div id="split-workspace-main-panel" data-panel=""><div data-split-resize-grid-root=""><div data-split-pane-id="pane-1"></div><div data-split-pane-id="pane-2"></div></div></div>',
    handle: "thread-detail-secondary-panel-handle",
    panel:
      '<div id="thread-detail-secondary-panel-pane-2" data-panel=""><aside data-surface-tone="sidebar"></aside></div>',
  },
  "split without a thread": {
    column:
      '<div id="split-workspace-main-panel" data-panel=""><div data-split-resize-grid-root=""><div data-split-pane-id="pane-1"></div><div data-split-pane-id="pane-2"></div></div></div>',
    handle: "split-workspace-empty-secondary-panel-handle",
    panel:
      '<div id="split-workspace-empty-secondary-panel" data-panel=""><div data-testid="split-workspace-empty-panel-state"></div></div>',
  },
  "New thread": {
    column: '<div id="root-compose-main-panel" data-panel=""></div>',
    handle: "thread-detail-secondary-panel-handle",
    panel:
      '<div id="thread-detail-secondary-panel" data-panel=""><aside data-surface-tone="sidebar"></aside></div>',
  },
  "plugin page": {
    column: '<div id="plugin-panel-main-pane-1" data-panel=""></div>',
    handle: "thread-detail-secondary-panel-handle",
    panel:
      '<div id="thread-detail-secondary-panel" data-panel=""><aside data-surface-tone="sidebar"></aside></div>',
  },
} as const;

/** A framed bb window holding `content` in its inset, with bb's own base styles. */
function framedWindow(content: string, scheme = "dark", root = ""): string {
  return `
    <html class="${scheme}" ${root}>
      <head>
        <style>
          body { margin: 0; }
          [data-testid="app-layout-root"] {
            --bb-window-title-bar-height: ${TITLE_BAR}px;
            position: fixed;
            inset: 0;
            background-color: var(--sidebar);
          }
          [data-sidebar="inset"] {
            position: absolute;
            top: 0;
            left: ${INSET_LEFT}px;
            width: ${INSET_WIDTH}px;
            height: ${HEIGHT}px;
          }
          [data-sidebar="inset"]::before {
            content: "";
            position: absolute;
            inset: var(--bb-window-title-bar-height) 0 0 0;
            z-index: -10;
            background-color: var(--background);
          }
          /* bb's title-bar stub, which frame-border.ts hides. */
          [data-sidebar="inset"]::after {
            content: "";
            position: absolute;
            top: 0;
            left: 0;
            width: 1px;
            height: var(--bb-window-title-bar-height);
            background-color: gray;
          }
          [data-panel-group] { display: flex; height: 100%; overflow: clip; }
          [data-panel-group] > [data-panel]:first-child { flex: 1; min-width: 0; overflow: clip; }
          [data-panel-group] > [data-panel]:last-child { flex: 0 0 ${PANEL_WIDTH}px; overflow: clip; }
          [data-resize-handle] { position: relative; z-index: 25; flex-shrink: 0; width: 1px; }
          aside { position: relative; box-sizing: border-box; height: 100%; border-left: 1px solid transparent; }
          aside::before {
            content: "";
            position: absolute;
            inset: var(--bb-window-title-bar-height) 0 0 0;
            background-color: var(--sidebar);
          }
          [data-testid="split-workspace-empty-panel-state"] { height: 100%; }
        </style>
        <style>${themeCss}</style>
        <style>${FRAME_BORDER_CSS}</style>
      </head>
      <body>
        <div data-testid="app-layout-root" data-framed="">
          <main data-sidebar="inset">${content}</main>
        </div>
      </body>
    </html>`;
}

type Host = (typeof HOSTS)[keyof typeof HOSTS];

/**
 * A page holding `host`'s panel group. `header` puts a page header of that
 * height above the group, as extension details do; `handleStyle` styles the
 * resize handle, which bb fades out in Full Screen. `root` adds attributes
 * to the root element, such as the theme's home marker.
 */
function panelPage(
  host: Host,
  { header = 0, handleStyle = "", panelWidth = PANEL_WIDTH, scheme = "dark", root = "" } = {},
): string {
  const group = `
    <div data-split-resize-grid-root="" data-panel-group="" data-panel-group-direction="horizontal"
      style="height: calc(100% - ${header}px)">
      ${host.column}
      <div id="${host.handle}" data-resize-handle="" data-panel-resize-snap-handle="" data-panel-resize-handle-enabled="${panelWidth > 0 && panelWidth < INSET_WIDTH}" style="${handleStyle}"></div>
      ${host.panel.replace('data-panel=""', `data-panel="" style="flex-basis: ${panelWidth}px"`)}
    </div>`;
  return framedWindow(`<div style="height: ${header}px"></div>${group}`, scheme, root);
}

type Rgb = [number, number, number];

/** Renders `html` and reads the colour of each pixel whose top-left corner is listed. */
async function samplePixels(
  html: string,
  points: Record<string, [number, number]>,
  deviceScaleFactor = 1,
) {
  const page = await browser.newPage({
    viewport: { width: 1000, height: HEIGHT },
    deviceScaleFactor,
  });
  try {
    await page.setContent(html);
    const png = (await page.screenshot()).toString("base64");
    const colours = await page.evaluate(
      async ({ png, points }) => {
        const image = new Image();
        image.src = `data:image/png;base64,${png}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return Object.fromEntries(
          Object.entries(points).map(([name, [x, y]]) => {
            const [r, g, b] = context.getImageData(x, y, 1, 1).data;
            return [name, [r, g, b]];
          }),
        );
      },
      { png, points },
    );
    const tokens = await page.evaluate(() => {
      const root = document.querySelector('[data-testid="app-layout-root"]')!;
      const read = (name: string) => {
        const probe = document.createElement("div");
        probe.style.color = `var(${name})`;
        root.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value.match(/\d+/g)!.slice(0, 3).map(Number);
      };
      return { frame: read("--sidebar"), ground: read("--background") };
    });
    return {
      colours: colours as Record<string, Rgb>,
      frame: tokens.frame as Rgb,
      ground: tokens.ground as Rgb,
    };
  } finally {
    await page.close();
  }
}

function near(actual: Rgb, expected: Rgb): boolean {
  return actual.every((channel, index) => Math.abs(channel - expected[index]!) <= 2);
}

type Corner = { x: number; y: number; dx: 1 | -1; dy: 1 | -1 };

/**
 * Two pixels inside each corner of the box from `left` to `right` and `top`
 * to the window's bottom: one 1px in diagonally, outside the arc (frame),
 * and one 4px in, inside the arc's bounding box but inside the disc (page
 * ground). A square corner fails the first; a square cutout fails the second.
 */
function cornerPoints(left: number, right: number, top = TITLE_BAR) {
  const bottom = HEIGHT;
  const corners: Record<string, Corner> = {
    topLeft: { x: left, y: top, dx: 1, dy: 1 },
    bottomLeft: { x: left, y: bottom, dx: 1, dy: -1 },
    topRight: { x: right, y: top, dx: -1, dy: 1 },
    bottomRight: { x: right, y: bottom, dx: -1, dy: -1 },
  };
  const points: Record<string, [number, number]> = {};
  for (const [name, { x, y, dx, dy }] of Object.entries(corners)) {
    // A pixel's top-left corner, `n` px in from the corner along each axis.
    const pixel = (n: number): [number, number] => [
      dx > 0 ? x + n : x - n - 1,
      dy > 0 ? y + n : y - n - 1,
    ];
    points[`${name}Corner`] = pixel(0);
    points[`${name}Arc`] = pixel(4);
    points[`${name}Page`] = pixel(RADIUS);
  }
  return points;
}

function expectRoundedOuterCorners(
  { colours, frame, ground }: Awaited<ReturnType<typeof samplePixels>>,
  points: Record<string, [number, number]>,
  roundSeam = false,
) {
  for (const name of Object.keys(points)) {
    const expected =
      (roundSeam || !name.startsWith("seam")) && name.endsWith("Corner") ? frame : ground;
    expect({ name, matches: near(colours[name]!, expected) }).toEqual({ name, matches: true });
  }
}

/** Corners of the page left of the seam, and the seam's 1px border pixel. */
async function expectSeamCorners(
  html: string,
  { seam = SEAM, top = TITLE_BAR, roundSeam = false } = {},
) {
  const corners = {
    ...cornerPoints(INSET_LEFT, INSET_LEFT + INSET_WIDTH, TITLE_BAR),
    ...Object.fromEntries(
      Object.entries(cornerPoints(INSET_LEFT, seam, top))
        .filter(([name]) => name.includes("Right"))
        .map(([name, point]) => [`seam${name}`, point]),
    ),
  };
  // Outer right corners sit under the panel; only the page's corners are checked.
  for (const name of Object.keys(corners)) {
    if (/^(top|bottom)Right/.test(name)) delete corners[name];
  }
  const result = await samplePixels(html, { ...corners, seamBorder: [seam, HEIGHT / 2] });
  const { seamBorder, ...colours } = result.colours;
  expectRoundedOuterCorners({ ...result, colours }, corners, roundSeam);
  expect(near(seamBorder!, result.frame)).toBe(true);
}

for (const [name, host] of Object.entries(HOSTS)) {
  test(`keeps the page rounded at the right-panel seam: ${name}`, async () => {
    await expectSeamCorners(panelPage(host), { roundSeam: true });
  });
}

test("matches both thread seam radii to the framed inset radius", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(panelPage(HOSTS["single thread"]));
    const { inset, top, bottom } = await page.evaluate(() => {
      const inset = getComputedStyle(document.querySelector('[data-sidebar="inset"]')!);
      const seam = getComputedStyle(document.querySelector("[data-resize-handle]")!, "::before");
      return {
        inset: inset.getPropertyValue("--monokai-page-radius").trim(),
        top: seam.borderTopRightRadius,
        bottom: seam.borderBottomRightRadius,
      };
    });
    expect(top).toBe(inset);
    expect(bottom).toBe(inset);
  } finally {
    await page.close();
  }
});

test("leaves no vertical stripe at a half-pixel thread seam", async () => {
  const seam = SEAM + 0.5;
  const { colours, frame, ground } = await samplePixels(
    panelPage(HOSTS["single thread"], { panelWidth: PANEL_WIDTH - 0.5 }),
    {
      inside: [(seam - RADIUS) * 2, HEIGHT],
      corner: [seam * 2, TITLE_BAR * 2],
    },
    2,
  );
  expect(near(colours.inside!, ground)).toBe(true);
  expect(near(colours.corner!, frame)).toBe(true);
});

test("keeps the seam square while bb fades the handle out mid Full Screen", async () => {
  const panelWidth = INSET_WIDTH - 60;
  await expectSeamCorners(
    panelPage(HOSTS["split with a thread"], { handleStyle: "opacity: 0", panelWidth }),
    { seam: INSET_LEFT + INSET_WIDTH - panelWidth },
  );
});

test("leaves the inset's left edge whole when a Full Screen panel takes the page", async () => {
  // A terminal panel: a surface lighter than the frame and no left border, so
  // a frame-coloured notch would show.
  const html = panelPage(HOSTS["single thread"], { panelWidth: INSET_WIDTH }).replace(
    "</head>",
    `<style>
      aside { border-left-width: 0 !important; }
      aside::before { background-color: var(--background) !important; }
    </style></head>`,
  );
  const { colours, frame, ground } = await samplePixels(html, {
    corner: [INSET_LEFT, TITLE_BAR],
    edge: [INSET_LEFT, TITLE_BAR + RADIUS - 1],
    bottomEdge: [INSET_LEFT, HEIGHT - RADIUS],
  });
  expect(near(colours.corner!, frame)).toBe(true);
  expect(near(colours.edge!, ground)).toBe(true);
  expect(near(colours.bottomEdge!, ground)).toBe(true);
});

test("keeps the seam square below a page header above the panel group", async () => {
  const header = 60;
  const html = panelPage(HOSTS["plugin page"], { header }).replace(
    "plugin-panel-main-pane-1",
    "extensions-main-panel",
  );
  await expectSeamCorners(html, { top: header });
});

test("leaves unrelated enabled resize handles square", async () => {
  await expectSeamCorners(
    panelPage(HOSTS["single thread"]).replace('data-panel-resize-snap-handle=""', ""),
  );
});

test("aligns framed tab content with the page below the title bar", async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(
      framedWindow(`
      <style>[data-testid="thread-secondary-panel-top-chrome"] { height: ${TITLE_BAR}px; box-sizing: content-box; padding-bottom: 1px; }</style>
      <div data-testid="thread-secondary-panel-top-chrome"></div>`),
    );
    expect(
      await page
        .getByTestId("thread-secondary-panel-top-chrome")
        .evaluate((e) => e.getBoundingClientRect().height),
    ).toBe(TITLE_BAR);
  } finally {
    await page.close();
  }
});

test("keeps all four page corners rounded on a page without a right panel", async () => {
  const points = cornerPoints(INSET_LEFT, INSET_LEFT + INSET_WIDTH);
  expectRoundedOuterCorners(await samplePixels(framedWindow("<div></div>"), points), points);
});

test("draws nothing over the page with the right panel closed", async () => {
  // A closed single-thread panel keeps its handle on the inset's right edge;
  // a split drops it. Both must paint exactly what a page without a panel does.
  const shot = async (html: string) => {
    const page = await browser.newPage({ viewport: { width: 1000, height: HEIGHT } });
    try {
      await page.setContent(html);
      return (await page.screenshot()).toString("base64");
    } finally {
      await page.close();
    }
  };
  const host = HOSTS["single thread"];
  const closed = (handle: string) =>
    framedWindow(`
      <div data-split-resize-grid-root="" data-panel-group="" data-panel-group-direction="horizontal">
        ${host.column}${handle}
        <div data-panel="" style="flex-basis: 0"></div>
      </div>`);
  const bare = await shot(framedWindow(`<div data-panel="">${host.column}</div>`));
  expect(await shot(closed(`<div id="${host.handle}" data-resize-handle=""></div>`))).toBe(bare);
  expect(await shot(closed(""))).toBe(bare);
});

test("leaves the light framed window's seam alone", async () => {
  const html = panelPage(HOSTS["single thread"], { scheme: "light" });
  const { colours } = await samplePixels(html, { seamTopRight: [SEAM - 1, TITLE_BAR] });
  const page = await samplePixels(html, { page: [SEAM - 40, TITLE_BAR + 40] });
  expect(colours.seamTopRight).toEqual(page.colours.page!);
});

test("keeps the home dither off the inset seam", async () => {
  const page = await browser.newPage({ viewport: { width: 1000, height: HEIGHT } });
  try {
    await page.setContent(panelPage(HOSTS["New thread"], { root: 'data-monokai-home=""' }));
    const display = await page
      .locator('[data-sidebar="inset"]')
      .evaluate((inset) => getComputedStyle(inset, "::after").display);
    expect(display).toBe("none");
  } finally {
    await page.close();
  }
});
