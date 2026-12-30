/**
 * The Spinner in Chromium, under the real Tailwind and the kit's own stylesheet. It turns a span
 * around bb's icon, while many parents size or place a plain `svg`; its box, and every box around
 * it, must stay the one bb's icon alone would have.
 */
import { createRequire } from "node:module";
import { build } from "bun";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { compile } from "tailwindcss";
import { chromium, type Browser } from "playwright-core";

const { resolve } = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
let browser: Browser;
let script: string;
let css: string;

beforeAll(async () => {
  const built = await build({
    entrypoints: [new URL("./fixtures/spinner-entry.tsx", import.meta.url).pathname],
    target: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [
      {
        name: "bb-icon",
        setup(builder) {
          builder.onResolve({ filter: /^@get-bb\/plugin-sdk\/app$/ }, () => ({
            path: "icon",
            namespace: "bb",
          }));
          // bb 0.52's built-in icon: an svg root with these attributes.
          builder.onLoad({ filter: /.*/, namespace: "bb" }, () => ({
            contents: `import { createElement } from "react";
              export const experimental_Icon = ({ name, fallback, ...props }) => createElement("svg",
                { ...props, width: 24, height: 24, viewBox: "0 0 24 24", "data-icon": name, "data-icon-root": "" });`,
            loader: "js",
            resolveDir: import.meta.dir,
          }));
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs, "spinner fixture build failed");
  script = await built.outputs.find((output) => output.path.endsWith(".js"))!.text();
  const tailwind = await compile('@import "tailwindcss";', {
    loadStylesheet: async (id, base) => {
      const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
      return { path, base, content: readFileSync(path, "utf8") };
    },
  });
  const source = [
    ...["alert", "badge", "button", "input-group", "item", "spinner"].map(
      (name) => `../src/${name}.tsx`,
    ),
    "../src/hooks/use-activity-motion.ts",
    "./fixtures/spinner-entry.tsx",
  ]
    .map(read)
    .join("\n");
  css = [
    tailwind.build(source.match(/[^\s"`]+/g) ?? []),
    read("../src/controls.css"),
    "body { margin: 0; } #root { width: 360px; font: 14px/20px sans-serif; }",
  ].join("\n");
  browser = await chromium.launch();
}, 120_000);
afterAll(() => browser?.close());

for (const [name, options] of [
  ["desktop", { viewport: { width: 1440, height: 900 } }],
  ["phone", { viewport: { width: 390, height: 900 }, hasTouch: true, isMobile: true }],
] as const)
  test(`keeps the box of a plain icon wherever it is shown, ${name}`, async () => {
    const context = await browser.newContext({ reducedMotion: "reduce", ...options });
    try {
      const page = await context.newPage();
      await page.setContent(`<!doctype html><style>${css}</style><div id="root"></div>`);
      await page.addScriptTag({ content: script });
      await page.locator("section").first().waitFor();
      const boxes = await page.evaluate(() => {
        const measure = (place: Element, mark: string) => {
          const root = place.querySelector(`[data-mark="${mark}"]`)!;
          const origin = root.getBoundingClientRect();
          const rect = (element: Element) => {
            const box = element.getBoundingClientRect();
            return [box.x - origin.x, box.y - origin.y, box.width, box.height].join(" ");
          };
          const svg = root.querySelector("svg")!;
          const turning = svg.closest("[data-spinner]") ?? svg;
          // The turning element, the icon in it, and every box beside and around them.
          return {
            turning: rect(turning),
            icon: rect(svg),
            around: [root, ...root.querySelectorAll("*")]
              .filter((element) => !turning.contains(element))
              .map((element) => `${element.tagName} ${rect(element)}`),
          };
        };
        return [...document.querySelectorAll("[data-place]")].map((place) => ({
          place: place.getAttribute("data-place")!,
          still: measure(place, "still"),
          spinner: measure(place, "spinner"),
        }));
      });
      expect(boxes.length).toBeGreaterThan(15);
      expect(Object.fromEntries(boxes.map(({ place, spinner }) => [place, spinner]))).toEqual(
        Object.fromEntries(boxes.map(({ place, still }) => [place, still])),
      );
    } finally {
      await context.close();
    }
  });
