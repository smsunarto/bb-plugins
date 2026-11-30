/**
 * Rendered press states of the shared kit buttons on a phone (coarse pointer,
 * no hover). Source-order checks in shared-ui.test.ts cannot see a theme's
 * unlayered fill masking the kit's layered press, so this renders the real
 * controls.css under bb's light and dark tokens and under bb Monokai Dark,
 * presses each button with a real touch through Chrome's gesture pipeline,
 * and compares the pixels it paints at rest, over a stuck :hover (Chrome
 * Android keeps it after a tap), and pressed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type CDPSession, type Page } from "playwright";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BorderedButton, Button, CompactButton } from "../packages/ui/src/button";

const controlsCss = readFileSync("packages/ui/src/controls.css", "utf8");
const monokaiCss = readFileSync("plugins/monokai/themes/bb-monokai.css", "utf8");

// bb's tokens the kit reads (apps/app/src/components/ui/theme.css at b0ddaad731).
// Tailwind's theme variables, such as --color-white, are left out: a build
// emits only the ones it uses, so the kit must not depend on one being set.
const BB_LIGHT = `:root {
  --canvas: oklch(1 0 0);
  --ink: oklch(0.3211 0 0);
  --background: var(--canvas);
  --foreground: var(--ink);
  --popover: var(--canvas);
  --primary: oklch(0.27 0 0);
  --secondary: color-mix(in oklch, var(--ink) 8%, var(--canvas));
  --secondary-foreground: var(--ink);
  --muted-foreground: oklch(0.44 0 0);
  --state-hover: color-mix(in oklab, var(--ink) 5.9%, transparent);
  --state-active: color-mix(in oklab, var(--ink) 11.8%, transparent);
  --destructive: oklch(0.45 0.19 25.8625);
  --destructive-text: oklch(0.45 0.19 25.8625);
  --input: color-mix(in oklch, var(--ink) 29.5%, var(--canvas));
  --surface-destructive: color-mix(in oklab, var(--destructive) 6%, transparent);
}`;
const BB_DARK = `${BB_LIGHT}
.dark {
  --canvas: oklch(0.195 0 0);
  --ink: oklch(0.81 0 0);
  --primary: oklch(0.82 0 0);
  --secondary: color-mix(in oklch, var(--ink) 13%, var(--canvas));
  --muted-foreground: oklch(0.78 0 0);
  --state-hover: color-mix(in oklab, var(--ink) 13.8%, transparent);
  --state-active: color-mix(in oklab, var(--ink) 22.5%, transparent);
  --destructive: oklch(0.56 0.19 22.1703);
  --destructive-text: oklch(0.65 0.16 22);
  --input: color-mix(in oklch, var(--ink) 32.6%, var(--canvas));
}`;

const themes = {
  "bb light": { html: "light", css: BB_LIGHT, dark: false },
  "bb dark": { html: "dark", css: BB_DARK, dark: true },
  "bb Monokai Dark": { html: "dark", css: `${BB_DARK}\n${monokaiCss}`, dark: true },
} as const;
type Theme = keyof typeof themes;

const icon = createElement(
  "svg",
  { viewBox: "0 0 16 16", width: 16, height: 16 },
  createElement("circle", { cx: 8, cy: 8, r: 6, fill: "currentColor" }),
);

/** A dialog, popover, or drawer surface, which Monokai remaps --state-active under. */
const inPopover = (html: string) => `<div class="bg-popover" style="padding: 8px">${html}</div>`;

/** Radix's data-state, which ButtonProps does not name. */
const dataState = (state: string): object => ({ "data-state": state });

type Case = {
  id: string;
  node: ReactElement;
  wrap?: (html: string) => string;
  /** A case that stands in for another theme runs under bb light only. */
  lightOnly?: true;
  /** Ink-only: its press repaints the glyphs, a smaller share of the box. */
  ink?: true;
  /** The ladder layer, as ink alpha, its press fills under bb Monokai Dark:
   * one step past its hover or open state (CONTRACT.md, the neutral ladder). */
  monokai?: number;
};
const cases: Case[] = [
  { id: "primary", node: createElement(Button, null, "Save"), monokai: 0.28 },
  { id: "primary-no-role", node: createElement(BorderedButton, null, "Save") },
  {
    id: "primary-own-tokens",
    node: createElement(Button, null, "Save"),
    wrap: (html) =>
      `<div style="--control-primary:#3355ff;--control-primary-hover:#4466ff">${html}</div>`,
    lightOnly: true,
  },
  {
    id: "secondary",
    node: createElement(Button, { variant: "secondary" }, "More"),
    monokai: 0.14,
  },
  { id: "destructive", node: createElement(Button, { variant: "destructive" }, "Drop") },
  {
    id: "outline",
    node: createElement(Button, { variant: "outline" }, "Edit"),
    monokai: 0.14,
  },
  {
    id: "outline-open",
    node: createElement(
      Button,
      { variant: "outline", "aria-expanded": true, ...dataState("open") },
      "Menu",
    ),
    monokai: 0.2,
  },
  {
    id: "outline-on",
    node: createElement(Button, { variant: "outline", ...dataState("on") }, "Bold"),
    monokai: 0.2,
  },
  { id: "ghost", node: createElement(Button, { variant: "ghost" }, "Menu"), monokai: 0.14 },
  {
    id: "ghost-open",
    node: createElement(Button, { variant: "ghost", "aria-expanded": true }, "Open"),
    monokai: 0.28,
  },
  // Popovers rest an open ghost at the hover layer, so its press is one step past that.
  {
    id: "ghost-open-in-popover",
    node: createElement(Button, { variant: "ghost", "aria-expanded": true }, "Open"),
    wrap: inPopover,
    monokai: 0.14,
  },
  {
    id: "outline-open-in-popover",
    node: createElement(
      Button,
      { variant: "outline", "aria-expanded": true, ...dataState("open") },
      "Due",
    ),
    wrap: inPopover,
    monokai: 0.2,
  },
  // scott-tasks' New task Due date chip: border-input, open, in a popover dialog.
  {
    id: "outline-chip-open-in-popover",
    node: createElement(
      Button,
      {
        variant: "outline",
        className: "border-input",
        "aria-expanded": true,
        ...dataState("open"),
      },
      "Due date",
    ),
    wrap: inPopover,
    monokai: 0.2,
  },
  // The same chip toggled on, which bb's border-input press would otherwise hold at 14%.
  {
    id: "outline-chip-on-in-popover",
    node: createElement(
      Button,
      { variant: "outline", className: "border-input", ...dataState("on") },
      "Flagged",
    ),
    wrap: inPopover,
    monokai: 0.2,
  },
  {
    id: "outline-on-in-popover",
    node: createElement(Button, { variant: "outline", ...dataState("on") }, "Bold"),
    wrap: inPopover,
    monokai: 0.2,
  },
  // CompactButton outline carries no role, so only the kit's own press reaches it.
  {
    id: "compact-outline",
    node: createElement(CompactButton, { variant: "outline" }, "Edit"),
    monokai: 0.14,
  },
  {
    id: "compact-outline-in-popover",
    node: createElement(CompactButton, { variant: "outline" }, "Edit"),
    wrap: inPopover,
    monokai: 0.14,
  },
  {
    id: "ghost-in-menu",
    node: createElement(Button, { variant: "ghost" }, "Item"),
    wrap: (html) => `<div role="menu" class="bg-popover">${html}</div>`,
    monokai: 0.14,
  },
  {
    id: "ghost-danger",
    node: createElement(Button, { variant: "ghost", tone: "danger" }, "Delete"),
  },
  { id: "plain", node: createElement(Button, { variant: "plain" }, "Plain") },
  {
    id: "plain-icon",
    node: createElement(Button, { variant: "plain", size: "icon", "aria-label": "Expand" }, icon),
  },
  { id: "link", node: createElement(Button, { variant: "link" }, "Link"), ink: true },
  // A caller's text-* utility outranks the kit's components layer.
  {
    id: "link-muted",
    node: createElement(Button, { variant: "link", className: "text-muted-foreground" }, "Open"),
    ink: true,
  },
  // An inline link: no padding, so the press highlight must reach past its box.
  {
    id: "link-unpadded",
    node: createElement(Button, { variant: "link", className: "h-auto p-0" }, "Start again"),
    ink: true,
  },
  // Monokai's foreground ink is near white, with little room left to brighten.
  {
    id: "link-foreground",
    node: createElement(Button, { variant: "link", className: "text-foreground" }, "Edit rule"),
    ink: true,
  },
  {
    id: "link-destructive",
    node: createElement(Button, { variant: "link", className: "text-destructive" }, "Remove"),
    ink: true,
  },
  {
    id: "link-in-popover",
    node: createElement(Button, { variant: "link", className: "text-muted-foreground" }, "More"),
    wrap: inPopover,
    ink: true,
  },
];

function fixture(theme: Theme) {
  const buttons = cases
    .map(({ id, node, wrap }) => {
      const html = renderToStaticMarkup(node).replace("<button", `<button id="${id}"`);
      return `<div>${wrap ? wrap(html) : html}</div>`;
    })
    .join("\n");
  return `<!doctype html>
<html class="${themes[theme].html}">
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    /* Tailwind preflight's button reset, which bb's page carries. */
    @layer base {
      button { background-color: transparent; color: inherit; font: inherit; }
    }
    /* The bb utilities the cases use, in Tailwind's utilities layer. */
    @layer utilities {
      .bg-popover { background-color: var(--popover); }
      .h-auto { height: auto; }
      .p-0 { padding: 0; }
      .text-foreground { color: var(--foreground); }
      .text-muted-foreground { color: var(--muted-foreground); }
      .text-destructive { color: var(--destructive); }
      .border-input { border-color: var(--input); }
    }
  </style>
  <style>${themes[theme].css}</style>
  <style>${controlsCss}</style>
</head>
<body style="margin: 0; background: var(--background); color: var(--foreground); display: flex; flex-direction: column; gap: 8px; padding: 16px">
${buttons}
</body>
</html>`;
}

/** Changed share of pixels between two shots, and the mean lightness change across them. */
type Delta = { changed: number; lighter: number };

async function shoot(page: Page, id: string) {
  return (await page.locator(`#${id}`).screenshot({ animations: "disabled" })).toString("base64");
}

/** Decodes two element shots in the page and compares their pixels (sRGB luma, 0-255). */
function compare(page: Page, after: string, before: string): Promise<Delta> {
  return page.evaluate(
    async ([a, b]) => {
      const pixels = async (src: string) => {
        const image = new Image();
        image.src = `data:image/png;base64,${src}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height).data;
      };
      const [x, y] = await Promise.all([pixels(a), pixels(b)]);
      const luma = (d: Uint8ClampedArray, i: number) =>
        0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
      let changed = 0;
      let lighter = 0;
      for (let i = 0; i < x.length; i += 4) {
        const step = Math.max(
          Math.abs(x[i]! - y[i]!),
          Math.abs(x[i + 1]! - y[i + 1]!),
          Math.abs(x[i + 2]! - y[i + 2]!),
        );
        if (step <= 8) continue;
        changed++;
        lighter += luma(x, i) - luma(y, i);
      }
      return { changed: changed / (x.length / 4), lighter: changed ? lighter / changed : 0 };
    },
    [after, before] as const,
  );
}

/** WCAG contrast between a shot's most common colour (its ground) and the
 * pixel furthest from it (its ink). */
function inkContrast(page: Page, shot: string): Promise<number> {
  return page.evaluate(async (src) => {
    const image = new Image();
    image.src = `data:image/png;base64,${src}`;
    await image.decode();
    const canvas = new OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    const d = context.getImageData(0, 0, image.width, image.height).data;
    const channel = (c: number) => {
      const v = c / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    };
    const luminance = (i: number) =>
      0.2126 * channel(d[i]!) + 0.7152 * channel(d[i + 1]!) + 0.0722 * channel(d[i + 2]!);
    const counts = new Map<number, number>();
    for (let i = 0; i < d.length; i += 4) {
      const key = (d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let ground = 0;
    let most = 0;
    for (const [key, count] of counts) if (count > most) [ground, most] = [key, count];
    const g = d.findIndex(
      (_, i) => i % 4 === 0 && ((d[i]! << 16) | (d[i + 1]! << 8) | d[i + 2]!) === ground,
    );
    const lg = luminance(g);
    let best = 1;
    for (let i = 0; i < d.length; i += 4) {
      const l = luminance(i);
      best = Math.max(best, (Math.max(l, lg) + 0.05) / (Math.min(l, lg) + 0.05));
    }
    return best;
  }, shot);
}

async function nodeId(cdp: CDPSession, id: string) {
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  return (await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` })).nodeId;
}

/** Holds a real touch on the element's centre, through Chrome's gesture recognizer. */
async function touch(cdp: CDPSession, page: Page, id: string, type: "down" | "up") {
  const box = (await page.locator(`#${id}`).boundingBox())!;
  await cdp.send("Input.emulateTouchFromMouseEvent", {
    type: type === "down" ? "mousePressed" : "mouseReleased",
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
    button: "left",
    clickCount: 1,
  });
}

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

for (const theme of Object.keys(themes) as Theme[]) {
  describe(`kit press on a phone, ${theme}`, () => {
    test("every variant's press visibly differs from its rest and its stuck hover", async () => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      try {
        await page.setContent(fixture(theme));
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
        await cdp.send("DOM.enable");
        await cdp.send("CSS.enable");
        for (const { id, lightOnly, ink, monokai } of cases) {
          if (lightOnly && theme !== "bb light") continue;
          const node = await nodeId(cdp, id);
          const rest = await shoot(page, id);
          await cdp.send("CSS.forcePseudoState", { nodeId: node, forcedPseudoClasses: ["hover"] });
          const hover = await shoot(page, id);
          await touch(cdp, page, id, "down");
          // Chrome sets :active once its gesture recognizer shows the press.
          await page.waitForFunction(
            (target) => document.getElementById(target)!.matches(":active"),
            id,
            { timeout: 2_000 },
          );
          const press = await shoot(page, id);
          const pressFill = await page.evaluate(
            (target) => getComputedStyle(document.getElementById(target)!).backgroundColor,
            id,
          );
          await touch(cdp, page, id, "up");
          await cdp.send("CSS.forcePseudoState", { nodeId: node, forcedPseudoClasses: [] });

          const fromRest = await compare(page, press, rest);
          const fromHover = await compare(page, press, hover);
          // A press repaints a visible share of the control, not a hairline.
          expect(fromRest.changed, `${id} press vs rest`).toBeGreaterThan(ink ? 0.03 : 0.08);
          expect(fromHover.changed, `${id} press vs stuck hover`).toBeGreaterThan(
            ink ? 0.03 : 0.08,
          );
          // On a dark ground every press lightens, never darkens.
          if (themes[theme].dark) {
            expect(fromRest.lighter, `${id} press lightens past rest`).toBeGreaterThan(4);
            expect(fromHover.lighter, `${id} press lightens past hover`).toBeGreaterThan(4);
          }
          // A link's re-press, over the stuck hover that already underlines it,
          // shows on any ground and under any ink: its ink moves well past a
          // few luma steps, or a fill repaints most of its box. Its ink keeps
          // its contrast against the pressed ground.
          if (ink) {
            expect(
              fromHover.lighter > 40 || fromHover.changed > 0.5,
              `${id} re-press is visible (${JSON.stringify(fromHover)})`,
            ).toBe(true);
            // AA, or no lower than at rest where the theme's own ink is below AA.
            const restContrast = await inkContrast(page, rest);
            expect(await inkContrast(page, press), `${id} pressed ink contrast`).toBeGreaterThan(
              Math.min(4.5, restContrast),
            );
          }
          if (monokai !== undefined && theme === "bb Monokai Dark") {
            expect(pressFill, `${id} press fills with Monokai ink`).toMatch(
              /^rgba\(235, 235, 236, [\d.]+\)$/,
            );
            const alpha = Number(/([\d.]+)\)$/.exec(pressFill)![1]);
            expect(alpha, `${id} press lands on the ladder`).toBeCloseTo(monokai, 2);
          }
        }
      } finally {
        await context.close();
      }
    }, 60_000);
  });
}
