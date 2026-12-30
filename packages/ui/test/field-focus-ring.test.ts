/**
 * A focused text field draws its ring inside its own edge, as bb's fields do (get-bb/bb #8676), so
 * no scrolling parent can clip it. Real pixels in Chromium, under the real Tailwind, the kit's
 * stylesheet, bb's own light and dark colours and the bb Monokai theme, at each pixel density.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { chromium, type Browser, type Page } from "playwright-core";
import { createElement as h, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { compile } from "tailwindcss";
import { BorderedInput, Input } from "../src/input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupTextarea,
} from "../src/input-group";
import { Textarea } from "../src/textarea";

const { resolve } = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");

/** bb's Input at 63f6613fc5, whose ring ours must match. */
const BB_INPUT =
  "flex w-full rounded-md border border-input bg-transparent pl-3 pr-3 py-1 transition-colors duration-150 hover:duration-0 file:border-0 file:bg-transparent placeholder:text-muted-foreground focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring h-9 text-sm";
const FIELDS: Record<string, ReactElement> = {
  bb: h("input", { className: BB_INPUT }),
  input: h(Input),
  "bordered input": h(BorderedInput),
  textarea: h(Textarea),
  "input group": h(InputGroup, null, h(InputGroupAddon, null, "@"), h(InputGroupInput)),
  "textarea group": h(InputGroup, null, h(InputGroupTextarea)),
};
const INVALID: Record<string, ReactElement> = {
  input: h(Input, { "aria-invalid": true }),
  textarea: h(Textarea, { "aria-invalid": true }),
  "input group": h(InputGroup, null, h(InputGroupInput, { "aria-invalid": true })),
};
const markup = Object.entries({ valid: FIELDS, invalid: INVALID })
  .flatMap(([kind, fields]) =>
    Object.entries(fields).map(
      ([name, field]) =>
        `<div data-field="${kind} ${name}" style="padding:8px">${renderToStaticMarkup(field)}</div>`,
    ),
  )
  .join("");

/** bb's theme.css at desktop-v0.52.1, for the tokens a field uses. */
const BB_COLOURS = `
:root { --canvas: oklch(1 0 0); --ink: oklch(0.3211 0 0); --ring: oklch(0.27 0 0);
  --input: color-mix(in oklch, var(--ink) 29.5%, var(--canvas));
  --destructive: oklch(0.45 0.19 25.8625); --background: var(--canvas); --border: var(--input); }
.dark { --canvas: oklch(0.195 0 0); --ink: oklch(0.81 0 0); --ring: oklch(0.82 0 0);
  --input: color-mix(in oklch, var(--ink) 32.6%, var(--canvas)); --destructive: oklch(0.56 0.19 22.1703); }
body { margin: 0; width: 300px; background: var(--background); caret-color: transparent; }
* { transition: none !important; }`;
const THEMES = [
  ["bb light", "", ""],
  ["bb dark", "dark", ""],
  ["bb Monokai", "dark", read("../../../plugins/monokai/themes/bb-monokai.css")],
] as const;

let browser: Browser;
let css: string;
beforeAll(async () => {
  const tailwind = await compile(
    `@import "tailwindcss"; @theme inline { ${[
      "ring",
      "input",
      "border",
      "background",
      "destructive",
    ]
      .map((name) => `--color-${name}: var(--${name});`)
      .join(" ")} }`,
    {
      loadStylesheet: async (id, base) => {
        const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
        return { path, base, content: readFileSync(path, "utf8") };
      },
    },
  );
  css = [
    tailwind.build(
      markup
        .replaceAll("&gt;", ">")
        .replaceAll("&amp;", "&")
        .match(/[^\s"]+/g) ?? [],
    ),
    read("../src/controls.css"),
    BB_COLOURS,
  ].join("\n");
  browser = await chromium.launch();
}, 60_000);
afterAll(() => browser?.close());

type Pixel = [number, number, number];
/** A row of pixels through the middle of a field, from 4px outside its left edge to 8px inside. */
async function edge(page: Page, name: string): Promise<Pixel[]> {
  const box = (await page.locator(`[data-field="${name}"] > *`).boundingBox())!;
  const png = await page.screenshot({
    clip: { x: box.x - 4, y: Math.round(box.y + box.height / 2), width: 12, height: 1 },
  });
  return page.evaluate(
    async (data) => {
      const image = await createImageBitmap(await (await fetch(data)).blob());
      const canvas = new OffscreenCanvas(image.width, 1).getContext("2d")!;
      canvas.drawImage(image, 0, 0);
      const { data: bytes } = canvas.getImageData(0, 0, image.width, 1);
      return Array.from({ length: image.width }, (_, at) =>
        Array.from(bytes.slice(at * 4, at * 4 + 3)),
      );
    },
    `data:image/png;base64,${png.toString("base64")}`,
  ) as Promise<Pixel[]>;
}
const focus = (page: Page, name: string) =>
  page.locator(`[data-field="${name}"]`).locator("input, textarea").focus();

const luminance = (pixel: Pixel) => {
  const [r, g, b] = pixel.map((value) => {
    const part = value / 255;
    return part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
  }) as Pixel;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: Pixel, b: Pixel) => {
  const both = [luminance(a), luminance(b)];
  return (Math.max(...both) + 0.05) / (Math.min(...both) + 0.05);
};

for (const [theme, root, sheet] of THEMES)
  for (const density of [1, 2, 3])
    test(`draws the ring inside every text field, in ${theme} at ${density}x`, async () => {
      const context = await browser.newContext({
        viewport: { width: 320, height: 900 },
        deviceScaleFactor: density,
      });
      try {
        const page = await context.newPage();
        await page.setContent(
          `<!doctype html><html class="${root}"><style>${css}</style><style>${sheet}</style>${markup}`,
        );
        const outside = 4 * density;
        const rings: Record<string, Pixel[]> = {};
        const around: Record<string, Pixel[]> = {};
        for (const name of await page
          .locator("[data-field]")
          .evaluateAll((all) => all.map((field) => field.getAttribute("data-field")!))) {
          await page.evaluate(() => (document.activeElement as HTMLElement).blur());
          const rest = await edge(page, name);
          await focus(page, name);
          const focused = await edge(page, name);
          // An invalid group's halo at rest goes too, so it ends up like a valid one.
          if (name.startsWith("valid")) around[name] = rest.slice(0, outside);
          expect([name, focused.slice(0, outside)]).toEqual([
            name,
            around[name.replace("invalid", "valid")]!,
          ]);
          const ground = focused[0]!;
          const fill = focused.at(-1)!;
          // One CSS pixel of ring just inside the edge. At 3x Monokai draws the edge itself over the
          // first of its three device pixels, on bb's fields too.
          const ring = focused
            .slice(outside)
            .filter((pixel) => contrast(pixel, fill) >= 3 && contrast(pixel, ground) >= 3);
          expect([name, ring.length >= (sheet && density === 3 ? 2 : density)]).toEqual([
            name,
            true,
          ]);
          expect([name, ring.length <= 2 * density]).toEqual([name, true]);
          rings[name] = focused.slice(outside, -1);
        }
        const { "valid bb": bb, "valid input": input, "valid input group": group } = rings;
        expect(input).toEqual(bb!);
        // At 3x a group keeps the two-pixel edge it has at rest, so its ring starts further in.
        if (!(sheet && density === 3)) expect(group).toEqual(bb!);
      } finally {
        await context.close();
      }
    }, 30_000);
