/**
 * The Spinner in Chromium, under the real Tailwind and the kit's own stylesheet. It turns a span
 * around bb's icon, while many parents size or place a plain `svg`; its box, and every box around
 * it, must stay the one bb's icon alone would have. It turns in eight steps a second, and every
 * spinner steps in the same frame.
 */
import { browserScript } from "@bb-plugins/testing/browser";
import { createRequire } from "node:module";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { readFileSync } from "node:fs";
import { compile } from "tailwindcss";
import { chromium, type Browser, type BrowserContextOptions, type Page } from "playwright-core";

const { resolve } = createRequire(import.meta.url);
const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
const INK = "rgb(0, 0, 0)";
const MUTED = "rgb(120, 120, 120)";
const OWN = "rgb(200, 100, 0)";
let browser: Browser;
let script: string;
let selectScript: string;
let css: string;
let tailwind: Awaited<ReturnType<typeof compile>>;

beforeAll(async () => {
  [script, selectScript, tailwind, browser] = await Promise.all([
    browserScript(new URL("./fixtures/spinner-entry.tsx", import.meta.url).pathname, {
      minify: true,
      stub: {
        specifier: "@get-bb/plugin-sdk/app",
        source: `import { createElement } from "react";
              export const experimental_Icon = ({ name, fallback, ...props }) => createElement("svg",
                { ...props, width: 24, height: 24, viewBox: "0 0 24 24", "data-icon": name, "data-icon-root": "" });`,
      },
    }),
    browserScript(new URL("./fixtures/select-colour-entry.tsx", import.meta.url).pathname, {
      stub: { specifier: "./icon", source: "export const Icon = () => null;" },
    }),
    compile(
      `@import "tailwindcss";
@theme inline { --color-foreground: ${INK}; --color-muted-foreground: ${MUTED}; --color-warning: ${OWN}; }`,
      {
        loadStylesheet: async (id, base) => {
          const path = resolve(id === "tailwindcss" ? "tailwindcss/index.css" : id);
          return { path, base, content: readFileSync(path, "utf8") };
        },
      },
    ),
    chromium.launch(),
  ]);
  const source = [
    ...["alert", "badge", "button", "input-group", "item", "skeleton", "spinner", "status-dot"].map(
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
}, 120_000);
afterAll(() => browser?.close());

async function withPage(options: BrowserContextOptions, run: (page: Page) => Promise<void>) {
  const context = await browser.newContext(options);
  try {
    const page = await context.newPage();
    await page.setContent(`<!doctype html><style>${css}</style><div id="root"></div>`);
    await page.addScriptTag({ content: script });
    await page.locator("section").first().waitFor();
    await run(page);
  } finally {
    await context.close();
  }
}

/** Frames the compositor drew in `ms`, with nothing on the page asking for one. */
async function framesIn(page: Page, ms: number): Promise<number> {
  const cdp = await page.context().newCDPSession(page);
  let frames = 0;
  cdp.on("Tracing.dataCollected", ({ value }) => {
    frames += value.filter((event) => (event as { name?: string }).name === "DrawFrame").length;
  });
  const complete = new Promise((done) => cdp.once("Tracing.tracingComplete", done));
  await cdp.send("Tracing.start", {
    traceConfig: {
      includedCategories: [
        "disabled-by-default-devtools.timeline.frame",
        "devtools.timeline.frame",
      ],
    },
  });
  await page.waitForTimeout(ms);
  await cdp.send("Tracing.end");
  await complete;
  return frames;
}

/** How each spinner in view turned during two seconds, and which had stopped. */
const turns = (page: Page) =>
  page.evaluate(async () => {
    const spinners = [...document.querySelectorAll<HTMLElement>("[data-spinner]")];
    const seen = spinners.map(() => [] as string[]);
    const changed: number[] = [];
    const start = performance.now();
    for (let now = start; now - start < 2000; now = await new Promise(requestAnimationFrame)) {
      const moved = spinners.filter((spinner, index) => {
        const turn = getComputedStyle(spinner).transform;
        if (seen[index]!.at(-1) === turn) return false;
        return seen[index]!.push(turn) > 1;
      });
      if (moved.length > 0) changed.push(moved.length);
    }
    const running = spinners.filter((spinner) => spinner.getAnimations().length > 0);
    return {
      running: running.length,
      starts: [...new Set(running.map((spinner) => spinner.getAnimations()[0]!.startTime))],
      steps: [...new Set(seen.filter((turn) => turn.length > 1).map((turn) => turn.length - 1))],
      poses: Math.max(...seen.map((turn) => new Set(turn).size)),
      changed,
      stopped: spinners.length - running.length,
    };
  });

test("an empty select is muted and a chosen value is in full ink, unless its caller says", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.setContent('<!doctype html><body><div id="root"></div></body>');
    await page.addScriptTag({ content: selectScript });
    await page.getByRole("combobox").first().waitFor();
    const classes = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[class]"), (el) => Array.from(el.classList)).flat(),
    );
    await page.addStyleTag({
      content: `${tailwind.build(classes)} * { transition: none !important }`,
    });
    const colour = (name: string) =>
      page
        .getByRole("combobox", { name, exact: true })
        .evaluate((el) => getComputedStyle(el).color);
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await colour("empty")).toBe(MUTED);
      expect(await colour("chosen")).toBe(INK);
      expect(await colour("own colour")).toBe(OWN);
      expect(await colour("own colour, empty")).toBe(MUTED);
    }
  } finally {
    await page.close();
  }
}, 60_000);

test("steps every spinner in view eight times a second, in the same frames", async () => {
  await withPage({ viewport: { width: 1440, height: 500 } }, async (page) => {
    for (const place of ["top", "bottom"]) {
      // The second round starts spinners that were out of view, and stops those that were in it.
      if (place === "bottom") await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
      await page.waitForTimeout(500);
      const { running, starts, steps, poses, changed, stopped } = await turns(page);
      expect(running).toBeGreaterThan(3);
      expect(stopped).toBeGreaterThan(3);
      expect(starts).toEqual([0]);
      expect(poses).toBe(8);
      for (const count of steps) expect(Math.abs(count - 16)).toBeLessThanOrEqual(1);
      expect(new Set(changed)).toEqual(new Set([running]));
      // Two frames of slack a second; a smooth turn draws sixty.
      const frames = await framesIn(page, 3000);
      expect(frames).toBeGreaterThanOrEqual(20);
      expect(frames).toBeLessThanOrEqual(30);
    }
    await page.evaluate(() => document.getElementById("root")!.setAttribute("inert", ""));
    expect((await turns(page)).running).toBe(0);
  });
}, 60_000);

test("pauses a skeleton and a pulsing dot out of view and in an inert drawer", async () => {
  await withPage({ viewport: { width: 1440, height: 500 } }, async (page) => {
    await page.evaluate(() => (document.getElementById("pulses")!.hidden = false));
    const became = (state: string) =>
      page.waitForFunction((expected) => {
        const pulses = [...document.getElementById("pulses")!.children];
        return (
          pulses.length === 2 &&
          pulses.every((pulse) => pulse.getAnimations()[0]?.playState === expected)
        );
      }, state);
    await became("running");
    await page.evaluate(() => scrollTo(0, document.body.scrollHeight));
    await became("paused");
    await page.evaluate(() => scrollTo(0, 0));
    await became("running");
    await page.evaluate(() => document.getElementById("root")!.setAttribute("inert", ""));
    await became("paused");
  });
}, 60_000);

test("draws a tail on the turning spinner, and a still, whole one with reduced motion", async () => {
  for (const reducedMotion of ["no-preference", "reduce"] as const)
    await withPage({ reducedMotion }, async (page) => {
      const [name, mask] = await page.evaluate(() => {
        const style = getComputedStyle(document.querySelector("[data-spinner]")!);
        return [style.animationName, style.maskImage];
      });
      expect(name).toMatch(reducedMotion === "reduce" ? /^none$/ : /-spin$/);
      if (reducedMotion === "reduce") expect(mask).toBe("none");
      else expect(mask).toMatch(/^conic-gradient\(from 22\.5deg/);
    });
});

for (const [name, options] of [
  ["desktop", { viewport: { width: 1440, height: 900 } }],
  ["phone", { viewport: { width: 390, height: 900 }, hasTouch: true, isMobile: true }],
] as const)
  test(`keeps the box of a plain icon wherever it is shown, ${name}`, async () => {
    await withPage({ reducedMotion: "reduce", ...options }, async (page) => {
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
    });
  });
