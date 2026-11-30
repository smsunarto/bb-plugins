/**
 * Computed press states of the shared kit buttons on a phone (coarse pointer,
 * no hover). Source-order checks in shared-ui.test.ts cannot see a theme's
 * unlayered fill masking the kit's layered press, so this renders the real
 * controls.css under bb's light tokens and under bb Monokai Dark and reads
 * each button at rest, with a stuck :hover (Chrome Android keeps it after a
 * tap), and pressed.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BorderedButton, Button } from "../packages/ui/src/button";

const controlsCss = readFileSync("packages/ui/src/controls.css", "utf8");
const monokaiCss = readFileSync("plugins/monokai/themes/bb-monokai.css", "utf8");

// bb's light :root tokens the kit reads (apps/app/src/components/ui/theme.css at b0ddaad731).
const BB_LIGHT = `:root {
  --canvas: oklch(1 0 0);
  --ink: oklch(0.3211 0 0);
  --background: var(--canvas);
  --foreground: var(--ink);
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

type Case = {
  id: string;
  fill: boolean;
  node: ReactElement;
  wrap?: (html: string) => string;
  /** A case that stands in for another theme runs under bb light only. */
  lightOnly?: true;
};
const cases: Case[] = [
  { id: "primary", fill: true, node: createElement(Button, null, "Save") },
  { id: "primary-no-role", fill: true, node: createElement(BorderedButton, null, "Save") },
  {
    id: "primary-own-tokens",
    fill: true,
    lightOnly: true,
    node: createElement(Button, null, "Save"),
    wrap: (html) =>
      `<div style="--control-primary:#3355ff;--control-primary-hover:#4466ff">${html}</div>`,
  },
  { id: "secondary", fill: true, node: createElement(Button, { variant: "secondary" }, "More") },
  {
    id: "destructive",
    fill: true,
    node: createElement(Button, { variant: "destructive" }, "Drop"),
  },
  { id: "outline", fill: true, node: createElement(Button, { variant: "outline" }, "Edit") },
  { id: "ghost", fill: true, node: createElement(Button, { variant: "ghost" }, "Menu") },
  {
    id: "ghost-open",
    fill: true,
    node: createElement(Button, { variant: "ghost", "aria-expanded": true }, "Open"),
  },
  {
    id: "ghost-in-menu",
    fill: true,
    node: createElement(Button, { variant: "ghost" }, "Item"),
    wrap: (html) => `<div role="menu" class="bg-popover">${html}</div>`,
  },
  {
    id: "ghost-danger",
    fill: true,
    node: createElement(Button, { variant: "ghost", tone: "danger" }, "Delete"),
  },
  { id: "plain", fill: false, node: createElement(Button, { variant: "plain" }, "Plain") },
  { id: "link", fill: false, node: createElement(Button, { variant: "link" }, "Link") },
];

function fixture(theme: "light" | "monokai") {
  const buttons = cases
    .map(({ id, node, wrap }) => {
      const html = renderToStaticMarkup(node).replace("<button", `<button id="${id}"`);
      return wrap ? wrap(html) : html;
    })
    .join("\n");
  return `<!doctype html>
<html class="${theme === "monokai" ? "dark" : "light"}">
<head>
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>
    @layer theme, base, components, utilities;
    /* Tailwind preflight's button reset, which bb's page carries. */
    @layer base {
      button { background-color: transparent; color: inherit; font: inherit; }
    }
  </style>
  <style>${theme === "monokai" ? monokaiCss : BB_LIGHT}</style>
  <style>${controlsCss}</style>
</head>
<body style="background: var(--background); color: var(--foreground); display: flex; flex-direction: column; gap: 8px; padding: 16px">
${buttons}
</body>
</html>`;
}

type Look = { bg: string; color: string; decoration: string; opacity: string };
const key = (look: Look) => `${look.bg} | ${look.color} | ${look.decoration} | ${look.opacity}`;

/** The alpha of a computed colour, which orders ink layers over a dark ground. */
function alpha(color: string) {
  const slash = color.match(/\/\s*([\d.]+)\)$/);
  if (slash) return Number(slash[1]);
  const rgba = color.match(/^rgba\([^)]*,\s*([\d.]+)\)$/);
  return rgba ? Number(rgba[1]) : 1;
}

async function looks(page: Page, id: string) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
  const { nodeId } = await cdp.send("DOM.querySelector", {
    nodeId: root.nodeId,
    selector: `#${id}`,
  });
  const read = () =>
    page.locator(`#${id}`).evaluate((el): Look => {
      const cs = getComputedStyle(el);
      return {
        bg: cs.backgroundColor,
        color: cs.color,
        decoration: cs.textDecorationLine,
        opacity: cs.opacity,
      };
    });
  const force = (classes: string[]) =>
    cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: classes });
  const rest = await read();
  await force(["hover"]);
  const hover = await read();
  await force(["hover", "active"]);
  const press = await read();
  await force([]);
  await cdp.detach();
  return { rest, hover, press };
}

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
});

for (const theme of ["light", "monokai"] as const) {
  describe(`kit press on a phone, ${theme === "light" ? "bb light" : "bb Monokai Dark"}`, () => {
    test("every variant's press differs from its rest and its stuck hover", async () => {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 3,
        hasTouch: true,
        isMobile: true,
      });
      const page = await context.newPage();
      try {
        await page.setContent(fixture(theme));
        expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
        for (const { id, fill, lightOnly } of cases) {
          if (lightOnly && theme !== "light") continue;
          const { rest, hover, press } = await looks(page, id);
          console.log(theme, id, key(rest), "//", key(hover), "//", key(press));
          expect(key(press), `${id} press vs rest`).not.toBe(key(rest));
          expect(key(press), `${id} press vs stuck hover`).not.toBe(key(hover));
          // Monokai's fills are ink layers on a dark ground: a press lightens, never darkens.
          if (theme === "monokai" && fill) {
            expect(alpha(press.bg), `${id} press lightens past hover`).toBeGreaterThan(
              alpha(hover.bg),
            );
            expect(alpha(press.bg), `${id} press lightens past rest`).toBeGreaterThan(
              alpha(rest.bg),
            );
          }
        }
      } finally {
        await context.close();
      }
    }, 30_000);
  });
}
