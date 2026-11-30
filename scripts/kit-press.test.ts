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
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "../packages/ui/src/breadcrumb";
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
  --ring: var(--primary);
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

/** genui Treemap's breadcrumb (Treemap.tsx), built from the kit's real
 * components: each crumb but the last is BreadcrumbLink asChild around a link
 * Button, so the button carries BreadcrumbLink's own classes, such as its
 * transition-colors. `id` marks the crumb at `target`. */
const treemapCrumbs = (id: string, names: string[], target: number) =>
  createElement(
    Breadcrumb,
    { "aria-label": "Treemap level", className: "min-w-0" },
    createElement(
      BreadcrumbList,
      { className: "min-w-0 items-baseline gap-x-1 gap-y-0 text-[length:inherit] sm:gap-x-1" },
      names.flatMap((name, index) => {
        const last = index === names.length - 1;
        const crumb = createElement(
          BreadcrumbItem,
          { key: name, className: "min-w-0" },
          last
            ? createElement(BreadcrumbPage, { className: "truncate font-[inherit]" }, name)
            : createElement(
                BreadcrumbLink,
                { asChild: true },
                createElement(
                  Button,
                  {
                    type: "button",
                    variant: "link",
                    size: "sm",
                    id: index === target ? id : undefined,
                    className:
                      "h-auto truncate p-0 text-[length:inherit] font-normal text-muted-foreground hover:text-foreground",
                  },
                  name,
                ),
              ),
        );
        return last
          ? [crumb]
          : [
              crumb,
              createElement(
                BreadcrumbSeparator,
                { key: `${name}/`, className: "font-normal" },
                "›",
              ),
            ];
      }),
    ),
  );
/** genui's Heading title line, which the breadcrumb sits in. */
const heading = (html: string) =>
  `<h3 style="margin: 0; font-size: 15px; line-height: 24px; font-weight: 600">${html}</h3>`;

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
  // An inline link: no padding, so its box is little more than its glyphs,
  // and the press must fill that box without painting past it.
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
  // genui Treemap's breadcrumb: an inline link 4px from its separator. Its
  // press must leave the separator alone.
  {
    id: "link-in-breadcrumb",
    node: treemapCrumbs("link-in-breadcrumb", ["All", "src", "components"], 1),
    wrap: heading,
    ink: true,
  },
  // A crumb too long for a row that clips: the press shows on the part left
  // on screen, and paints nothing past the row's edge.
  {
    id: "link-in-breadcrumb-clipped",
    node: treemapCrumbs(
      "link-in-breadcrumb-clipped",
      ["All", "packages-with-a-long-generated-name", "src"],
      1,
    ),
    wrap: (html) => `<div style="width: 180px; overflow: hidden">${heading(html)}</div>`,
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
      const markup = renderToStaticMarkup(node);
      const html = markup.includes(`id="${id}"`)
        ? markup
        : markup.replace("<button", `<button id="${id}"`);
      return `<div>${wrap ? wrap(html) : html}</div>`;
    })
    .join("\n");
  return `<!doctype html>
<html class="${themes[theme].html}">
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    /* Tailwind preflight's button and list resets, which bb's page carries. */
    @layer base {
      button { background-color: transparent; color: inherit; font: inherit; }
      ol, ul { list-style: none; margin: 0; padding: 0; }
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
      .flex { display: flex; }
      .inline-flex { display: inline-flex; }
      .flex-wrap { flex-wrap: wrap; }
      .items-center { align-items: center; }
      .items-baseline { align-items: baseline; }
      .gap-1\\.5 { gap: 0.375rem; }
      .gap-x-1 { column-gap: 0.25rem; }
      .gap-y-0 { row-gap: 0; }
      .min-w-0 { min-width: 0; }
      .break-words { overflow-wrap: break-word; }
      .text-sm { font-size: 0.875rem; line-height: calc(1.25 / 0.875); }
      .text-\\[length\\:inherit\\] { font-size: inherit; }
      .font-\\[inherit\\] { font-weight: inherit; }
      @media (hover: hover) {
        .hover\\:text-foreground:hover { color: var(--foreground); }
      }
      .transition-colors {
        transition-property: color, background-color, border-color, outline-color, text-decoration-color, fill, stroke;
        transition-timing-function: cubic-bezier(0.4, 0, 0.2, 1);
        transition-duration: 150ms;
      }
      .truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .font-normal { font-weight: 400; }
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

/** CSS px of page shot around each control. A press must not paint past the
 * box, and this ring is where it would show: wider than the 4px a spread tap
 * highlight or a focus ring reaches, and narrower than the fixture's 8px row
 * gap and popover padding, so no neighbouring row falls inside it. */
const PAD = 6;

/** A padded page shot of one control, and where its border box sits in it. */
type Shot = {
  src: string;
  /** The border box, in device px of the shot, cut to what its clipping
   * ancestors leave on screen. */
  box: { left: number; top: number; right: number; bottom: number };
  /** Device px to skip inside the box: its border, and its rounded corners. */
  border: number;
  radius: number;
};

/** The part of a control's border box its clipping ancestors leave on
 * screen, in viewport px, with the page's device pixel ratio and the box's
 * border width and corner radius. Scrolls it to the middle first: a shot's
 * clip is in viewport px, so the control and its ring must be on screen. */
function visible(page: Page, id: string) {
  return page.evaluate((target) => {
    const element = document.getElementById(target)!;
    element.scrollIntoView({ block: "center" });
    let { left, top, right, bottom } = element.getBoundingClientRect();
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      const { overflowX, overflowY } = getComputedStyle(parent);
      if (overflowX === "visible" && overflowY === "visible") continue;
      const edge = parent.getBoundingClientRect();
      left = Math.max(left, edge.left);
      top = Math.max(top, edge.top);
      right = Math.min(right, edge.right);
      bottom = Math.min(bottom, edge.bottom);
    }
    const style = getComputedStyle(element);
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
      dpr: devicePixelRatio,
      border: Number.parseFloat(style.borderTopWidth) || 0,
      radius: Number.parseFloat(style.borderTopLeftRadius) || 0,
    };
  }, id);
}

async function shoot(page: Page, id: string): Promise<Shot> {
  const { x, y, width, height, dpr, border, radius } = await visible(page, id);
  const buffer = await page.screenshot({
    animations: "disabled",
    clip: { x: x - PAD, y: y - PAD, width: width + 2 * PAD, height: height + 2 * PAD },
  });
  return {
    src: buffer.toString("base64"),
    box: {
      left: PAD * dpr,
      top: PAD * dpr,
      right: (PAD + width) * dpr,
      bottom: (PAD + height) * dpr,
    },
    border: Math.ceil(border * dpr),
    radius: Math.ceil(radius * dpr),
  };
}

/** Changed share of pixels between two shots, and the mean lightness change across them. */
type Delta = { changed: number; lighter: number };
/** What a press paints, split at the border box: inside it, and in the ring of
 * page around it, where nothing the control paints at rest reaches. */
type Measure = {
  inside: { fromRest: Delta; fromHover: Delta };
  outside: { fromRest: Delta; fromHover: Delta };
  /** WCAG contrast between the ground and the furthest ink inside the box,
   * away from its edge and corners, where the page and any spill can't count. */
  contrast: { rest: number; press: number };
};

/** Decodes three shots of one control in the page and measures them (sRGB, 0-255). */
function measure(page: Page, press: Shot, rest: Shot, hover: Shot): Promise<Measure> {
  return page.evaluate(
    async ([p, r, h]) => {
      const decode = async (shot: Shot) => {
        const image = new Image();
        image.src = `data:image/png;base64,${shot.src}`;
        await image.decode();
        const canvas = new OffscreenCanvas(image.width, image.height);
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height);
      };
      const [pi, ri, hi] = await Promise.all([decode(p), decode(r), decode(h)]);
      const width = Math.min(pi.width, ri.width, hi.width);
      const height = Math.min(pi.height, ri.height, hi.height);
      const { box, border, radius } = p;
      // A device pixel either side of the box edge is antialiased; neither region counts it.
      const x0 = Math.ceil(box.left) + 1;
      const y0 = Math.ceil(box.top) + 1;
      const x1 = Math.floor(box.right) - 1;
      const y1 = Math.floor(box.bottom) - 1;
      const inside = (x: number, y: number) => x >= x0 && x < x1 && y >= y0 && y < y1;
      const outside = (x: number, y: number) =>
        x < Math.floor(box.left) - 1 ||
        x >= Math.ceil(box.right) + 1 ||
        y < Math.floor(box.top) - 1 ||
        y >= Math.ceil(box.bottom) + 1;
      // Inside the border and clear of the rounded corners.
      const core = (x: number, y: number) => {
        if (x < x0 + border || x >= x1 - border || y < y0 + border || y >= y1 - border) {
          return false;
        }
        const nearX = x < x0 + radius || x >= x1 - radius;
        const nearY = y < y0 + radius || y >= y1 - radius;
        return !(nearX && nearY);
      };
      const at = (image: ImageData, x: number, y: number) => (y * image.width + x) * 4;
      const luma = (d: Uint8ClampedArray, i: number) =>
        0.2126 * d[i]! + 0.7152 * d[i + 1]! + 0.0722 * d[i + 2]!;
      const delta = (a: ImageData, b: ImageData, region: (x: number, y: number) => boolean) => {
        let total = 0;
        let changed = 0;
        let lighter = 0;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            if (!region(x, y)) continue;
            total++;
            const i = at(a, x, y);
            const j = at(b, x, y);
            const step = Math.max(
              Math.abs(a.data[i]! - b.data[j]!),
              Math.abs(a.data[i + 1]! - b.data[j + 1]!),
              Math.abs(a.data[i + 2]! - b.data[j + 2]!),
            );
            if (step <= 8) continue;
            changed++;
            lighter += luma(a.data, i) - luma(b.data, j);
          }
        }
        return { changed: total ? changed / total : 0, lighter: changed ? lighter / changed : 0 };
      };
      const mode = (image: ImageData, region: (x: number, y: number) => boolean) => {
        const counts = new Map<number, number>();
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            if (!region(x, y)) continue;
            const i = at(image, x, y);
            const key = (image.data[i]! << 16) | (image.data[i + 1]! << 8) | image.data[i + 2]!;
            counts.set(key, (counts.get(key) ?? 0) + 1);
          }
        }
        let best = 0;
        let most = 0;
        for (const [key, count] of counts) if (count > most) [best, most] = [key, count];
        return [(best >> 16) & 255, (best >> 8) & 255, best & 255] as [number, number, number];
      };
      const channel = (c: number) => {
        const v = c / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      const luminance = ([r, g, b]: readonly number[]) =>
        0.2126 * channel(r!) + 0.7152 * channel(g!) + 0.0722 * channel(b!);
      const contrast = (image: ImageData) => {
        const lg = luminance(mode(image, core));
        let most = 1;
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            if (!core(x, y)) continue;
            const i = at(image, x, y);
            const l = luminance([image.data[i]!, image.data[i + 1]!, image.data[i + 2]!]);
            most = Math.max(most, (Math.max(l, lg) + 0.05) / (Math.min(l, lg) + 0.05));
          }
        }
        return most;
      };
      return {
        inside: { fromRest: delta(pi, ri, inside), fromHover: delta(pi, hi, inside) },
        outside: { fromRest: delta(pi, ri, outside), fromHover: delta(pi, hi, outside) },
        contrast: { rest: contrast(ri), press: contrast(pi) },
      };
    },
    [press, rest, hover] as const,
  );
}

async function nodeId(cdp: CDPSession, id: string) {
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  return (await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: `#${id}` })).nodeId;
}

/** Holds a real touch on the element's centre, through Chrome's gesture recognizer. */
async function touch(cdp: CDPSession, page: Page, id: string, type: "down" | "up") {
  const box = await visible(page, id);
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

/** The fixture on a phone: 390px wide, 3x, touch, coarse pointer, no hover. */
async function phonePage(theme: Theme) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await page.setContent(fixture(theme));
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
  return { context, page, cdp };
}

for (const theme of Object.keys(themes) as Theme[]) {
  describe(`kit press on a phone, ${theme}`, () => {
    test("every variant's press visibly differs from its rest and its stuck hover", async () => {
      const { context, page, cdp } = await phonePage(theme);
      try {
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
          const { pressFill, pressFade } = await page.evaluate((target) => {
            const style = getComputedStyle(document.getElementById(target)!);
            return { pressFill: style.backgroundColor, pressFade: style.transitionDuration };
          }, id);
          // A link's press shows at once, even under a caller's transition
          // utility such as BreadcrumbLink's. Shots skip transitions, so this
          // reads the duration itself.
          if (ink) {
            expect(pressFade.split(", "), `${id} press fades in`).toEqual(
              pressFade.split(", ").map(() => "0s"),
            );
          }
          await touch(cdp, page, id, "up");
          await cdp.send("CSS.forcePseudoState", { nodeId: node, forcedPseudoClasses: [] });

          const { inside, outside, contrast } = await measure(page, press, rest, hover);
          const seen = JSON.stringify({ inside, outside, contrast });
          // A press repaints a visible share of the control, not a hairline.
          expect(inside.fromRest.changed, `${id} press vs rest ${seen}`).toBeGreaterThan(
            ink ? 0.03 : 0.08,
          );
          expect(inside.fromHover.changed, `${id} press vs stuck hover ${seen}`).toBeGreaterThan(
            ink ? 0.03 : 0.08,
          );
          // On a dark ground every press lightens, never darkens.
          if (themes[theme].dark) {
            expect(
              inside.fromRest.lighter,
              `${id} press lightens past rest ${seen}`,
            ).toBeGreaterThan(4);
            expect(
              inside.fromHover.lighter,
              `${id} press lightens past hover ${seen}`,
            ).toBeGreaterThan(4);
          }
          // A press paints nothing past its box: no neighbour within a few
          // px changes, and no clipping parent can cut part of it away.
          expect(outside.fromRest.changed, `${id} press paints past its box ${seen}`).toBeLessThan(
            0.01,
          );
          if (ink) {
            // A link's re-press, over the stuck hover that already underlines
            // it, shows on any ground and under any ink: a tap highlight fills
            // most of its box.
            expect(
              inside.fromHover.changed,
              `${id} re-press fills its box ${seen}`,
            ).toBeGreaterThan(0.5);
            // Its ink keeps its contrast against the pressed ground: AA, or no
            // lower than at rest where the theme's own ink is below AA.
            expect(contrast.press, `${id} pressed ink contrast ${seen}`).toBeGreaterThan(
              Math.min(4.5, contrast.rest),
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

/** Links a keyboard user can focus and hold Space on. */
const focusCases = ["link", "link-unpadded", "link-in-breadcrumb"];

for (const theme of Object.keys(themes) as Theme[]) {
  describe(`kit link held from the keyboard on a phone, ${theme}`, () => {
    test("a focused link keeps its focus ring while Space holds it pressed", async () => {
      const { context, page, cdp } = await phonePage(theme);
      const boxShadow = (target: string) =>
        page.evaluate((id) => getComputedStyle(document.getElementById(id)!).boxShadow, target);
      const until = (target: string, state: string, on: boolean) =>
        page.waitForFunction(
          ([id, selector, want]) => document.getElementById(id)!.matches(selector) === want,
          [target, state, on] as const,
          { timeout: 2_000 },
        );
      try {
        for (const id of focusCases) {
          // Tab in from the control before it, so focus comes from the keyboard.
          await page.evaluate((target) => {
            const buttons = [...document.querySelectorAll("button")];
            buttons[buttons.findIndex((button) => button.id === target) - 1]!.focus();
          }, id);
          await page.keyboard.press("Tab");
          await until(id, ":focus-visible", true);
          const ring = await boxShadow(id);
          const focused = await shoot(page, id);

          await page.keyboard.down("Space");
          await until(id, ":active", true);
          const held = await shoot(page, id);
          const heldRing = await boxShadow(id);
          await page.keyboard.up("Space");
          await until(id, ":active", false);

          // The same press from a finger, with no focus ring.
          await page.evaluate((target) => document.getElementById(target)!.blur(), id);
          await touch(cdp, page, id, "down");
          await until(id, ":active", true);
          expect(
            await page.evaluate(
              (target) => document.getElementById(target)!.matches(":focus-visible"),
              id,
            ),
          ).toBe(false);
          const tapped = await shoot(page, id);
          await touch(cdp, page, id, "up");
          await until(id, ":active", false);

          const { inside, outside } = await measure(page, held, tapped, focused);
          const seen = JSON.stringify({ ring, heldRing, inside, outside });
          // The press leaves the focus ring as it was.
          expect(heldRing, `${id} held ring ${seen}`).toBe(ring);
          expect(ring, `${id} has a focus ring ${seen}`).not.toBe("none");
          // And the ring shows over the press: past the box, or, where the
          // theme draws focus inside its control, along the inside edge.
          const ringShows = ring.includes("inset") ? inside.fromRest : outside.fromRest;
          expect(ringShows.changed, `${id} ring shows while held ${seen}`).toBeGreaterThan(0.1);
          // Holding it changes nothing past the box: the ring keeps its
          // colour and stays under a neighbour 4px away, as it is at rest.
          expect(
            outside.fromHover.changed,
            `${id} held press paints past its box ${seen}`,
          ).toBeLessThan(0.01);
        }
      } finally {
        await context.close();
      }
    }, 60_000);
  });
}
