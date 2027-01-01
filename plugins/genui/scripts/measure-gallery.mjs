// Measures every gallery example as BB renders it and writes
// src/app/gallery/galleryLayout.generated.ts, the sizes the gallery page reserves before an
// example renders (see src/app/gallery/galleryLayout.ts). Run it after adding or changing a
// gallery/*.ui spec or a file one reads; gallery.test.ts names the specs whose
// sizes are stale.
// Needs a running BB with this plugin built and reloaded, the bb Monokai theme
// and web lookups on (some examples load pictures from the web).
//
//   bun scripts/measure-gallery.mjs [--url http://127.0.0.1:38886] [--cdp ws://…] [--widths 280,335,…]
//
// --cdp attaches to a running Chrome (an agent-browser session's
// `get cdp-url`); otherwise Playwright launches Chromium. Widths up to 400 are
// measured as a phone (touch, a viewport 40 px wider than the column), wider
// ones in a 1440×900 desktop window with the column narrowed to the width.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at === -1 ? fallback : args[at + 1];
};
const base = option("url", process.env.BB_URL ?? "http://127.0.0.1:38886");
const cdp = option("cdp", null);
const widths = option("widths", "280,335,350,362,390,400,480,560,640,728").split(",").map(Number);
/** Widths at or under this are a phone's. */
const PHONE_MAX = 400;
/** The column's horizontal padding (px-5 on each side). */
const PADDING = 40;

const specs = readdirSync(path.join(root, "gallery"))
  .filter((name) => name.endsWith(".ui"))
  .sort((a, b) => a.localeCompare(b));
// The fingerprints come from the DSL's parser (gallery-fingerprint.ts), which bun runs.
const fingerprints = JSON.parse(
  execFileSync("bun", [path.join(root, "scripts", "gallery-fingerprint.ts")], { encoding: "utf8" }),
);
const hashOf = (name) => fingerprints[name];

// Mount every example by scrolling through the gallery.
async function mountExamples() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const scroller = document.querySelector("[data-gallery-body]").closest(".overflow-y-auto");
  const entries = () => [...document.querySelectorAll("[data-gallery-entry]")];
  for (
    let pass = 0;
    pass < 600 && entries().some((entry) => entry.childElementCount === 0);
    pass += 1
  ) {
    scroller.scrollTop += scroller.clientHeight * 0.75;
    await sleep(120);
    if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2)
      scroller.scrollTop = 0;
  }
}

// Wait for sizes to settle, then read both entry and LiveUi content heights.
async function measureInPage() {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const entries = () => [...document.querySelectorAll("[data-gallery-entry]")];
  const diagrams = entries().filter((entry) => entry.closest('[data-gallery-component="Diagram"]'));
  const drawing = (entry) =>
    entry.querySelector(".genui-drawing svg[aria-roledescription]")?.closest(".genui-drawing");
  const read = () =>
    Object.fromEntries(
      entries().map((entry) => {
        const content = entry.querySelector('[role="group"] > :first-child > :first-child');
        return [
          entry.dataset.galleryEntry,
          [
            Math.round(entry.getBoundingClientRect().height),
            Math.round(content?.getBoundingClientRect().height ?? 0),
          ],
        ];
      }),
    );
  let last = "";
  let steady = 0;
  for (let tick = 0; tick < 90 && steady < 6; tick += 1) {
    await sleep(1000);
    const now = JSON.stringify(read());
    steady = now === last ? steady + 1 : 0;
    last = now;
  }
  return {
    sizes: read(),
    drawings: Object.fromEntries(
      diagrams.map((entry) => [
        entry.dataset.galleryEntry,
        Math.round(drawing(entry).getBoundingClientRect().height),
      ]),
    ),
    unmounted: entries().filter((entry) => entry.childElementCount === 0).length,
    steady,
  };
}

/** File dimensions are independent of the viewport and of the host reading the gallery. */
async function imageSizes(browser) {
  const page = await browser.newPage();
  const images = {};
  const dir = path.join(root, "gallery", "images");
  try {
    for (const name of readdirSync(dir).sort()) {
      const ext = path.extname(name).slice(1).toLowerCase();
      if (!["svg", "webp", "jpg", "jpeg", "png", "avif", "gif"].includes(ext)) continue;
      const type = `image/${ext === "svg" ? "svg+xml" : ext === "jpg" ? "jpeg" : ext}`;
      const bytes = readFileSync(path.join(dir, name), "base64");
      images[`images/${name}`] = await page.evaluate(async (url) => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return { width: image.naturalWidth, height: image.naturalHeight };
      }, `data:${type};base64,${bytes}`);
    }
    return images;
  } finally {
    await page.close();
  }
}

const browser = cdp === null ? await chromium.launch() : await chromium.connectOverCDP(cdp);
const images = await imageSizes(browser);
const measured = {};
const drawings = {};
for (const width of widths) {
  const phone = width <= PHONE_MAX;
  const context = await browser.newContext({
    viewport: phone ? { width: width + PADDING, height: 844 } : { width: 1440, height: 900 },
    deviceScaleFactor: phone ? 3 : 1,
    isMobile: phone,
    hasTouch: phone,
    colorScheme: "dark",
  });
  await context.addInitScript(() => {
    for (const key of Object.keys(localStorage))
      if (key.startsWith("bb.genui.")) localStorage.removeItem(key);
    localStorage.setItem("bb.theme", "dark");
  });
  const page = await context.newPage();
  await page.goto(`${base}/plugins/genui/gallery`);
  await page.waitForSelector("[data-gallery-entry] [role='group']", { timeout: 120_000 });
  if (!phone)
    await page.addStyleTag({
      content: `[data-gallery-column]{max-width:${width + PADDING}px!important}`,
    });
  const actual = await page.evaluate(
    () => document.querySelector("[data-gallery-body]").clientWidth,
  );
  if (Math.abs(actual - width) > 1)
    throw new Error(`asked for a ${width}px column, got ${actual}px`);
  await page.evaluate(mountExamples);
  // A Mermaid placeholder can be perfectly stable while its drawing waits
  // off screen. Bring each one into view and require the actual SVG.
  const diagrams = page.locator('[data-gallery-component="Diagram"] [data-gallery-entry]');
  for (const entry of await diagrams.all()) {
    await entry.scrollIntoViewIfNeeded();
    await entry.locator(".genui-drawing svg[aria-roledescription]").first().waitFor();
  }
  const { sizes, drawings: drawingSizes, unmounted, steady } = await page.evaluate(measureInPage);
  console.error(
    `${width}px: ${Object.keys(sizes).length} examples, ${unmounted} unmounted, steady ${steady}s`,
  );
  if (unmounted || steady < 6 || Object.keys(sizes).length !== specs.length)
    throw new Error(`Incomplete gallery at ${width}px`);
  measured[width] = sizes;
  drawings[width] = drawingSizes;
  await context.close();
}
if (cdp === null) await browser.close();

const lines = specs.map((spec) => {
  const name = spec.replace(/\.ui$/, "");
  const sizes = widths.flatMap((width) => measured[width][name] ?? [0, 0]);
  const heights = widths.map((width) => drawings[width][name]);
  const drawing = heights.every((height) => height > 0) ? `, drawing: [${heights.join(", ")}]` : "";
  return `    ${JSON.stringify(spec)}: { hash: ${JSON.stringify(hashOf(spec))}, sizes: [${sizes.join(", ")}]${drawing} },`;
});
writeFileSync(
  path.join(root, "src", "app", "gallery", "galleryLayout.generated.ts"),
  `// Generated by scripts/measure-gallery.mjs. Do not edit by hand.
import type { GalleryLayout } from "./galleryLayout";

export const GALLERY_LAYOUT: GalleryLayout = {
  widths: [${widths.join(", ")}],
  images: ${JSON.stringify(images)},
  entries: {
${lines.join("\n")}
  },
};
`,
);
console.error(
  `wrote src/app/gallery/galleryLayout.generated.ts: ${specs.length} examples at ${widths.length} widths`,
);
