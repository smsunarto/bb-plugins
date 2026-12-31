/**
 * The shared kit buttons paint nothing on a press. This renders the real
 * controls.css under bb's light and dark tokens and under bb Monokai Dark and
 * Light, presses each button with a real touch through Chrome's gesture
 * pipeline on a phone and with a held mouse button on a desktop, and compares
 * the pixels: a phone press and its release look like rest, and a desktop
 * press looks like the hover under it.
 */
import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import type { Browser, CDPSession, Page } from "playwright-core";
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
import {
  CONTROLS_CSS,
  MONOKAI_CSS,
  buildBbDarkTokenCss,
  buildBbLightTokenCss,
  launchChromium,
  sendTouchEvent,
} from "./chromium-press-harness";

// bb's tokens the kit reads (apps/app/src/components/ui/theme.css at b0ddaad731).
// Tailwind's theme variables, such as --color-white, are left out: a build
// emits only the ones it uses, so the kit must not depend on one being set.
const BB_LIGHT =
  buildBbLightTokenCss(`  --secondary: color-mix(in oklch, var(--ink) 8%, var(--canvas));
  --secondary-foreground: var(--ink);
  --destructive: oklch(0.45 0.19 25.8625);
  --destructive-text: oklch(0.45 0.19 25.8625);
  --surface-destructive: color-mix(in oklab, var(--destructive) 6%, transparent);`);
const BB_DARK = buildBbDarkTokenCss(
  `  --secondary: color-mix(in oklch, var(--ink) 13%, var(--canvas));
  --destructive: oklch(0.56 0.19 22.1703);
  --destructive-text: oklch(0.65 0.16 22);`,
  { includeLightRoot: BB_LIGHT },
);

const themes = {
  "bb light": { html: "light", css: BB_LIGHT },
  "bb dark": { html: "dark", css: BB_DARK },
  "bb Monokai Dark": { html: "dark", css: `${BB_DARK}\n${MONOKAI_CSS}` },
  "bb Monokai Light": { html: "light", css: `${BB_LIGHT}\n${MONOKAI_CSS}` },
} as const;
type Theme = keyof typeof themes;

const icon = createElement(
  "svg",
  { viewBox: "0 0 16 16", width: 16, height: 16 },
  createElement("circle", { cx: 8, cy: 8, r: 6, fill: "currentColor" }),
);

/** A dialog, popover, or drawer surface, which Monokai remaps --state-active under. */
const inPopover = (html: string) => `<div class="bg-popover" style="padding: 8px">${html}</div>`;

/** A breadcrumb of link Buttons, built from the kit's real
 * components: each crumb but the last is BreadcrumbLink asChild around a link
 * Button, so the button carries BreadcrumbLink's own classes, such as its
 * transition-colors. `id` marks the crumb at `target`. */
const linkCrumbs = (id: string, names: string[], target: number) =>
  createElement(
    Breadcrumb,
    { "aria-label": "Level", className: "min-w-0" },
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
};
const cases: Case[] = [
  { id: "primary", node: createElement(Button, null, "Save") },
  { id: "primary-no-role", node: createElement(BorderedButton, null, "Save") },
  {
    id: "primary-own-tokens",
    node: createElement(Button, null, "Save"),
    wrap: (html) =>
      `<div style="--control-primary:#3355ff;--control-primary-hover:#4466ff">${html}</div>`,
    lightOnly: true,
  },
  { id: "secondary", node: createElement(Button, { variant: "secondary" }, "More") },
  { id: "destructive", node: createElement(Button, { variant: "destructive" }, "Drop") },
  { id: "outline", node: createElement(Button, { variant: "outline" }, "Edit") },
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
  },
  {
    id: "compact-outline-in-popover",
    node: createElement(CompactButton, { variant: "outline" }, "Edit"),
    wrap: inPopover,
  },
  {
    id: "ghost-open-in-popover",
    node: createElement(Button, { variant: "ghost", "aria-expanded": true }, "Open"),
    wrap: inPopover,
  },
  {
    id: "ghost-in-menu",
    node: createElement(Button, { variant: "ghost" }, "Item"),
    wrap: (html) => `<div role="menu" class="bg-popover">${html}</div>`,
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
  { id: "link", node: createElement(Button, { variant: "link" }, "Link") },
  {
    id: "link-unpadded",
    node: createElement(Button, { variant: "link", className: "h-auto p-0" }, "Start again"),
  },
  {
    id: "link-in-breadcrumb",
    node: linkCrumbs("link-in-breadcrumb", ["All", "src", "components"], 1),
    wrap: heading,
  },
  {
    id: "link-in-breadcrumb-clipped",
    node: linkCrumbs(
      "link-in-breadcrumb-clipped",
      ["All", "packages-with-a-long-generated-name", "src"],
      1,
    ),
    wrap: (html) => `<div style="width: 180px; overflow: hidden">${heading(html)}</div>`,
  },
];

/** Representative controls also verified pixel-for-pixel for tap-highlight/outside-box bleed. */
const PIXEL_CASES = new Set([
  "primary",
  "outline-chip-open-in-popover",
  "ghost-open-in-popover",
  "link-in-breadcrumb-clipped",
]);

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
  <style>${CONTROLS_CSS}</style>
  <style>button, a { transition-duration: 0s !important; }</style>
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
};

/** The part of a control's border box its clipping ancestors leave on
 * screen, in viewport px, with the page's device pixel ratio. Scrolls it to
 * the middle first: a shot's clip is in viewport px, so the control and its
 * ring must be on screen. */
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
    return {
      x: left,
      y: top,
      width: right - left,
      height: bottom - top,
      dpr: devicePixelRatio,
    };
  }, id);
}

async function shoot(page: Page, id: string): Promise<Shot> {
  const { x, y, width, height, dpr } = await visible(page, id);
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
  };
}

/** Changed share of pixels between two shots, and the mean lightness change across them. */
type Delta = { changed: number; lighter: number };
/** What a press paints, split at the border box: inside it, and in the ring of
 * page around it, where nothing the control paints at rest reaches. */
type Measure = {
  inside: { fromRest: Delta; fromHover: Delta };
  outside: { fromRest: Delta; fromHover: Delta };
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
      const { box } = p;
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
      return {
        inside: { fromRest: delta(pi, ri, inside), fromHover: delta(pi, hi, inside) },
        outside: { fromRest: delta(pi, ri, outside), fromHover: delta(pi, hi, outside) },
      };
    },
    [press, rest, hover] as const,
  );
}

/** Holds a real touch on the element's centre, through Chrome's gesture recognizer. */
async function touch(cdp: CDPSession, page: Page, id: string, type: "down" | "up") {
  const box = await visible(page, id);
  await sendTouchEvent(
    cdp,
    type === "down" ? "mousePressed" : "mouseReleased",
    Math.round(box.x + box.width / 2),
    Math.round(box.y + box.height / 2),
  );
}

function waitForMatches(page: Page, id: string, selector: string, want: boolean) {
  return page.waitForFunction(
    ([target, sel, expected]) => document.getElementById(target)!.matches(sel) === expected,
    [id, selector, want] as const,
    { timeout: 2_000 },
  );
}

let browser: Browser;
let phonePage: Page;
let phoneCdp: CDPSession;
let desktopPage: Page;
let closeContexts: (() => Promise<void>)[] = [];

beforeAll(async () => {
  browser = await launchChromium();
  const phoneCtx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
  });
  phonePage = await phoneCtx.newPage();
  phoneCdp = await phoneCtx.newCDPSession(phonePage);
  const desktopCtx = await browser.newContext({
    viewport: { width: 1024, height: 900 },
    deviceScaleFactor: 2,
  });
  desktopPage = await desktopCtx.newPage();
  closeContexts = [() => phoneCtx.close(), () => desktopCtx.close()];
});
afterAll(async () => {
  await Promise.all(closeContexts.map((close) => close()));
  await browser?.close();
});

const paintedStyle = (page: Page, id: string) =>
  page.evaluate((target) => {
    const s = getComputedStyle(document.getElementById(target)!);
    return {
      bg: s.backgroundColor,
      color: s.color,
      border: s.borderColor,
      shadow: s.boxShadow,
      opacity: s.opacity,
      transform: s.transform,
      scale: s.scale,
      outline: s.outline,
    };
  }, id);

/** Share of pixels a press may change: antialiasing, never a fill or a ring. */
const STILL = 0.005;

/** Links a keyboard user can focus and hold Space on. */
const focusCases = ["link", "link-unpadded", "link-in-breadcrumb"];

describe("kit press on a phone", () => {
  test.each(Object.keys(themes) as Theme[])(
    "%s: a held touch and release look like rest, and keyboard focus keeps its ring",
    async (theme) => {
      await phonePage.setContent(fixture(theme));
      expect(await phonePage.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
      expect(await phonePage.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(false);

      for (const { id, lightOnly } of cases) {
        if (lightOnly && theme !== "bb light") continue;
        const checkPixels = PIXEL_CASES.has(id);
        const restStyle = await paintedStyle(phonePage, id);
        const rest = checkPixels ? await shoot(phonePage, id) : null;
        await touch(phoneCdp, phonePage, id, "down");
        await waitForMatches(phonePage, id, ":active", true);
        const pressStyle = await paintedStyle(phonePage, id);
        const press = checkPixels ? await shoot(phonePage, id) : null;
        await touch(phoneCdp, phonePage, id, "up");
        await waitForMatches(phonePage, id, ":active", false);
        // Chrome Android keeps :hover on the button it last tapped.
        const releasedStyle = await paintedStyle(phonePage, id);
        const released = checkPixels ? await shoot(phonePage, id) : null;

        expect(pressStyle, `${id} touch press changes computed style`).toEqual(restStyle);
        expect(releasedStyle, `${id} touch release changes computed style`).toEqual(restStyle);
        if (checkPixels) {
          const { inside, outside } = await measure(phonePage, press!, rest!, released!);
          const seen = JSON.stringify({ inside, outside });
          expect(inside.fromRest.changed, `${id} press paints its box ${seen}`).toBeLessThan(STILL);
          expect(outside.fromRest.changed, `${id} press paints past its box ${seen}`).toBeLessThan(
            STILL,
          );
          expect(inside.fromHover.changed, `${id} release repaints ${seen}`).toBeLessThan(STILL);
        }
        await phonePage.evaluate((target) => document.getElementById(target)!.blur(), id);
      }

      const boxShadow = (target: string) =>
        phonePage.evaluate(
          (id) => getComputedStyle(document.getElementById(id)!).boxShadow,
          target,
        );
      for (const id of focusCases) {
        await phonePage.evaluate((target) => {
          const buttons = [...document.querySelectorAll("button")];
          buttons[buttons.findIndex((button) => button.id === target) - 1]!.focus();
        }, id);
        await phonePage.keyboard.press("Tab");
        await waitForMatches(phonePage, id, ":focus-visible", true);
        const ring = await boxShadow(id);
        const focused = await shoot(phonePage, id);

        await phonePage.keyboard.down("Space");
        await waitForMatches(phonePage, id, ":active", true);
        const held = await shoot(phonePage, id);
        const heldRing = await boxShadow(id);
        await phonePage.keyboard.up("Space");
        await waitForMatches(phonePage, id, ":active", false);

        await phonePage.evaluate((target) => document.getElementById(target)!.blur(), id);
        await touch(phoneCdp, phonePage, id, "down");
        await waitForMatches(phonePage, id, ":active", true);
        expect(
          await phonePage.evaluate(
            (target) => document.getElementById(target)!.matches(":focus-visible"),
            id,
          ),
        ).toBe(false);
        const tapped = await shoot(phonePage, id);
        await touch(phoneCdp, phonePage, id, "up");
        await waitForMatches(phonePage, id, ":active", false);

        const { inside, outside } = await measure(phonePage, held, tapped, focused);
        const seen = JSON.stringify({ ring, heldRing, inside, outside });
        expect(heldRing, `${id} held ring ${seen}`).toBe(ring);
        expect(ring, `${id} has a focus ring ${seen}`).not.toBe("none");
        const ringShows = ring.includes("inset") ? inside.fromRest : outside.fromRest;
        expect(ringShows.changed, `${id} ring shows while held ${seen}`).toBeGreaterThan(0.1);
        expect(
          outside.fromHover.changed,
          `${id} held press paints past its box ${seen}`,
        ).toBeLessThan(0.01);
      }
    },
    60_000,
  );
});

describe("kit press with a mouse", () => {
  test.each(Object.keys(themes) as Theme[])(
    "%s: a held mouse button looks like the hover under it",
    async (theme) => {
      await desktopPage.setContent(fixture(theme));
      expect(await desktopPage.evaluate(() => matchMedia("(hover: hover)").matches)).toBe(true);
      for (const { id, lightOnly } of cases) {
        if (lightOnly && theme !== "bb light") continue;
        const checkPixels = PIXEL_CASES.has(id);
        const box = await visible(desktopPage, id);
        await desktopPage.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const hoverStyle = await paintedStyle(desktopPage, id);
        const hover = checkPixels ? await shoot(desktopPage, id) : null;
        await desktopPage.mouse.down();
        const pressStyle = await paintedStyle(desktopPage, id);
        const press = checkPixels ? await shoot(desktopPage, id) : null;
        await desktopPage.mouse.up();
        const releasedStyle = await paintedStyle(desktopPage, id);
        const released = checkPixels ? await shoot(desktopPage, id) : null;
        await desktopPage.mouse.move(0, 0);
        await desktopPage.evaluate((target) => document.getElementById(target)!.blur(), id);

        expect(pressStyle, `${id} mouse press changes computed style`).toEqual(hoverStyle);
        expect(releasedStyle, `${id} mouse release changes computed style`).toEqual(hoverStyle);
        if (checkPixels) {
          const { inside, outside } = await measure(desktopPage, press!, hover!, released!);
          const seen = JSON.stringify({ inside, outside });
          expect(inside.fromRest.changed, `${id} press repaints its hover ${seen}`).toBeLessThan(
            STILL,
          );
          expect(outside.fromRest.changed, `${id} press paints past its box ${seen}`).toBeLessThan(
            STILL,
          );
          expect(inside.fromHover.changed, `${id} release repaints ${seen}`).toBeLessThan(STILL);
        }
      }
    },
    60_000,
  );
});
